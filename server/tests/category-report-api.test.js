// Category-wise totals through its real HTTP surface and a real database.
//
// The seed is built so that no assertion can pass by accident:
//
//   * every category bucket has a different total, so a mix-up between two
//     of them cannot produce the right number;
//   * one invoice carries freight, so the header total is DELIBERATELY
//     larger than the sum of its lines -- a total built from line items
//     cannot agree with the correct answer;
//   * one invoice spells its category 'Regular ' with a capital and a
//     trailing space, so a grouping that does not normalise opens a second
//     bucket beside 'regular';
//   * one invoice and one purchase have no category at all, which is the
//     state every purchase recorded before the vendor-category migration is
//     in, and the one the rest of the app folds into 'regular';
//   * a payment typed 'purchase' is planted on an INVOICE id, which is legal
//     because payments is polymorphic with no foreign key, and must never be
//     counted against that invoice;
//   * a second tenant owns a category nobody else has, so "scoped to the
//     token" is checked against real other data and not an empty table.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup below TRUNCATEs users CASCADE,
// which in this schema cascades to every tenant table.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('category report API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'category-report-test-secret';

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
let USER, TOKEN, OTHER, OTHER_TOKEN, VENDOR;
let INV_R1, INV_R2, INV_SEZ, INV_BLANK, INV_GOV, PUR_C, PUR_N;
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

const row = (body, key) => (body.rows || []).find(r => r.category === key);

// ── The numbers, named, so an assertion can say what it means ────────
//
// Sales. INV_R1 carries 100 of freight and 18 of GST on it, so its header is
// 2478 while its two lines come to 2360: 118 apart, which is exactly the gap
// a line-sum would lose.
const R1_TOTAL = 2478, R1_LINES = 2360, R1_TRANSPORT = 100, R1_TRANSPORT_GST = 18;
const R2_TOTAL = 1180;
const REGULAR_TOTAL = R1_TOTAL + R2_TOTAL;        // 3658, across a b2b and a b2c
const SEZ_TOTAL = 5000;
const BLANK_SALES_TOTAL = 590;
// INV_GOV sits OUTSIDE the August-September window on purpose, and is
// overpaid by a figure written straight onto the header, so the two
// scenarios below can be told apart: in range the ledger agrees exactly, out
// of range it cannot.
const GOV_TOTAL = 1000, GOV_PAID = 1500;

const R1_PAID = 1000, R2_PAID = 500;
const IN_RANGE_BILLED = REGULAR_TOTAL + SEZ_TOTAL + BLANK_SALES_TOTAL;   // 9248
const IN_RANGE_TAXABLE = 2000 + 1000 + 5000 + 500;                       // 8500
const IN_RANGE_GST = 360 + 180 + 0 + 90;                                 // 630
const IN_RANGE_PAID = R1_PAID + R2_PAID;                                 // 1500
const ALL_BILLED = IN_RANGE_BILLED + GOV_TOTAL;                          // 10248
const ALL_PAID = IN_RANGE_PAID + GOV_PAID;                               // 3000

// The planted payment. Typed 'purchase' but carrying an INVOICE's id.
const DECOY_AMOUNT = 777;

// Purchases.
const PUR_C_TOTAL = 1239, PUR_C_PAID = 239;
const PUR_N_TOTAL = 2360;
const PURCHASES_BILLED = PUR_C_TOTAL + PUR_N_TOTAL;                      // 3599

