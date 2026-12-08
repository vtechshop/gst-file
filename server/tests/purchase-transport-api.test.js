// The transport charge through its real HTTP surface.
//
// The browser gets to say WHAT the vendor charged and at WHAT RATE. It does
// not get to say what the tax was: the server recomputes that from the two,
// and refuses a charge with no rate at all. These run the real route against
// a real database and read the stored row back, because the point of the
// rule is what ends up in the record.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('purchase transport API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'transport-test-secret';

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

let server, base, db, USER, TOKEN, VENDOR, PROD;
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
const msg = r => (r && r.body && r.body.error && r.body.error.message) || '';
const code = r => (r && r.body && r.body.error && r.body.error.code) || '';

// A purchase of 10000 at 18%, to which freight is added by `over`.
function header(over) {
  return Object.assign({
    vendor_id: VENDOR, vendor_name: 'Acme Freight', vendor_gstin: '33AAAAA0000A1Z5',
    state: 'Tamil Nadu', district: 'Coimbatore', supply_type: 'intrastate',
    purchase_number: 'PT-' + Math.random().toString(36).slice(2, 9),
    purchase_date: '2026-10-01',
    taxable_amount: 10000, gst_percentage: 18, gst_amount: 1800,
    cgst: 900, sgst: 900, igst: 0, total_amount: 11800,
    payment_status: 'unpaid', amount_paid: 0
  }, over || {});
}
function line() {
  return {
    product_id: PROD, product_name: 'Machine A', hsn_code: '84388090', unit: 'PCS',
    quantity: 10, rate: 1000, discount_percentage: 0, gst_percentage: 18,
    taxable_value: 10000, gst_amount: 1800, cgst: 900, sgst: 900, igst: 0, total_amount: 11800
  };
}
const save = (over, editId) => api('POST', '/purchases/purchase/save-with-items',
  { token: TOKEN, body: { editId, header: header(over), items: [line()] } });

const stored = async (id) => (await db.query(
  `SELECT transport_charge, transport_gst_rate, transport_gst_amount,
          taxable_amount, gst_amount, total_amount
     FROM purchases WHERE id = $1`, [id])).rows[0];
// NUMERIC comes back as a string; compare as numbers, keeping NULL distinct.
const num = v => (v === null || v === undefined ? null : Number(v));
const triple = r => [num(r.transport_charge), num(r.transport_gst_rate), num(r.transport_gst_amount)];

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();
  await db.query('TRUNCATE users CASCADE');
  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('transport@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Scratch Co')`, [USER]);
  TOKEN = tok(USER);
  VENDOR = (await db.query(
    `INSERT INTO vendors (user_id,name,gstin,state) VALUES ($1,'Acme Freight','33AAAAA0000A1Z5','Tamil Nadu') RETURNING id`,
    [USER])).rows[0].id;
  PROD = (await db.query(
    `INSERT INTO products (user_id,name,hsn_code,unit,gst_percentage,stock)
     VALUES ($1,'Machine A','84388090','PCS',18,0) RETURNING id`, [USER])).rows[0].id;

  const port = await freePort();
  server = await startServer(port);
  base = `http://127.0.0.1:${port}/api`;
});

test.after(async () => {
  if (server) server.kill();
  if (db) { await db.query('TRUNCATE users CASCADE'); await db.end(); }
});

test('TA1 a charge with no rate is refused, and nothing is written', async () => {
  const before = Number((await db.query('SELECT COUNT(*)::int c FROM purchases')).rows[0].c);
  const r = await save({ transport_charge: 1000, transport_gst_rate: null });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(code(r), 'transport_rate_missing');
  assert.match(msg(r), /GST rate the vendor charged on transport/);
  const after = Number((await db.query('SELECT COUNT(*)::int c FROM purchases')).rows[0].c);
  assert.strictEqual(after, before, 'the refused purchase was not saved');

  // The same when the key is simply absent rather than null.
  const r2 = await save({ transport_charge: 500 });
  assert.strictEqual(r2.status, 400);
  assert.strictEqual(code(r2), 'transport_rate_missing');
});

test('TA2 0% is accepted: the charge is stored, taxed at nothing', async () => {
  const r = await save({
    transport_charge: 1000, transport_gst_rate: 0, transport_gst_amount: 0,
    taxable_amount: 11000, gst_amount: 1800, cgst: 900, sgst: 900, total_amount: 12800
  });
  assert.strictEqual(r.status, 200, msg(r));
  assert.deepStrictEqual(triple(await stored(r.body.id)), [1000, 0, 0],
    '0% is a decision, stored as one — not read back as "unchosen"');
});

test('TA3 a charge with a rate stores the tax the SERVER derives, not the one sent', async () => {
  // The browser claims 5000 of tax on 1000 at 18%. The server stores 180.
  const r = await save({
    transport_charge: 1000, transport_gst_rate: 18, transport_gst_amount: 5000,
    taxable_amount: 11000, gst_amount: 1980, cgst: 990, sgst: 990, total_amount: 12980
  });
  assert.strictEqual(r.status, 200, msg(r));
  assert.deepStrictEqual(triple(await stored(r.body.id)), [1000, 18, 180],
    'the claimed 5000 is discarded — this is what stops the tax being counted twice');
});

test('TA4 a rate that is not a GST slab is refused', async () => {
  for (const bad of [7, 19.5, -1, 101, 'abc', true, []]) {
    const r = await save({ transport_charge: 1000, transport_gst_rate: bad });
    assert.strictEqual(r.status, 400, JSON.stringify(bad) + ' must be refused');
  }
  const r = await save({ transport_charge: 1000, transport_gst_rate: 7 });
  assert.match(msg(r), /not a GST rate slab/);
});

