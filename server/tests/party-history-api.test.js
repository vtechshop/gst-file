// Party-wise Transaction History through its real HTTP surface and a real
// database.
//
// The seed is built so that each assertion can only pass for the right
// reason. In particular every document carries freight, so SUM(line items)
// is DELIBERATELY smaller than the document total: a party total built by
// summing lines cannot accidentally agree with the correct answer.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup below TRUNCATEs users CASCADE,
// which in this schema cascades to every tenant table.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('party history API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'party-history-test-secret';

const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const net = require('net');
const { spawn } = require('child_process');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}
function startServer(port) {
  const child = spawn(process.execPath, ['src/app.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATABASE_URL: SCRATCH, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const done = setTimeout(() => { child.kill(); reject(new Error('server did not start:\n' + out)); }, 40000);
    child.stdout.on('data', d => { out += d; if (out.includes('listening on')) { clearTimeout(done); resolve(child); } });
    child.stderr.on('data', d => { out += d; });
    child.on('exit', c => { clearTimeout(done); reject(new Error('server exited ' + c + '\n' + out)); });
  });
}

let server, base, db;
let USER, TOKEN, OTHER, OTHER_TOKEN;
let VENDOR, P1, P2, I1, I2;
const tok = id => jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: '1h' });
const N = v => (v === null || v === undefined ? null : Number(v));