const FROM = '2026-08-01', TO = '2026-09-30';
const RANGE = '&from=' + FROM + '&to=' + TO;

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();
  await db.query('TRUNCATE users CASCADE');

  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('category@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Category Scratch Co')`, [USER]);
  TOKEN = tok(USER);

  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('category-other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  const b2b = async (user, num, date, cat, taxable, gst, total, transport, tgst, paid) => (await db.query(
    `INSERT INTO b2b_invoices (user_id,gst_number,customer_name,phone,invoice_number,invoice_date,
       gst_category,taxable_amount,gst_percentage,gst_amount,total_amount,supply_type,
       transport_charge,transport_gst_amount,amount_paid)
     VALUES ($1,'33BBBBB0000B1Z5','Ravi Kumar','9876543210',$2,$3,$4,$5,18,$6,$7,'intrastate',$8,$9,$10)
     RETURNING id`,
    [user, num, date, cat, taxable, gst, total, transport, tgst, paid || 0])).rows[0].id;

  const b2c = async (num, date, cat, taxable, gst, total) => (await db.query(
    `INSERT INTO b2c_invoices (user_id,customer_name,phone,invoice_number,invoice_date,
       gst_category,taxable_amount,gst_percentage,gst_amount,total_amount,supply_type)
     VALUES ($1,'Walk In','9000000009',$2,$3,$4,$5,18,$6,$7,'intrastate') RETURNING id`,
    [USER, num, date, cat, taxable, gst, total])).rows[0].id;

  INV_R1 = await b2b(USER, 'INV-R1', '2026-08-01', 'regular', 2000, 360, R1_TOTAL,
    R1_TRANSPORT, R1_TRANSPORT_GST, 0);
  INV_SEZ = await b2b(USER, 'INV-SEZ', '2026-09-15', 'sez_unit', 5000, 0, SEZ_TOTAL, 0, 0, 0);
  // Overpaid, and outside the window the ledger test uses.
  INV_GOV = await b2b(USER, 'INV-GOV', '2026-10-15', 'government', 1000, 0, GOV_TOTAL, 0, 0, GOV_PAID);

  // Capital and a trailing space. Must land in the SAME bucket as INV-R1.
  INV_R2 = await b2c('B2C-R2', '2026-09-01', 'Regular ', 1000, 180, R2_TOTAL);
  // No category at all. b2c_invoices declares the column NOT NULL DEFAULT
  // 'regular', so the empty string is the only way to express "blank" here --
  // and it is exactly what lower(btrim(COALESCE(...))) has to collapse
  // together with the NULLs on the purchase side.
  INV_BLANK = await b2c('B2C-BLANK', '2026-08-20', '', 500, 90, BLANK_SALES_TOTAL);

  // Another tenant, with a category nobody else uses.
  await b2b(OTHER, 'OTHER-1', '2026-08-01', 'export', 99999, 0, 99999, 0, 0, 0);

  // Lines for INV_R1 only. Their sum must not be able to pass for the
  // report's total.
  for (let i = 0; i < 2; i++) {
    await db.query(
      `INSERT INTO invoice_items (user_id,invoice_id,invoice_type,product_name,quantity,rate,
         gst_percentage,taxable_value,gst_amount,total_amount,sort_order)
       VALUES ($1,$2,'b2b',$3,1,1000,18,1000,180,1180,$4)`,
      [USER, INV_R1, 'Service ' + (i + 1), i]);
  }

  VENDOR = (await db.query(
    `INSERT INTO vendors (user_id,name,phone,gstin,state,gst_category)
     VALUES ($1,'Acme Traders','9000000001','33AAAAA0000A1Z5','Tamil Nadu','composition')
     RETURNING id`, [USER])).rows[0].id;

  const purchase = async (num, date, cat, taxable, gst, total, transport, tgst) => (await db.query(
    `INSERT INTO purchases (user_id,vendor_id,vendor_name,purchase_number,purchase_date,
       gst_category,taxable_amount,gst_percentage,gst_amount,total_amount,supply_type,
       transport_charge,transport_gst_amount)
     VALUES ($1,$2,'Acme Traders',$3,$4,$5,$6,18,$7,$8,'intrastate',$9,$10) RETURNING id`,
    [USER, VENDOR, num, date, cat, taxable, gst, total, transport, tgst])).rows[0].id;

  PUR_C = await purchase('PUR-C', '2026-08-10', 'composition', 1000, 180, PUR_C_TOTAL, 50, 9);
  // NULL, not blank: the real state of every purchase entered before
  // migration_vendor_purchase_gst_category.sql added the column.
  PUR_N = await purchase('PUR-N', '2026-09-05', null, 2000, 360, PUR_N_TOTAL, null, null);

  const port = await freePort();
  server = await startServer(port);
  base = 'http://127.0.0.1:' + port;

  // Payments through the REAL endpoint, so the header's cached amount_paid is
  // written by the production code path that owns it rather than by this seed
  // claiming a value.
  for (const [type, id, amount] of [['b2b', INV_R1, R1_PAID], ['b2c', INV_R2, R2_PAID],
    ['purchase', PUR_C, PUR_C_PAID]]) {
    const r = await api('POST', '/api/payments/' + type + '/' + id + '/record',
      { body: { amount, method: 'cash', date: '2026-09-20' } });
    assert.strictEqual(r.status, 200,
      'seed payment ' + type + ': ' + JSON.stringify(r.body));
  }

  // THE DECOY. An invoice's id, typed as a purchase payment. payments has no
  // foreign key and only a CHECK on invoice_type, so this row is legal. It
  // must never be counted against INV_R1, and the only thing preventing that
  // is the ledger join matching invoice_type as well as invoice_id. Without
  // the decoy the rule is untestable, because two random UUIDs never collide.
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date)
     VALUES ($1,$2,'purchase',$3,'cash','2026-09-21')`, [USER, INV_R1, DECOY_AMOUNT]);
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

