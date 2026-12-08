// Daily Expenses through its real HTTP surface and a real database.
//
// Creating, listing, editing and deleting an expense, that it is still there
// after a fresh login, that the server ignores a column the browser had no
// business sending, and that none of it moves a purchase or an invoice total.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('daily expenses API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'expenses-test-secret';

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

let server, base, db, USER, TOKEN, CAT, PURCHASE_ID;
const tok = id => jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function api(method, url, { token, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}
const num = v => (v === null || v === undefined ? null : Number(v));

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();
  await db.query('TRUNCATE users CASCADE');
  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('expenses@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Scratch Co')`, [USER]);
  TOKEN = tok(USER);
  CAT = (await db.query(
    `INSERT INTO expense_categories (user_id,name) VALUES ($1,'Petrol') RETURNING id`, [USER])).rows[0].id;
  // A purchase to stand beside the expenses, so "an expense never moves a
  // purchase total" is checked against a real row rather than an empty table.
  const vendor = (await db.query(
    `INSERT INTO vendors (user_id,name,state) VALUES ($1,'Acme','Tamil Nadu') RETURNING id`, [USER])).rows[0].id;
  PURCHASE_ID = (await db.query(
    `INSERT INTO purchases (user_id,vendor_id,vendor_name,purchase_number,purchase_date,
       taxable_amount,gst_percentage,gst_amount,cgst,sgst,igst,total_amount,supply_type)
     VALUES ($1,$2,'Acme','EXP-1','2026-12-01',1000,18,180,90,90,0,1180,'intrastate')
     RETURNING id`, [USER, vendor])).rows[0].id;

  const port = await freePort();
  server = await startServer(port);
  base = `http://127.0.0.1:${port}/api`;
});

test.after(async () => {
  if (server) server.kill();
  if (db) { await db.query('TRUNCATE users CASCADE'); await db.end(); }
});

let created;

test('DA1 an expense is created and stored exactly as sent', async () => {
  const r = await api('POST', '/expenses', { token: TOKEN, body: {
    category_id: CAT, category_name: 'Petrol', expense_date: '2026-12-02',
    amount: 1250.50, payment_method: 'upi', payee: 'HP Petrol',
    description: 'Bike petrol', notes: 'KA-01 vehicle, approved by Ravi'
  }});
  assert.ok(r.status === 200 || r.status === 201, 'created, got ' + r.status);
  created = (r.body && (r.body.id || (r.body[0] && r.body[0].id)));
  assert.ok(created, 'the new id came back');

  const row = (await db.query('SELECT * FROM expenses WHERE id = $1', [created])).rows[0];
  assert.strictEqual(num(row.amount), 1250.50);
  assert.strictEqual(row.payment_method, 'upi');
  assert.strictEqual(row.notes, 'KA-01 vehicle, approved by Ravi');
  assert.strictEqual(row.description, 'Bike petrol');
  assert.strictEqual(row.user_id, USER, 'owned by the session, not the body');
  assert.ok(row.created_at && row.updated_at, 'created_at and updated_at are set');
});

test('DA2 it appears in the list', async () => {
  const r = await api('GET', '/expenses', { token: TOKEN });
  assert.strictEqual(r.status, 200);
  assert.ok(Array.isArray(r.body));
  const mine = r.body.find(x => x.id === created);
  assert.ok(mine, 'the saved expense is listed');
  assert.strictEqual(mine.notes, 'KA-01 vehicle, approved by Ravi');
});

test('DA3 editing changes only what was sent', async () => {
  const r = await api('PATCH', '/expenses?eq_id=' + created, { token: TOKEN, body: {
    amount: 1300, notes: 'rate corrected'
  }});
  assert.strictEqual(r.status, 200);
  const row = (await db.query('SELECT * FROM expenses WHERE id = $1', [created])).rows[0];
  assert.strictEqual(num(row.amount), 1300);
  assert.strictEqual(row.notes, 'rate corrected');
  assert.strictEqual(row.description, 'Bike petrol', 'untouched fields survive the edit');
  assert.strictEqual(row.payment_method, 'upi');
});

