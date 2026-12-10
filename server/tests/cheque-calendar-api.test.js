// The cheque calendar, through the real HTTP surface and a real database.
//
// What it answers: on any given day, which cheques are dated for that day,
// which way is the money going, and is it still a promise or has it
// actually moved. The question behind it — "is there enough in that
// account on the 14th?" — cannot be answered from one side alone, so
// cheques IN (sales invoices) and OUT (purchases, purchase orders) share
// one calendar.
//
// The rules held here:
//
//   * cheque_date, never payment_date. A post-dated cheque is exactly the
//     case where those differ, and it is why this view exists.
//   * Direction is derived from the document, not stored.
//   * A cheque is joined to its document on BOTH id and type — invoice_id
//     is not unique across four tables.
//   * A pending cheque is not money. A bounced one is neither money nor
//     expected.
//   * One tenant never sees another's cheques.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup TRUNCATEs users CASCADE.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('cheque calendar API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'cheque-calendar-test-secret';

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
let USER, TOKEN, OTHER, OTHER_TOKEN, ACCT, OTHER_ACCT;
const tok = id => jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function api(method, url, { token = TOKEN } = {}) {
  const res = await fetch(base + url, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

// One cheque, against a document of the given kind, owned by `user`.
async function cheque({ kind, user = USER, amount, chequeDate, paymentDate = '2026-01-01', status = 'pending', number }) {
  let docId;
  if (kind === 'b2b' || kind === 'b2c') {
    const table = kind === 'b2b' ? 'b2b_invoices' : 'b2c_invoices';
    const gst = kind === 'b2b' ? "'29ABCDE1234F1Z5'" : 'NULL';
    docId = (await db.query(
      `INSERT INTO ${table} (user_id, gst_number, customer_name, invoice_number, invoice_date,
         taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
       VALUES ($1, ${gst}, $2, $3, '2026-01-01', $4, 18, 0, $4, 'intrastate') RETURNING id`,
      [user, 'Cust ' + number, 'INV-' + number, amount])).rows[0].id;
  } else if (kind === 'purchase') {
    docId = (await db.query(
      `INSERT INTO purchases (user_id, vendor_name, purchase_number, purchase_date,
         taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
       VALUES ($1, $2, $3, '2026-01-01', $4, 18, 0, $4, 'intrastate') RETURNING id`,
      [user, 'Vend ' + number, 'PUR-' + number, amount])).rows[0].id;
  } else {
    docId = (await db.query(
      `INSERT INTO purchase_orders (user_id, document_number, document_date, vendor_name, total_amount)
       VALUES ($1, $2, '2026-01-01', $3, $4) RETURNING id`,
      [user, 'PO-' + number, 'Vend ' + number, amount])).rows[0].id;
  }
  await db.query(
    `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date,
       bank_account_id, cheque_number, cheque_date, cheque_status)
     VALUES ($1,$2,$3,$4,'cheque',$5,$6,$7,$8,$9)`,
    [user, docId, kind, amount, paymentDate, user === USER ? ACCT : OTHER_ACCT, number, chequeDate, status]);
  return docId;
}

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();

  // Meaningless against a schema that predates the feature, and a pile of
  // 500s is a worse answer than saying so.
  const { rows: chq } = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'payments' AND column_name IN ('cheque_number','cheque_date','cheque_status')`);
  if (chq.length !== 3) {
    throw new Error('the scratch database has not had migration_cheque_tracking.sql applied');
  }
  const { rows: po } = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'purchase_orders' AND column_name = 'amount_paid'`);
  if (!po.length) {
    throw new Error('the scratch database has not had migration_purchase_order_payments.sql applied');
  }

  await db.query('TRUNCATE users CASCADE');
  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('chq@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Cheque Co')`, [USER]);
  TOKEN = tok(USER);
  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('chq-other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  ACCT = (await db.query(
    `INSERT INTO bank_accounts (user_id,nickname,bank_name,account_holder,account_number)
     VALUES ($1,'SBI Current','State Bank','Cheque Co','1234567890') RETURNING id`, [USER])).rows[0].id;

  // The other tenant needs one too: payments_cheque_complete requires an
  // account on every cheque, so a null here would fail the insert, not the test.
  OTHER_ACCT = (await db.query(
    `INSERT INTO bank_accounts (user_id,nickname,bank_name,account_holder,account_number)
     VALUES ($1,'HDFC Current','HDFC Bank','Other Co','9876543210') RETURNING id`, [OTHER])).rows[0].id;

  // One of each kind, on known dates.
  await cheque({ kind: 'b2b',            amount: 10000, chequeDate: '2026-03-10', number: 'C1' });
  await cheque({ kind: 'b2c',            amount: 2000,  chequeDate: '2026-03-10', number: 'C2', status: 'cleared' });
  await cheque({ kind: 'purchase',       amount: 5000,  chequeDate: '2026-03-14', number: 'C3' });
  await cheque({ kind: 'purchase_order', amount: 7000,  chequeDate: '2026-03-14', number: 'C4', status: 'bounced' });
  // Outside March, to prove the range actually filters.
  await cheque({ kind: 'purchase',       amount: 999,   chequeDate: '2026-04-02', number: 'C5' });
  // Dated far from when it was handed over: the post-dated case.
  await cheque({ kind: 'b2b', amount: 3000, paymentDate: '2026-03-01', chequeDate: '2026-05-20', number: 'C6' });
  // Another tenant's cheque, same dates.
  await cheque({ kind: 'purchase', user: OTHER, amount: 88888, chequeDate: '2026-03-10', number: 'C7' });

  const port = await freePort();
  base = 'http://127.0.0.1:' + port;
  server = await startServer(port);
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

const byNumber = (rows, n) => rows.find(r => r.cheque_number === n);

test('CC1 every cheque in the window comes back, with its document and party', async () => {
  const r = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  assert.strictEqual(r.status, 200);
  const rows = r.body.cheques;
  assert.strictEqual(rows.length, 4, 'four in March, and not C5 or C6');
  const c1 = byNumber(rows, 'C1');
  assert.strictEqual(c1.invoice_type, 'b2b');
  assert.strictEqual(c1.document_number, 'INV-C1');
  assert.strictEqual(c1.party_name, 'Cust C1');
  assert.strictEqual(Number(c1.amount), 10000);
  const c4 = byNumber(rows, 'C4');
  assert.strictEqual(c4.invoice_type, 'purchase_order');
  assert.strictEqual(c4.document_number, 'PO-C4');
  assert.strictEqual(c4.party_name, 'Vend C4');
});

test('CC2 direction comes from the document: a sale is IN, a purchase is OUT', async () => {
  const r = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  const rows = r.body.cheques;
  assert.strictEqual(byNumber(rows, 'C1').direction, 'in',  'b2b');
  assert.strictEqual(byNumber(rows, 'C2').direction, 'in',  'b2c');
  assert.strictEqual(byNumber(rows, 'C3').direction, 'out', 'purchase');
  assert.strictEqual(byNumber(rows, 'C4').direction, 'out', 'purchase order');
});

test('CC3 placed by cheque_date, not the day it was handed over', async () => {
  // C6 was handed over on 1 March and is dated 20 May. It belongs in May.
  const march = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  assert.strictEqual(byNumber(march.body.cheques, 'C6'), undefined, 'not in March');
  const may = await api('GET', '/api/reports/cheques?from=2026-05-01&to=2026-05-31');
  const c6 = byNumber(may.body.cheques, 'C6');
  assert.ok(c6, 'in May, where it can actually be presented');
  assert.match(c6.payment_date, /2026-03-01/, 'while still recording when it was taken');
});

test('CC4 the totals split by status and direction, and a bounce is in neither', async () => {
  const r = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  const t = r.body.totals;
  // pending: C1 in 10000, C3 out 5000
  assert.strictEqual(t.pending.in, 10000);
  assert.strictEqual(t.pending.out, 5000);
  assert.strictEqual(t.pending.count, 2);
  // cleared: C2 in 2000
  assert.strictEqual(t.cleared.in, 2000);
  assert.strictEqual(t.cleared.out, 0);
  // bounced: C4 out 7000 — counted here and in neither of the others
  assert.strictEqual(t.bounced.out, 7000);
  assert.strictEqual(t.bounced.count, 1);
  assert.strictEqual(t.pending.out + t.cleared.out, 5000, 'the bounce is not expected money');
});

test('CC5 a cheque is joined to its OWN document, not a same-id one', async () => {
  // invoice_id is not unique across four tables; a join on id alone would
  // attach this purchase's cheque to the invoice that shares its id.
  const { rows: [{ id }] } = await db.query(
    `INSERT INTO purchases (user_id, vendor_name, purchase_number, purchase_date,
       taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
     VALUES ($1,'Collide Vendor','PUR-COLLIDE','2026-06-01',100,18,0,100,'intrastate') RETURNING id`, [USER]);
  // A b2b invoice carrying the SAME id as that purchase.
  await db.query(
    `INSERT INTO b2b_invoices (id, user_id, gst_number, customer_name, invoice_number, invoice_date,
       taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
     VALUES ($1,$2,'29ABCDE1234F1Z5','Collide Customer','INV-COLLIDE','2026-06-01',100,18,0,100,'intrastate')`,
    [id, USER]);
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date,
       bank_account_id,cheque_number,cheque_date,cheque_status)
     VALUES ($1,$2,'purchase',100,'cheque','2026-06-01',$3,'C8','2026-06-15','pending')`, [USER, id, ACCT]);

  const r = await api('GET', '/api/reports/cheques?from=2026-06-01&to=2026-06-30');
  const rows = r.body.cheques.filter(x => x.cheque_number === 'C8');
  assert.strictEqual(rows.length, 1, 'exactly one row, not one per table sharing the id');
  assert.strictEqual(rows[0].document_number, 'PUR-COLLIDE');
  assert.strictEqual(rows[0].direction, 'out');
});