// ── Sales ────────────────────────────────────────────────────────────

test('CA1 sales groups by the category on the document, biggest first', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.mode, 'sales');
  assert.deepStrictEqual(r.body.rows.map(x => x.category), ['sez_unit', 'regular', ''],
    'ordered by total billed descending');
  assert.strictEqual(N(row(r.body, 'sez_unit').total_billed), SEZ_TOTAL);
  assert.strictEqual(N(row(r.body, 'regular').total_billed), REGULAR_TOTAL);
  assert.strictEqual(N(row(r.body, '').total_billed), BLANK_SALES_TOTAL);
});

test('CA2 one category spelled two ways is one bucket, not two', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const cats = r.body.rows.map(x => x.category);
  assert.strictEqual(cats.filter(c => /regular/i.test(c)).length, 1,
    "'regular' and 'Regular ' must collapse into one row, got " + JSON.stringify(cats));
  const reg = row(r.body, 'regular');
  assert.strictEqual(N(reg.document_count), 2, 'both documents in the one bucket');
  assert.strictEqual(N(reg.b2b_count), 1, 'one of them from b2b_invoices');
  assert.strictEqual(N(reg.b2c_count), 1, 'and one from b2c_invoices');
  // Proved against the database too, so the test is not merely agreeing with
  // the constant above.
  const raw = (await db.query(
    `SELECT gst_category FROM b2c_invoices WHERE id = $1`, [INV_R2])).rows[0].gst_category;
  assert.strictEqual(raw, 'Regular ', 'the seed must still store the odd spelling');
});

test('CA3 a blank category keeps its own bucket and is not folded into regular', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const blank = row(r.body, '');
  assert.ok(blank, 'the blank bucket must exist in its own right');
  assert.strictEqual(N(blank.total_billed), BLANK_SALES_TOTAL);
  // If it were folded in, regular would be 590 heavier and the blank row gone.
  assert.strictEqual(N(row(r.body, 'regular').total_billed), REGULAR_TOTAL,
    'regular must not absorb the uncategorised document');
  assert.strictEqual(N(r.body.totals.category_count), 3);
});

test('CA4 totals come from document headers, so freight is inside them', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const t = r.body.totals;
  assert.strictEqual(N(t.document_count), 4);
  assert.strictEqual(N(t.total_billed), IN_RANGE_BILLED);
  assert.strictEqual(N(t.total_taxable), IN_RANGE_TAXABLE);
  assert.strictEqual(N(t.total_gst), IN_RANGE_GST);
  assert.strictEqual(N(t.total_transport_charge), R1_TRANSPORT);
  assert.strictEqual(N(t.total_transport_gst), R1_TRANSPORT_GST);
  // taxable + gst + freight + freight GST must reconstruct the billed total,
  // which is only true because the freight columns are read at all.
  assert.strictEqual(
    N(t.total_taxable) + N(t.total_gst) + N(t.total_transport_charge) + N(t.total_transport_gst),
    IN_RANGE_BILLED);
  // And the point of the whole rule: the line items come to less. Proved
  // against the database, not against a constant.
  const lines = N((await db.query(
    `SELECT COALESCE(SUM(total_amount),0) AS t FROM invoice_items WHERE user_id = $1`,
    [USER])).rows[0].t);
  assert.strictEqual(lines, R1_LINES, 'the seed has lines for one invoice only');
  assert.notStrictEqual(N(t.total_billed), lines);
  assert.strictEqual(N(row(r.body, 'regular').total_billed) - R2_TOTAL - lines,
    R1_TRANSPORT + R1_TRANSPORT_GST,
    'the gap between the header and its lines is exactly the freight');
});