test('DA4 a column the browser had no business sending is ignored, not stored', async () => {
  const before = (await db.query('SELECT * FROM expenses WHERE id = $1', [created])).rows[0];
  const r = await api('PATCH', '/expenses?eq_id=' + created, { token: TOKEN, body: {
    notes: 'legit', user_id: '00000000-0000-0000-0000-000000000000', total_amount: 99999
  }});
  assert.ok(r.status < 500, 'no crash, got ' + r.status);
  const after = (await db.query('SELECT * FROM expenses WHERE id = $1', [created])).rows[0];
  assert.strictEqual(after.user_id, before.user_id, 'ownership cannot be reassigned');
  assert.strictEqual(after.notes, 'legit');
});

test('DA5 server-side date and category filters narrow the list', async () => {
  await api('POST', '/expenses', { token: TOKEN, body: {
    category_name: 'Tea', expense_date: '2026-11-01', amount: 40, payment_method: 'cash' } });
  const dec = await api('GET', '/expenses?gte_expense_date=2026-12-01&lte_expense_date=2026-12-31', { token: TOKEN });
  assert.ok(dec.body.every(r => r.expense_date >= '2026-12-01' && r.expense_date <= '2026-12-31'),
    'only December rows came back');
  assert.ok(dec.body.some(r => r.id === created));
  const tea = await api('GET', '/expenses?eq_category_name=Tea', { token: TOKEN });
  assert.ok(tea.body.length >= 1 && tea.body.every(r => r.category_name === 'Tea'));
});

test('DA6 it is still there after logging in again', async () => {
  // A brand-new token for the same account, and a brand-new connection: the
  // record has to come from the database, not from anything in memory.
  const fresh = tok(USER);
  const r = await api('GET', '/expenses?eq_id=' + created, { token: fresh });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.length, 1);
  assert.strictEqual(num(r.body[0].amount), 1300);

  const other = new Client({ connectionString: SCRATCH });
  await other.connect();
  const row = (await other.query('SELECT amount, notes FROM expenses WHERE id = $1', [created])).rows[0];
  await other.end();
  assert.strictEqual(num(row.amount), 1300);
  assert.strictEqual(row.notes, 'legit');
});

test('DA7 an expense moves no purchase and no invoice total', async () => {
  const purchaseBefore = (await db.query('SELECT taxable_amount, gst_amount, total_amount FROM purchases WHERE id = $1', [PURCHASE_ID])).rows[0];
  const invSumBefore = (await db.query('SELECT coalesce(sum(total_amount),0)::text s FROM b2b_invoices')).rows[0].s;

  await api('POST', '/expenses', { token: TOKEN, body: {
    category_name: 'Rent', expense_date: '2026-12-03', amount: 25000, payment_method: 'bank_transfer' } });

  const purchaseAfter = (await db.query('SELECT taxable_amount, gst_amount, total_amount FROM purchases WHERE id = $1', [PURCHASE_ID])).rows[0];
  const invSumAfter = (await db.query('SELECT coalesce(sum(total_amount),0)::text s FROM b2b_invoices')).rows[0].s;

  assert.deepStrictEqual(purchaseAfter, purchaseBefore, 'the purchase is untouched');
  assert.strictEqual(invSumAfter, invSumBefore, 'invoice totals are untouched');
  // And no expense ever carries GST columns at all.
  const cols = (await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'expenses' AND column_name IN ('igst','cgst','sgst','gst_amount','taxable_amount')`)).rows;
  assert.strictEqual(cols.length, 0, 'expenses has no GST columns to contaminate a return');
});

test('DA8 deleting removes the row and leaves the rest alone', async () => {
  const before = Number((await db.query('SELECT count(*)::int c FROM expenses')).rows[0].c);
  const r = await api('DELETE', '/expenses?eq_id=' + created, { token: TOKEN });
  assert.ok(r.status === 200 || r.status === 204, 'deleted, got ' + r.status);
  const gone = (await db.query('SELECT 1 FROM expenses WHERE id = $1', [created])).rows;
  assert.strictEqual(gone.length, 0, 'the row is gone');
  const after = Number((await db.query('SELECT count(*)::int c FROM expenses')).rows[0].c);
  assert.strictEqual(after, before - 1, 'exactly one row was removed');
});