test('CC6 a cheque with no cheque_date is left off rather than guessed onto one', async () => {
  // Rows that predate cheque tracking have NULL there. Inventing a
  // presentation date they never had would make the calendar lie.
  const { rows: [{ id }] } = await db.query(
    `INSERT INTO purchases (user_id, vendor_name, purchase_number, purchase_date,
       taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
     VALUES ($1,'Legacy Vendor','PUR-LEGACY','2026-07-01',500,18,0,500,'intrastate') RETURNING id`, [USER]);
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date)
     VALUES ($1,$2,'purchase',500,'cheque','2026-07-05')`, [USER, id]);
  const r = await api('GET', '/api/reports/cheques?from=2026-07-01&to=2026-07-31');
  assert.strictEqual(r.body.cheques.length, 0, 'a legacy cheque is not placed on a day it never named');
});

test('CC7 only cheques — a cash or transfer payment is never on the calendar', async () => {
  const { rows: [{ id }] } = await db.query(
    `INSERT INTO purchases (user_id, vendor_name, purchase_number, purchase_date,
       taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
     VALUES ($1,'Cash Vendor','PUR-CASH','2026-08-01',700,18,0,700,'intrastate') RETURNING id`, [USER]);
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date)
     VALUES ($1,$2,'purchase',700,'cash','2026-08-05')`, [USER, id]);
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date,bank_account_id)
     VALUES ($1,$2,'purchase',100,'bank_transfer','2026-08-06',$3)`, [USER, id, ACCT]);
  const r = await api('GET', '/api/reports/cheques?from=2026-08-01&to=2026-08-31');
  assert.strictEqual(r.body.cheques.length, 0);
});

test('CC8 one tenant never sees another\'s cheques', async () => {
  const mine = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  assert.strictEqual(mine.body.cheques.some(c => c.cheque_number === 'C7'), false);
  const theirs = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31', { token: OTHER_TOKEN });
  assert.strictEqual(theirs.body.cheques.length, 1);
  assert.strictEqual(theirs.body.cheques[0].cheque_number, 'C7');
  assert.strictEqual(Number(theirs.body.totals.pending.out), 88888);
});

test('CC9 the account a cheque is drawn on or deposited into comes with it', async () => {
  const r = await api('GET', '/api/reports/cheques?from=2026-03-01&to=2026-03-31');
  const c3 = byNumber(r.body.cheques, 'C3');
  assert.strictEqual(c3.bank_nickname, 'SBI Current');
  assert.strictEqual(c3.bank_name, 'State Bank');
  // The full number is NOT in the payload: it has no business on a
  // calendar, and nothing here needs it.
  assert.strictEqual('account_number' in c3, false);
});

test('CC10 it needs sign-in, and refuses a nonsense range', async () => {
  const anon = await api('GET', '/api/reports/cheques', { token: null });
  assert.strictEqual(anon.status, 401);
  const bad = await api('GET', '/api/reports/cheques?from=2026-13-45&to=2026-03-31');
  assert.strictEqual(bad.status, 400);
  const backwards = await api('GET', '/api/reports/cheques?from=2026-05-01&to=2026-03-01');
  assert.strictEqual(backwards.status, 400);
});

test('CC11 with no range it returns every cheque that has a date', async () => {
  const r = await api('GET', '/api/reports/cheques');
  assert.strictEqual(r.status, 200);
  const numbers = r.body.cheques.map(c => c.cheque_number).sort();
  assert.deepStrictEqual(numbers, ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C8']);
  // Sorted by the date they fall due, which is how a calendar reads them.
  const dates = r.body.cheques.map(c => String(c.cheque_date));
  assert.deepStrictEqual(dates, dates.slice().sort(), 'returned in cheque_date order');
});