test('CA5 the row totals add up to the period totals', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const sum = k => r.body.rows.reduce((a, x) => a + N(x[k]), 0);
  for (const k of ['total_billed', 'total_taxable', 'total_gst', 'total_paid', 'document_count']) {
    assert.strictEqual(sum(k), N(r.body.totals[k]), k + ' must reconcile');
  }
});

test('CA6 outstanding is billed less paid, per row and overall', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  assert.strictEqual(N(row(r.body, 'regular').total_paid), R1_PAID + R2_PAID);
  assert.strictEqual(N(row(r.body, 'regular').outstanding), REGULAR_TOTAL - R1_PAID - R2_PAID);
  assert.strictEqual(N(row(r.body, 'sez_unit').outstanding), SEZ_TOTAL, 'nothing paid on it');
  assert.strictEqual(N(r.body.totals.total_paid), IN_RANGE_PAID);
  assert.strictEqual(N(r.body.totals.outstanding), IN_RANGE_BILLED - IN_RANGE_PAID);
});

test('CA7 an overpaid document floors at zero instead of crediting its neighbours', async () => {
  // Without the floor, government would report -500 and the period
  // outstanding would be 500 short -- the overpayment would silently pay
  // down every other category's balance.
  const r = await api('GET', '/api/reports/category/summary?mode=sales');
  const gov = row(r.body, 'government');
  assert.ok(gov, 'the overpaid document must still be reported');
  assert.strictEqual(N(gov.total_billed), GOV_TOTAL);
  assert.strictEqual(N(gov.total_paid), GOV_PAID);
  assert.strictEqual(N(gov.outstanding), 0, 'floored, not negative');
  assert.strictEqual(N(r.body.totals.total_billed), ALL_BILLED);
  assert.strictEqual(N(r.body.totals.outstanding), ALL_BILLED - ALL_PAID);
});

// ── The payments cross-check ─────────────────────────────────────────

test('CA8 the ledger agrees with the headers, and ignores a payment of another type', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const led = r.body.ledger;
  assert.strictEqual(N(led.ledger_paid), IN_RANGE_PAID,
    'the decoy payment must not be counted: ' + JSON.stringify(led));
  assert.strictEqual(led.payment_count, 2, 'two real invoice payments in the window');
  assert.strictEqual(led.paid_matches_ledger, true);
  assert.strictEqual(led.difference_paise, 0);
  // The decoy must actually be there, or this test proves nothing.
  const decoy = (await db.query(
    `SELECT amount, invoice_type FROM payments WHERE invoice_id = $1 AND invoice_type = 'purchase'`,
    [INV_R1])).rows;
  assert.strictEqual(decoy.length, 1, 'the planted payment must exist');
  assert.strictEqual(N(decoy[0].amount), DECOY_AMOUNT);
});

test('CA9 a header that disagrees with the ledger is reported, not hidden', async () => {
  // INV_GOV's amount_paid was written straight onto the header and has no
  // payment behind it. Over the whole period the two sides must differ by
  // exactly that, in paise.
  const r = await api('GET', '/api/reports/category/summary?mode=sales');
  const led = r.body.ledger;
  assert.strictEqual(N(r.body.totals.total_paid), ALL_PAID);
  assert.strictEqual(N(led.ledger_paid), IN_RANGE_PAID, 'the ledger knows only the real payments');
  assert.strictEqual(led.paid_matches_ledger, false);
  assert.strictEqual(led.difference_paise, GOV_PAID * 100,
    'the gap must be reported in paise so it can be chased');
});

// ── Purchases ────────────────────────────────────────────────────────

test('CA10 purchase mode groups by the category on the purchase', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=purchase' + RANGE);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.mode, 'purchase');
  assert.deepStrictEqual(r.body.rows.map(x => x.category), ['', 'composition']);
  assert.strictEqual(N(row(r.body, 'composition').total_billed), PUR_C_TOTAL);
  assert.strictEqual(N(row(r.body, '').total_billed), PUR_N_TOTAL);
  assert.strictEqual(N(r.body.totals.total_billed), PURCHASES_BILLED);
  assert.strictEqual(N(r.body.totals.total_paid), PUR_C_PAID);
});