async function api(method, url, { token = TOKEN, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

// ── The numbers, named, so an assertion can say what it means ────────
//
// P1: three identical product lines of 1180 each (3540), plus 100 of
// freight and 18 of GST on it. The header is therefore 3658 and the lines
// come to 3540 -- 118 apart, which is exactly the gap a line-sum would
// lose.
const P1_LINES = 3540, P1_TRANSPORT = 100, P1_TRANSPORT_GST = 18, P1_TOTAL = 3658;
const P2_TOTAL = 1180, P2_LINES = 1180;
const VENDOR_BILLED = P1_TOTAL + P2_TOTAL;        // 4838
const VENDOR_LINES = P1_LINES + P2_LINES;         // 4720
const P1_PAID = 1000;

// I1 (b2b): two lines of 1180 (2360) plus 50 freight and 9 GST -> 2419.
// I2 (b2c): one line of 1180, no freight -> 1180.
const I1_TOTAL = 2419, I1_LINES = 2360;
const I2_TOTAL = 1180, I2_LINES = 1180;
const CUSTOMER_BILLED = I1_TOTAL + I2_TOTAL;      // 3599
const CUSTOMER_LINES = I1_LINES + I2_LINES;       // 3540
const I1_PAID = 600;

const CUST_NAME = 'Ravi Kumar';
const CUST_PHONE = '9876543210';

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();
  await db.query('TRUNCATE users CASCADE');

  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('party@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Party Scratch Co')`, [USER]);
  TOKEN = tok(USER);

  // A second tenant, so "scoped to the token" is checked against real other
  // data rather than against an empty table.
  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  VENDOR = (await db.query(
    `INSERT INTO vendors (user_id,name,phone,gstin,state)
     VALUES ($1,'Acme Traders','9000000001','33AAAAA0000A1Z5','Tamil Nadu') RETURNING id`,
    [USER])).rows[0].id;

  const purchase = async (num, date, taxable, gst, total, transport, transportGst) => (await db.query(
    `INSERT INTO purchases (user_id,vendor_id,vendor_name,purchase_number,purchase_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type,
       transport_charge,transport_gst_amount)
     VALUES ($1,$2,'Acme Traders',$3,$4,$5,18,$6,$7,'intrastate',$8,$9) RETURNING id`,
    [USER, VENDOR, num, date, taxable, gst, total, transport, transportGst])).rows[0].id;

  P1 = await purchase('PUR-001', '2026-08-01', 3100, 558, P1_TOTAL, P1_TRANSPORT, P1_TRANSPORT_GST);
  P2 = await purchase('PUR-002', '2026-09-01', 1000, 180, P2_TOTAL, null, null);

  for (let i = 0; i < 3; i++) {
    await db.query(
      `INSERT INTO purchase_items (user_id,purchase_id,product_name,quantity,rate,
         gst_percentage,taxable_value,gst_amount,total_amount,sort_order)
       VALUES ($1,$2,$3,2,500,18,1000,180,1180,$4)`,
      [USER, P1, 'Widget ' + (i + 1), i]);
  }
  await db.query(
    `INSERT INTO purchase_items (user_id,purchase_id,product_name,quantity,rate,
       gst_percentage,taxable_value,gst_amount,total_amount,sort_order)
     VALUES ($1,$2,'Bolt',1,1000,18,1000,180,1180,0)`, [USER, P2]);

  I1 = (await db.query(
    `INSERT INTO b2b_invoices (user_id,gst_number,customer_name,phone,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type,
       transport_charge,transport_gst_amount)
     VALUES ($1,'33BBBBB0000B1Z5',$2,$3,'INV-001','2026-08-01',2050,18,369,$4,'intrastate',50,9)
     RETURNING id`, [USER, CUST_NAME, CUST_PHONE, I1_TOTAL])).rows[0].id;
  I2 = (await db.query(
    `INSERT INTO b2c_invoices (user_id,customer_name,phone,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,$2,$3,'B2C-001','2026-09-01',1000,18,180,$4,'intrastate') RETURNING id`,
    [USER, CUST_NAME, CUST_PHONE, I2_TOTAL])).rows[0].id;

  const line = async (invoiceId, type, name, order) => db.query(
    `INSERT INTO invoice_items (user_id,invoice_id,invoice_type,product_name,quantity,rate,
       gst_percentage,taxable_value,gst_amount,total_amount,sort_order)
     VALUES ($1,$2,$3,$4,1,1000,18,1000,180,1180,$5)`,
    [USER, invoiceId, type, name, order]);
  await line(I1, 'b2b', 'Service A', 0);
  await line(I1, 'b2b', 'Service B', 1);
  await line(I2, 'b2c', 'Counter Sale', 0);

  // THE DECOY. Same invoice_id as the b2b invoice, but typed b2c. The link
  // from invoice_items to an invoice is polymorphic and has no foreign key,
  // so this row is legal. It must never appear on the b2b invoice, and the
  // only thing preventing that is the join matching invoice_type as well as
  // invoice_id. Without the decoy this rule is untestable, because two
  // random UUIDs never collide.
  await line(I1, 'b2c', 'DECOY MUST NOT APPEAR', 9);

  const port = await freePort();
  server = await startServer(port);
  base = 'http://127.0.0.1:' + port;

  // Payments recorded through the REAL endpoint, so the header's cached
  // amount_paid is written by the production code path that owns it rather
  // than by this seed claiming a value.
  const pay1 = await api('POST', '/api/payments/purchase/' + P1 + '/record',
    { body: { amount: P1_PAID, method: 'cash', date: '2026-08-05' } });
  assert.strictEqual(pay1.status, 200, 'seed payment on the purchase: ' + JSON.stringify(pay1.body));
  const pay2 = await api('POST', '/api/payments/b2b/' + I1 + '/record',
    { body: { amount: I1_PAID, method: 'upi', date: '2026-08-06' } });
  assert.strictEqual(pay2.status, 200, 'seed payment on the invoice: ' + JSON.stringify(pay2.body));
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

// ── Purchase ─────────────────────────────────────────────────────────

test('PA1 the vendor list totals from document headers, so freight is inside it', async () => {
  const r = await api('GET', '/api/reports/party/vendors');
  assert.strictEqual(r.status, 200);
  const v = (r.body.parties || []).find(x => x.vendor_name === 'Acme Traders');
  assert.ok(v, 'the vendor must be listed');
  assert.strictEqual(N(v.document_count), 2);
  assert.strictEqual(N(v.total_billed), VENDOR_BILLED);
  // The point of the whole rule: the line items come to less.
  assert.notStrictEqual(N(v.total_billed), VENDOR_LINES);
  assert.strictEqual(N(v.total_paid), P1_PAID);
  assert.strictEqual(N(v.outstanding), VENDOR_BILLED - P1_PAID);
  assert.strictEqual(v.last_date, '2026-09-01');
});

test('PA2 the purchase summary equals the documents, not the sum of their lines', async () => {
  const r = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR);
  assert.strictEqual(r.status, 200);
  const s = r.body.summary;
  assert.strictEqual(N(s.document_count), 2);
  assert.strictEqual(N(s.total_billed), VENDOR_BILLED);
  assert.strictEqual(N(s.total_transport_charge), P1_TRANSPORT);
  assert.strictEqual(N(s.total_transport_gst), P1_TRANSPORT_GST);
  // Proved against the database rather than against the constant above.
  const lines = N((await db.query(
    `SELECT COALESCE(SUM(pi.total_amount),0) AS t FROM purchase_items pi
      JOIN purchases p ON p.id = pi.purchase_id WHERE p.vendor_id = $1`, [VENDOR])).rows[0].t);
  assert.strictEqual(lines, VENDOR_LINES);
  assert.strictEqual(N(s.total_billed) - lines, P1_TRANSPORT + P1_TRANSPORT_GST,
    'the gap between the headers and the lines is exactly the freight and its GST');
});

test('PA3 amount_paid agrees with the payments ledger', async () => {
  const r = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR);
  assert.strictEqual(r.body.ledger.paid_matches_ledger, true);
  assert.strictEqual(N(r.body.ledger.ledger_paid), P1_PAID);
  assert.strictEqual(N(r.body.ledger.payment_count), 1);
  assert.strictEqual(N(r.body.ledger.difference_paise), 0);
});

test('PA4 the product lines carry the detail the brief asked for', async () => {
  const r = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR + '&size=200');
  const rows = r.body.rows;
  assert.strictEqual(rows.length, 4, 'three lines on PUR-001 and one on PUR-002');
  const w1 = rows.find(x => x.product_name === 'Widget 1');
  assert.ok(w1);
  assert.strictEqual(w1.document_number, 'PUR-001');
  assert.strictEqual(w1.document_date, '2026-08-01');
  assert.strictEqual(N(w1.quantity), 2);
  assert.strictEqual(N(w1.rate), 500);
  assert.strictEqual(N(w1.gst_percentage), 18);
  assert.strictEqual(N(w1.gst_amount), 180);
  assert.strictEqual(N(w1.line_total), 1180);
  assert.strictEqual(N(w1.document_total), P1_TOTAL);
  // The freight is carried on the row so the page can show it as its own
  // line and have the two reconcile.
  assert.strictEqual(N(w1.transport_charge), P1_TRANSPORT);
  assert.strictEqual(N(w1.transport_gst_amount), P1_TRANSPORT_GST);
});

test('PA5 a date range narrows the history, and the summary narrows with it', async () => {
  const r = await api('GET',
    '/api/reports/party/purchases?vendor_id=' + VENDOR + '&from=2026-09-01&to=2026-09-30');
  assert.strictEqual(N(r.body.summary.document_count), 1);
  assert.strictEqual(N(r.body.summary.total_billed), P2_TOTAL);
  assert.ok(r.body.rows.every(x => x.document_number === 'PUR-002'));
});

test('PA6 pagination pages the lines and reports the page count', async () => {
  const p1 = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR + '&size=2&page=1');
  const p2 = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR + '&size=2&page=2');
  assert.strictEqual(N(p1.body.page.line_count), 4);
  assert.strictEqual(N(p1.body.page.page_count), 2);
  assert.strictEqual(p1.body.rows.length, 2);
  assert.strictEqual(p2.body.rows.length, 2);
  const ids = new Set([...p1.body.rows, ...p2.body.rows].map(r => r.line_id));
  assert.strictEqual(ids.size, 4, 'the two pages must not overlap');
  // And the totals do not move as the pages turn.
  assert.strictEqual(N(p1.body.summary.total_billed), N(p2.body.summary.total_billed));
});

// ── Sales ────────────────────────────────────────────────────────────

test('PA7 a customer is one party across both invoice tables', async () => {
  const r = await api('GET', '/api/reports/party/customers?search=ravi');
  assert.strictEqual(r.status, 200);
  const parties = r.body.parties || [];
  assert.strictEqual(parties.length, 1, 'name + phone is one party, not one per table');
  const c = parties[0];
  assert.strictEqual(c.customer_name, CUST_NAME);
  assert.strictEqual(c.phone, CUST_PHONE);
  assert.strictEqual(N(c.document_count), 2);
  assert.strictEqual(N(c.b2b_count), 1);
  assert.strictEqual(N(c.b2c_count), 1);
  assert.strictEqual(N(c.total_billed), CUSTOMER_BILLED);
  assert.strictEqual(N(c.total_paid), I1_PAID);
});

test('PA8 a customer is findable by mobile number', async () => {
  const r = await api('GET', '/api/reports/party/customers?search=' + CUST_PHONE);
  assert.strictEqual((r.body.parties || []).length, 1);
  assert.strictEqual(r.body.parties[0].phone, CUST_PHONE);
});

test('PA9 the sales summary equals the invoices, not the sum of their lines', async () => {
  const r = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=' + CUST_PHONE);
  const s = r.body.summary;
  assert.strictEqual(N(s.document_count), 2);
  assert.strictEqual(N(s.total_billed), CUSTOMER_BILLED);
  assert.notStrictEqual(N(s.total_billed), CUSTOMER_LINES);
  assert.strictEqual(N(s.total_transport_charge), 50);
  assert.strictEqual(N(s.total_transport_gst), 9);
  assert.strictEqual(r.body.ledger.paid_matches_ledger, true);
  assert.strictEqual(N(r.body.ledger.ledger_paid), I1_PAID);
});

test('PA10 an invoice never picks up another invoice type\'s lines', async () => {
  // The decoy row shares the b2b invoice's id but is typed b2c.
  const r = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=' + CUST_PHONE + '&size=200');
  const names = r.body.rows.map(x => x.product_name);
  assert.ok(!names.includes('DECOY MUST NOT APPEAR'),
    'a b2c-typed line must not appear on the b2b invoice -- the join must match invoice_type');
  assert.strictEqual(r.body.rows.length, 3, 'two b2b lines and one b2c line');
  assert.deepStrictEqual(names.slice().sort(), ['Counter Sale', 'Service A', 'Service B']);
  // The decoy really is in the table, so the assertion above means something.
  const decoy = await db.query(
    `SELECT 1 FROM invoice_items WHERE invoice_id=$1 AND invoice_type='b2c'`, [I1]);
  assert.strictEqual(decoy.rowCount, 1, 'the decoy must exist for this test to prove anything');
});

test('PA11 both invoice kinds are labelled and open by their own route', async () => {
  const r = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=' + CUST_PHONE + '&size=200');
  const kinds = new Set(r.body.rows.map(x => x.document_kind));
  assert.deepStrictEqual([...kinds].sort(), ['b2b', 'b2c']);
  const b2b = r.body.rows.find(x => x.document_kind === 'b2b');
  assert.strictEqual(b2b.document_id, I1, 'the id is the one invoice.html?id= needs');
});

// ── Trend ────────────────────────────────────────────────────────────

test('PA12 a month bucket never slips across a month boundary', async () => {
  // Requirement 7. Both documents are dated the FIRST of a month, which is
  // exactly where a DATE serialised through a local-midnight JS Date lands
  // in the previous month east of Greenwich.
  const r = await api('GET', '/api/reports/party/trend?mode=customer&grain=month');
  assert.strictEqual(r.status, 200);
  const periods = r.body.buckets.map(b => b.period);
  assert.deepStrictEqual(periods, ['2026-08', '2026-09'],
    'an invoice dated 2026-09-01 must be in 2026-09, not 2026-08');
  const aug = r.body.buckets.find(b => b.period === '2026-08');
  assert.strictEqual(N(aug.total_billed), I1_TOTAL);
  assert.strictEqual(N(aug.document_count), 1);
});

test('PA13 the yearly grain rolls the same money up', async () => {
  const r = await api('GET', '/api/reports/party/trend?mode=customer&grain=year');
  assert.deepStrictEqual(r.body.buckets.map(b => b.period), ['2026']);
  assert.strictEqual(N(r.body.buckets[0].total_billed), CUSTOMER_BILLED);
  assert.strictEqual(N(r.body.buckets[0].document_count), 2);
});

test('PA14 the leader board ranks parties by value, from headers', async () => {
  const v = await api('GET', '/api/reports/party/trend?mode=vendor&grain=month');
  assert.strictEqual(v.body.leaders.length, 1);
  assert.strictEqual(v.body.leaders[0].party_name, 'Acme Traders');
  assert.strictEqual(N(v.body.leaders[0].total_billed), VENDOR_BILLED);
  assert.strictEqual(N(v.body.leaders[0].document_count), 2);

  const c = await api('GET', '/api/reports/party/trend?mode=customer&grain=month');
  assert.strictEqual(c.body.leaders[0].party_name, CUST_NAME);
  assert.strictEqual(N(c.body.leaders[0].total_billed), CUSTOMER_BILLED);
});

test('PA15 a bad enum or date is refused with 400, not a 500', async () => {
  for (const url of [
    '/api/reports/party/trend?mode=nonsense',
    '/api/reports/party/trend?grain=weekly',
    '/api/reports/party/vendors?from=2026-02-31',
    '/api/reports/party/vendors?from=not-a-date',
    '/api/reports/party/purchases?vendor_id=not-a-uuid',
    '/api/reports/party/purchases',
    '/api/reports/party/sales',
    '/api/reports/party/vendors?from=2026-09-01&to=2026-08-01'
  ]) {
    const r = await api('GET', url);
    assert.strictEqual(r.status, 400, url + ' must be a 400, got ' + r.status);
  }
});

// ── Scope and safety ─────────────────────────────────────────────────

test('PA16 every endpoint refuses an unauthenticated caller', async () => {
  for (const url of ['/api/reports/party/vendors', '/api/reports/party/customers',
    '/api/reports/party/trend', '/api/reports/party/purchases?vendor_name=Acme%20Traders',
    '/api/reports/party/sales?name=Ravi%20Kumar']) {
    const r = await api('GET', url, { token: null });
    assert.strictEqual(r.status, 401, url + ' must require a token');
  }
});

test('PA17 another tenant sees none of this company\'s parties', async () => {
  const v = await api('GET', '/api/reports/party/vendors', { token: OTHER_TOKEN });
  assert.strictEqual(v.status, 200);
  assert.deepStrictEqual(v.body.parties, []);
  const c = await api('GET', '/api/reports/party/customers', { token: OTHER_TOKEN });
  assert.deepStrictEqual(c.body.parties, []);
  // And asking for this company's vendor by id returns nothing, not a leak.
  const p = await api('GET', '/api/reports/party/purchases?vendor_id=' + VENDOR,
    { token: OTHER_TOKEN });
  assert.strictEqual(N(p.body.summary.document_count), 0);
  assert.strictEqual(p.body.rows.length, 0);
});

test('PA18 reading the history writes nothing at all', async () => {
  // Requirement 11, checked rather than asserted in prose.
  const snapshot = async () => {
    const q = async sql => N((await db.query(sql)).rows[0].n);
    return {
      purchases: await q('SELECT COUNT(*) n FROM purchases'),
      purchaseItems: await q('SELECT COUNT(*) n FROM purchase_items'),
      b2b: await q('SELECT COUNT(*) n FROM b2b_invoices'),
      b2c: await q('SELECT COUNT(*) n FROM b2c_invoices'),
      invoiceItems: await q('SELECT COUNT(*) n FROM invoice_items'),
      payments: await q('SELECT COUNT(*) n FROM payments'),
      paidSum: N((await db.query(
        'SELECT COALESCE(SUM(amount_paid),0) n FROM purchases')).rows[0].n),
      totalSum: N((await db.query(
        'SELECT COALESCE(SUM(total_amount),0) n FROM purchases')).rows[0].n)
    };
  };
  const before = await snapshot();
  for (const url of [
    '/api/reports/party/vendors',
    '/api/reports/party/customers',
    '/api/reports/party/purchases?vendor_id=' + VENDOR,
    '/api/reports/party/sales?name=' + encodeURIComponent(CUST_NAME) + '&phone=' + CUST_PHONE,
    '/api/reports/party/trend?mode=vendor&grain=month',
    '/api/reports/party/trend?mode=customer&grain=year'
  ]) {
    assert.strictEqual((await api('GET', url)).status, 200, url);
  }
  assert.deepStrictEqual(await snapshot(), before,
    'no row count and no total may change by reading the history');
});

test('PA19 an unnamed walk-in with no phone is not a party', async () => {
  // Approved default (2): a row with neither a name nor a number cannot be
  // grouped, and inventing a party for it would be inventing a customer.
  await db.query(
    `INSERT INTO b2c_invoices (user_id,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,'B2C-ANON','2026-09-02',100,18,18,118,'intrastate')`, [USER]);
  const r = await api('GET', '/api/reports/party/customers');
  const names = (r.body.parties || []).map(p => p.customer_name);
  assert.deepStrictEqual(names, [CUST_NAME], 'the anonymous sale must not become a party');
  // It is still money, and it is still in the company's own trend.
  const t = await api('GET', '/api/reports/party/trend?mode=customer&grain=month');
  const sep = t.body.buckets.find(b => b.period === '2026-09');
  assert.strictEqual(N(sep.total_billed), I2_TOTAL,
    'and it is excluded from a customer-wise trend, which is what customer-wise means');
});

test('PA20 two customers sharing a name are reported as such, not merged', async () => {
  // There is no customer_id on either invoice table, so this is the honest
  // answer: they are separate groups, and the page is told to say so.
  await db.query(
    `INSERT INTO b2b_invoices (user_id,gst_number,customer_name,phone,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,'33CCCCC0000C1Z5',$2,'9111111111','INV-002','2026-09-03',100,18,18,118,'intrastate')`,
    [USER, CUST_NAME]);
  const r = await api('GET', '/api/reports/party/customers?search=ravi');
  assert.strictEqual((r.body.parties || []).length, 2, 'two phone numbers, two groups');
  for (const p of r.body.parties) {
    assert.strictEqual(N(p.same_name_groups), 2,
      'each group must report that the name is shared, so the UI can warn');
  }
});

// ── The blank-phone identity bug ─────────────────────────────────────
//
// A customer is identified by name + phone, because neither invoice table
// has a customer_id. The first version branched on whether each half was
// truthy, so an EMPTY phone was indistinguishable from an ABSENT one and
// meant "any phone". Opening the blank-phone group therefore returned every
// invoice billed under that name, and the detail panel's totals contradicted
// the picker row the user had just clicked.
//
// These tests insert rows of their own rather than extending the shared
// seed, so the grouping assertions earlier in this file keep testing what
// they were written to test.

const BLANK_PHONE_TOTAL = 500;
const NO_NAME_TOTAL = 236;
const NO_NAME_PHONE = '9555500000';

test('PA21 a name with a BLANK phone is its own party, and its detail matches its picker row', async () => {
  await db.query(
    `INSERT INTO b2b_invoices (user_id,gst_number,customer_name,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,'33DDDDD3333D1Z5',$2,'INV-NOPHONE','2026-09-04',424,18,76,$3,'intrastate')`,
    [USER, CUST_NAME, BLANK_PHONE_TOTAL]);

  const picker = await api('GET', '/api/reports/party/customers?search=ravi');
  const blank = (picker.body.parties || []).find(p => p.phone === '');
  assert.ok(blank, 'the blank-phone billing must appear as its own group');
  assert.strictEqual(N(blank.document_count), 1);
  assert.strictEqual(N(blank.total_billed), BLANK_PHONE_TOTAL);

  // phone= is PRESENT and EMPTY: "this name, billed with no number".
  const detail = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=');
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(N(detail.body.summary.document_count), N(blank.document_count),
    'the detail panel must show the same document count as the row clicked');
  assert.strictEqual(N(detail.body.summary.total_billed), N(blank.total_billed),
    'and exactly the same total');
  // And none of the phoned invoices leaked in.
  const numbers = detail.body.rows.map(r => r.document_number);
  assert.deepStrictEqual([...new Set(numbers)], ['INV-NOPHONE']);
});

test('PA22 the same name WITH a phone is a different party, still exact', async () => {
  const picker = await api('GET', '/api/reports/party/customers?search=ravi');
  const phoned = (picker.body.parties || []).find(p => p.phone === CUST_PHONE);
  assert.ok(phoned, 'the phoned group must still be there');
  const detail = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=' + CUST_PHONE);
  assert.strictEqual(N(detail.body.summary.document_count), N(phoned.document_count));
  assert.strictEqual(N(detail.body.summary.total_billed), N(phoned.total_billed));
  assert.strictEqual(N(detail.body.summary.total_paid), N(phoned.total_paid));
  // The blank-phone invoice must NOT be in the phoned party.
  assert.ok(!detail.body.rows.some(r => r.document_number === 'INV-NOPHONE'),
    'a blank-phone invoice is not part of the phoned customer');
});

test('PA23 a phone with a BLANK name is its own party, and its detail matches', async () => {
  // Requirement 4: the symmetric case. customer_name is nullable on b2c.
  await db.query(
    `INSERT INTO b2c_invoices (user_id,phone,invoice_number,invoice_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,$2,'B2C-NONAME','2026-09-05',200,18,36,$3,'intrastate')`,
    [USER, NO_NAME_PHONE, NO_NAME_TOTAL]);

  const picker = await api('GET', '/api/reports/party/customers?search=' + NO_NAME_PHONE);
  assert.strictEqual((picker.body.parties || []).length, 1);
  const group = picker.body.parties[0];
  assert.strictEqual(group.customer_name, '', 'it has no name to show');
  assert.strictEqual(group.phone, NO_NAME_PHONE);
  assert.strictEqual(N(group.total_billed), NO_NAME_TOTAL);

  // name= PRESENT and EMPTY, phone= populated.
  const detail = await api('GET', '/api/reports/party/sales?name=&phone=' + NO_NAME_PHONE);
  assert.strictEqual(detail.status, 200);
  assert.strictEqual(N(detail.body.summary.document_count), N(group.document_count));
  assert.strictEqual(N(detail.body.summary.total_billed), N(group.total_billed));
  assert.deepStrictEqual(detail.body.rows.map(r => r.document_number), ['B2C-NONAME']);
});

test('PA24 an explicitly empty phone is NOT the same request as an omitted one', async () => {
  // The regression itself, stated as the difference it makes. Omitting the
  // parameter still means "every phone under this name" -- which is a
  // legitimate question -- while sending it empty means "no phone".
  const omitted = await api('GET', '/api/reports/party/sales?name=' + encodeURIComponent(CUST_NAME));
  const explicit = await api('GET', '/api/reports/party/sales?name='
    + encodeURIComponent(CUST_NAME) + '&phone=');
  assert.strictEqual(omitted.status, 200);
  assert.strictEqual(explicit.status, 200);
  assert.ok(N(omitted.body.summary.document_count) > N(explicit.body.summary.document_count),
    'omitting the phone must span every number for the name; sending it empty must not');
  assert.strictEqual(N(explicit.body.summary.document_count), 1,
    'the empty phone selects only the invoice billed without a number');
  assert.ok(N(omitted.body.summary.total_billed) > N(explicit.body.summary.total_billed));
});

test('PA25 picker total equals detail total for EVERY group, with no exceptions', async () => {
  // Requirement 6, as a sweep rather than three chosen cases: whatever
  // groups exist by now, each one's detail panel must agree with its row.
  const picker = await api('GET', '/api/reports/party/customers');
  const groups = picker.body.parties || [];
  assert.ok(groups.length >= 4, 'expected several groups by this point, got ' + groups.length);
  const mismatches = [];
  for (const g of groups) {
    const d = await api('GET', '/api/reports/party/sales?name='
      + encodeURIComponent(g.customer_name || '') + '&phone=' + encodeURIComponent(g.phone || ''));
    if (d.status !== 200) { mismatches.push([g.customer_name, g.phone, 'HTTP ' + d.status]); continue; }
    const s = d.body.summary;
    if (N(s.document_count) !== N(g.document_count)
      || N(s.total_billed) !== N(g.total_billed)
      || N(s.total_paid) !== N(g.total_paid)
      || N(s.outstanding) !== N(g.outstanding)) {
      mismatches.push([g.customer_name || '(no name)', g.phone || '(no phone)',
        'picker ' + g.document_count + '/' + g.total_billed + '/' + g.total_paid,
        'detail ' + s.document_count + '/' + s.total_billed + '/' + s.total_paid]);
    }
  }
  assert.deepStrictEqual(mismatches, [], 'these groups disagree with their own detail panel');
});

test('PA26 both halves blank is refused, since that is not a party', async () => {
  const r = await api('GET', '/api/reports/party/sales?name=&phone=');
  assert.strictEqual(r.status, 400, 'the anonymous bucket is not a customer');
  const none = await api('GET', '/api/reports/party/sales');
  assert.strictEqual(none.status, 400, 'and neither half given is still a 400');
});