test('TA5 a negative charge is refused', async () => {
  const r = await save({ transport_charge: -1, transport_gst_rate: 18 });
  assert.strictEqual(r.status, 400);
  assert.match(msg(r), /cannot be negative/);
});

test('TA6 no freight at all: all three columns stay NULL', async () => {
  const r = await save({ transport_charge: null, transport_gst_rate: null, transport_gst_amount: null });
  assert.strictEqual(r.status, 200, msg(r));
  assert.deepStrictEqual(triple(await stored(r.body.id)), [null, null, null]);

  // A zero charge needs no rate, and is NOT the same fact as no charge.
  const z = await save({ transport_charge: 0, transport_gst_rate: null });
  assert.strictEqual(z.status, 200, msg(z));
  const row = triple(await stored(z.body.id));
  assert.strictEqual(row[0], 0, 'billed, and free');
  assert.strictEqual(row[2], 0);
});

test('TA7 a purchase saved with no transport keys at all still saves', async () => {
  // Exactly what Purchase Returns, Purchase Order entry and any older page
  // send: the three keys are simply not in the payload.
  const r = await save({});
  assert.strictEqual(r.status, 200, msg(r));
  assert.deepStrictEqual(triple(await stored(r.body.id)), [null, null, null]);
});

test('TA8 an existing NULL purchase can be edited without touching freight', async () => {
  const created = await save({});
  assert.strictEqual(created.status, 200, msg(created));
  const id = created.body.id;
  assert.deepStrictEqual(triple(await stored(id)), [null, null, null]);

  // Editing it, sending no transport keys — the pre-migration shape.
  const edited = await save({ vendor_name: 'Acme Freight (edited)' }, id);
  assert.strictEqual(edited.status, 200, msg(edited));
  assert.deepStrictEqual(triple(await stored(id)), [null, null, null],
    'an absent key means "not touching freight", never "clear it"');
  const row = await db.query('SELECT vendor_name FROM purchases WHERE id=$1', [id]);
  assert.strictEqual(row.rows[0].vendor_name, 'Acme Freight (edited)', 'the edit itself landed');
});

test('TA9 freight can be added to an old purchase, and cleared again', async () => {
  const created = await save({});
  const id = created.body.id;

  const added = await save({
    transport_charge: 2000, transport_gst_rate: 5,
    taxable_amount: 12000, gst_amount: 1900, cgst: 950, sgst: 950, total_amount: 13900
  }, id);
  assert.strictEqual(added.status, 200, msg(added));
  assert.deepStrictEqual(triple(await stored(id)), [2000, 5, 100], '2000 at 5%');

  // Clearing it: an explicit null charge empties all three.
  const cleared = await save({
    transport_charge: null,
    taxable_amount: 10000, gst_amount: 1800, cgst: 900, sgst: 900, total_amount: 11800
  }, id);
  assert.strictEqual(cleared.status, 200, msg(cleared));
  assert.deepStrictEqual(triple(await stored(id)), [null, null, null],
    'a cleared charge takes its rate and its tax with it — no credit against nothing');
});

test('TA11 an intra-state charge stores the tax its two halves add up to', async () => {
  // 55.40 at 12% is CGST 3.32 + SGST 3.32 = 6.64. Rounding the combined
  // 6.648 in one step would store 6.65, a paisa more than the tax in the
  // cgst/sgst columns beside it - which is what made the printed sheet
  // fail to add up. Inter-state has no halves, so it stores 6.65.
  const intra = await save({
    supply_type: 'intrastate',
    transport_charge: 55.4, transport_gst_rate: 12,
    taxable_amount: 10055.4, gst_amount: 1806.64, cgst: 903.32, sgst: 903.32, igst: 0,
    total_amount: 11862
  });
  assert.strictEqual(intra.status, 200, msg(intra));
  const intraRow = await stored(intra.body.id);
  assert.deepStrictEqual(triple(intraRow), [55.4, 12, 6.64]);
  // and that figure is exactly the freight tax sitting inside the GST total
  const r2 = n => Number(Math.round(Number(n + 'e2')) + 'e-2');
  assert.strictEqual(
    r2(num(intraRow.gst_amount) - 1800), num(intraRow.transport_gst_amount),
    'the stored freight tax is the amount the GST total grew by');

  const inter = await save({
    supply_type: 'interstate', state: 'Karnataka',
    transport_charge: 55.4, transport_gst_rate: 12,
    taxable_amount: 10055.4, gst_amount: 1806.65, igst: 1806.65, cgst: 0, sgst: 0,
    total_amount: 11862
  });
  assert.strictEqual(inter.status, 200, msg(inter));
  assert.deepStrictEqual(triple(await stored(inter.body.id)), [55.4, 12, 6.65],
    'no halving, no rounding step to lose a paisa in');

  // The whole-rupee cases are unchanged by this.
  const plain = await save({
    supply_type: 'intrastate', transport_charge: 1000, transport_gst_rate: 18,
    taxable_amount: 11000, gst_amount: 1980, cgst: 990, sgst: 990, total_amount: 12980
  });
  assert.deepStrictEqual(triple(await stored(plain.body.id)), [1000, 18, 180]);
});

test('TA10 the tax is never writable on its own', async () => {
  // A payload naming the amount but not the charge must not store a figure
  // nothing derived.
  const r = await save({ transport_gst_amount: 999, transport_gst_rate: 18 });
  assert.strictEqual(r.status, 200, msg(r));
  assert.deepStrictEqual(triple(await stored(r.body.id)), [null, null, null],
    'both are dropped when the charge is absent');
});