test('CA11 a NULL category is the blank bucket, not a row called null', async () => {
  const r = await api('GET', '/api/reports/category/summary?mode=purchase' + RANGE);
  assert.ok(r.body.rows.every(x => typeof x.category === 'string'),
    'every category key must be a string the page can label');
  const stored = (await db.query(
    `SELECT gst_category FROM purchases WHERE id = $1`, [PUR_N])).rows[0].gst_category;
  assert.strictEqual(stored, null, 'the seed must still store a real NULL');
  assert.strictEqual(N(row(r.body, '').document_count), 1);
});

test('CA12 the two modes never read each other\'s tables', async () => {
  const sales = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  const purch = await api('GET', '/api/reports/category/summary?mode=purchase' + RANGE);
  // The totals are different numbers, so a mode reading the wrong table
  // cannot produce the right answer.
  assert.strictEqual(N(sales.body.totals.total_billed), IN_RANGE_BILLED);
  assert.strictEqual(N(purch.body.totals.total_billed), PURCHASES_BILLED);
  assert.ok(!purch.body.rows.some(x => x.category === 'sez_unit'),
    'a sales-only category must not appear in the purchase report');
  assert.ok(!sales.body.rows.some(x => x.category === 'composition'),
    'a purchase-only category must not appear in the sales report');
  // b2b/b2c counts are meaningless on the purchase side and must not be
  // borrowed from the invoice tables.
  for (const x of purch.body.rows) {
    assert.strictEqual(N(x.b2b_count), 0);
    assert.strictEqual(N(x.b2c_count), 0);
  }
});

// ── Dates ────────────────────────────────────────────────────────────

test('CA13 each mode filters on its own date column', async () => {
  // August only. On the sales side that keeps INV-R1 and the blank B2C; on
  // the purchase side only the composition purchase.
  const aug = '?from=2026-08-01&to=2026-08-31';
  const sales = await api('GET', '/api/reports/category/summary?mode=sales' + aug.replace('?', '&'));
  assert.strictEqual(N(sales.body.totals.document_count), 2);
  assert.strictEqual(N(sales.body.totals.total_billed), R1_TOTAL + BLANK_SALES_TOTAL);
  const purch = await api('GET', '/api/reports/category/summary?mode=purchase' + aug.replace('?', '&'));
  assert.strictEqual(N(purch.body.totals.document_count), 1);
  assert.strictEqual(N(purch.body.totals.total_billed), PUR_C_TOTAL);
});

test('CA14 a boundary date is inclusive at both ends', async () => {
  // INV-R1 is dated exactly 2026-08-01 and the blank B2C exactly 2026-08-20.
  const r = await api('GET',
    '/api/reports/category/summary?mode=sales&from=2026-08-01&to=2026-08-20');
  assert.strictEqual(N(r.body.totals.document_count), 2,
    'both endpoints must be included');
  const one = await api('GET',
    '/api/reports/category/summary?mode=sales&from=2026-08-01&to=2026-08-01');
  assert.strictEqual(N(one.body.totals.document_count), 1, 'a single-day range');
  assert.strictEqual(N(one.body.totals.total_billed), R1_TOTAL);
});

test('CA15 a date on the 1st of a month comes back as that day, not the one before', async () => {
  // node-postgres turns a DATE into a JS Date at LOCAL midnight and
  // res.json() serialises it to UTC, so east of Greenwich an unguarded
  // 2026-08-01 goes out as 2026-07-31T18:30:00Z -- a day early, and in the
  // previous month. Every date here leaves through to_char().
  const r = await api('GET', '/api/reports/category/summary?mode=sales' + RANGE);
  assert.strictEqual(r.body.totals.first_date, '2026-08-01');
  assert.strictEqual(r.body.totals.last_date, '2026-09-15');
  assert.strictEqual(row(r.body, 'regular').first_date, '2026-08-01');
  assert.strictEqual(row(r.body, 'regular').last_date, '2026-09-01');
  for (const x of r.body.rows) {
    assert.match(x.first_date, /^\d{4}-\d{2}-\d{2}$/, 'a plain date string, not a timestamp');
    assert.match(x.last_date, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.deepStrictEqual(r.body.period, { from: FROM, to: TO },
    'the period is echoed back as the caller gave it');
});

test('CA16 an empty range is an empty report, not an error', async () => {
  const r = await api('GET',
    '/api/reports/category/summary?mode=sales&from=2030-01-01&to=2030-12-31');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.rows, []);
  assert.strictEqual(N(r.body.totals.document_count), 0);
  assert.strictEqual(N(r.body.totals.total_billed), 0);
  assert.strictEqual(N(r.body.totals.outstanding), 0);
  assert.strictEqual(r.body.totals.first_date, null);
  assert.strictEqual(r.body.ledger.paid_matches_ledger, true, '0 equals 0');
});

// ── Refusals and scoping ─────────────────────────────────────────────

test('CA17 an unknown mode is refused rather than quietly defaulted', async () => {
  for (const mode of ['nonsense', 'SALES; DROP TABLE users', '', 'invoice']) {
    const r = await api('GET', '/api/reports/category/summary?mode=' + encodeURIComponent(mode));
    if (mode === '') {
      // Absent and empty both mean "the default", which is sales.
      assert.strictEqual(r.status, 200, 'an empty mode falls back to sales');
      assert.strictEqual(r.body.mode, 'sales');
    } else {
      assert.strictEqual(r.status, 400, 'mode=' + mode + ' must be refused');
    }
  }
  // The table is still there, which it would not be if the value had reached
  // the SQL text.
  assert.ok(N((await db.query('SELECT COUNT(*)::int AS c FROM users')).rows[0].c) >= 2);
});

test('CA18 a malformed or inverted date range is refused', async () => {
  for (const q of ['&from=not-a-date', '&to=2026-13-45', '&from=2026/08/01',
    '&from=2026-09-30&to=2026-08-01']) {
    const r = await api('GET', '/api/reports/category/summary?mode=sales' + q);
    assert.strictEqual(r.status, 400, q + ' must be refused: ' + JSON.stringify(r.body));
  }
});

test('CA19 the report is scoped to the token, not to the database', async () => {
  const mine = await api('GET', '/api/reports/category/summary?mode=sales');
  assert.ok(!mine.body.rows.some(x => x.category === 'export'),
    "another tenant's category must not appear");
  assert.strictEqual(N(mine.body.totals.total_billed), ALL_BILLED,
    'and its 99999 must not be inside the total');

  const theirs = await api('GET', '/api/reports/category/summary?mode=sales',
    { token: OTHER_TOKEN });
  assert.strictEqual(theirs.status, 200);
  assert.deepStrictEqual(theirs.body.rows.map(x => x.category), ['export']);
  assert.strictEqual(N(theirs.body.totals.total_billed), 99999);
  assert.strictEqual(N(theirs.body.ledger.ledger_paid), 0,
    "and the other tenant's payments must not leak either");
});

test('CA20 the endpoint requires a token and refuses every writing verb', async () => {
  const anon = await api('GET', '/api/reports/category/summary?mode=sales', { token: null });
  assert.strictEqual(anon.status, 401);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = await api(method, '/api/reports/category/summary?mode=sales', { body: {} });
    assert.ok(r.status === 404 || r.status === 405,
      method + ' must not be routed here, got ' + r.status);
  }
});

test('CA21 the report reads and writes nothing', async () => {
  const before = await db.query(
    `SELECT (SELECT COUNT(*) FROM b2b_invoices) AS b2b,
            (SELECT COUNT(*) FROM b2c_invoices) AS b2c,
            (SELECT COUNT(*) FROM purchases) AS pur,
            (SELECT COUNT(*) FROM payments) AS pay,
            (SELECT COALESCE(SUM(amount_paid),0) AS s FROM b2b_invoices) AS paid`);
  for (const mode of ['sales', 'purchase']) {
    await api('GET', '/api/reports/category/summary?mode=' + mode);
    await api('GET', '/api/reports/category/summary?mode=' + mode + RANGE);
  }
  const after = await db.query(
    `SELECT (SELECT COUNT(*) FROM b2b_invoices) AS b2b,
            (SELECT COUNT(*) FROM b2c_invoices) AS b2c,
            (SELECT COUNT(*) FROM purchases) AS pur,
            (SELECT COUNT(*) FROM payments) AS pay,
            (SELECT COALESCE(SUM(amount_paid),0) AS s FROM b2b_invoices) AS paid`);
  assert.deepStrictEqual(after.rows[0], before.rows[0],
    'a report must not change a single business record');
});

test('CA22 a payment made outside the window still counts when its document is inside', async () => {
  // The rule this pins down. Both sides of the cross-check are scoped by the
  // DOCUMENT's date and neither is scoped by the payment's:
  //
  //   * totals.total_paid is SUM(amount_paid) off the headers, and that
  //     column is CUMULATIVE for the life of the document -- it has no idea
  //     which period a payment fell in;
  //   * so the ledger side must select the payments of those same documents,
  //     whenever they were made.
  //
  // Filter the ledger by payment_date instead and every part-paid document
  // reports drift that is not there: the header would carry a payment the
  // ledger had just excluded. The report would cry wolf on ordinary trading
  // and teach the reader to ignore the warning.
  //
  // August alone. INV_R1 is dated 2026-08-01 and its only payment is dated
  // 2026-09-20 -- a month outside the window.
  const aug = '&from=2026-08-01&to=2026-08-31';

  // Proved against the database first, so the test cannot pass because the
  // seed drifted and the dates happen to fall inside after all.
  // to_char here for the same reason the route uses it everywhere: read as a
  // DATE, node-postgres hands back a JS Date at LOCAL midnight, and
  // .toISOString() then reports 2026-08-01 as 2026-07-31 east of Greenwich.
  // The first draft of this test did exactly that and failed on its own
  // arithmetic rather than on the product.
  const dates = (await db.query(
    `SELECT to_char(p.payment_date, 'YYYY-MM-DD') AS pay_date,
            to_char(i.invoice_date, 'YYYY-MM-DD') AS doc_date
       FROM payments p JOIN b2b_invoices i ON i.id = p.invoice_id
      WHERE p.invoice_id = $1 AND p.invoice_type = 'b2b'`, [INV_R1])).rows;
  assert.strictEqual(dates.length, 1, 'INV_R1 must have exactly one real payment');
  const pay = dates[0].pay_date;
  const doc = dates[0].doc_date;
  assert.strictEqual(doc, '2026-08-01', 'the document must be inside August');
  assert.ok(pay > '2026-08-31', 'and the payment must be outside it, got ' + pay);

  const r = await api('GET', '/api/reports/category/summary?mode=sales' + aug);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  // Two documents in August: INV_R1 (regular) and the uncategorised B2C.
  assert.strictEqual(N(r.body.totals.document_count), 2);
  assert.strictEqual(N(r.body.totals.total_billed), R1_TOTAL + BLANK_SALES_TOTAL);
  // The header's cumulative figure.
  assert.strictEqual(N(r.body.totals.total_paid), R1_PAID);
  // And the ledger agrees, which is only possible because it followed the
  // document rather than the calendar.
  assert.strictEqual(N(r.body.ledger.ledger_paid), R1_PAID,
    'the September payment of an August invoice must be counted: '
    + JSON.stringify(r.body.ledger));
  assert.strictEqual(r.body.ledger.payment_count, 1);
  assert.strictEqual(r.body.ledger.paid_matches_ledger, true);
  assert.strictEqual(r.body.ledger.difference_paise, 0);

  // Same rule on the purchase side: PUR_C is dated 2026-08-10 and was paid
  // on 2026-09-20.
  const p = await api('GET', '/api/reports/category/summary?mode=purchase' + aug);
  assert.strictEqual(N(p.body.totals.document_count), 1);
  assert.strictEqual(N(p.body.totals.total_paid), PUR_C_PAID);
  assert.strictEqual(N(p.body.ledger.ledger_paid), PUR_C_PAID,
    'and on the purchase side too: ' + JSON.stringify(p.body.ledger));
  assert.strictEqual(p.body.ledger.paid_matches_ledger, true);

  // The converse must still hold inside this narrow window: a document
  // OUTSIDE it contributes nothing, even though its payment is in range.
  // INV_GOV is dated 2026-10-15, so neither its 1500 nor anything else of
  // October may appear above.
  assert.ok(!r.body.rows.some(x => x.category === 'government'),
    'an October document must not be pulled into August');
});
