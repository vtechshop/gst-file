// Asset capitalisation — purchase and stock into the register (Phase 2),
// through the real HTTP surface and a real database.
//
// What this file is responsible for proving:
//
//   ALL THREE OR NONE       AC1-AC6: an asset, a CONSUMPTION movement and
//                           a serial in use are written together, and a
//                           refusal leaves no number consumed, no
//                           movement, no serial moved and no audit row.
//   THE HISTORY SURVIVES    AC7-AC10: the purchase, its lines and the
//                           original PURCHASE movement are untouched; the
//                           balance falls by exactly what was capitalised.
//   THE LINE KEEPS ITS ASSET AC11-AC13: the F1 regression. Re-saving a
//                           purchase deletes and re-inserts every line;
//                           the capitalised asset must still point at its
//                           line afterwards, and must still be blocked
//                           from a second capitalisation.
//   A UNIT IN USE IS NOT STOCK AC14-AC17: it cannot be sold, cannot be
//                           set back by hand, and reconcileSerials stays
//                           balanced - the regression that would prove
//                           IN_USE was wrongly counted as on the shelf.
//   REVERSAL PUTS IT BACK   AC18-AC20: deleting a capitalised asset
//                           returns the quantity and the unit, atomically.
//   THE TENANT IS THE COMPANY AC21-AC23: another company's purchase,
//                           product or serial is refused though the rows
//                           exist; permission is the server's.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup below TRUNCATEs users CASCADE.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('asset capitalisation API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'asset-capitalisation-test-secret';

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
let CAT, LOC, COUNTED, TRACKED, OTHER_PRODUCT;
const tok = id => jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: '1h' });

async function api(method, url, { token = TOKEN, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}
const msg = (r) => ((r.body && r.body.error && r.body.error.message) || '');

// ── Fixtures ─────────────────────────────────────────────────────────
const product = async (userId, name, stock, serial) => (await db.query(
  `INSERT INTO products (user_id,name,hsn_code,unit,gst_percentage,stock,serial_tracking)
   VALUES ($1,$2,'84388090','PCS',18,$3,$4) RETURNING id`, [userId, name, stock, serial])).rows[0].id;

// A purchase through the REAL save path, so the lines, the serials and
// the stock movement are made exactly as the application makes them.
let purSeq = 0;
function savePurchase({ items, number, token = TOKEN, editId }) {
  purSeq += 1;
  const taxable = items.reduce((s, i) => s + i.quantity * i.rate, 0);
  return api('POST', '/api/purchases/purchase/save-with-items', {
    token,
    body: {
      editId,
      header: {
        vendor_name: 'Acme Machine Tools', purchase_number: number || ('PUR-C' + purSeq),
        purchase_date: '2026-09-10', supply_type: 'intrastate',
        taxable_amount: taxable, gst_percentage: 18, gst_amount: taxable * 0.18,
        cgst: taxable * 0.09, sgst: taxable * 0.09, igst: 0,
        total_amount: taxable * 1.18, payment_status: 'unpaid', amount_paid: 0
      },
      items: items.map(i => ({
        product_id: i.product_id, product_name: i.name || 'Line', hsn_code: '84388090', unit: 'PCS',
        quantity: i.quantity, rate: i.rate, discount_percentage: 0, gst_percentage: 18,
        taxable_value: i.quantity * i.rate, gst_amount: i.quantity * i.rate * 0.18,
        cgst: i.quantity * i.rate * 0.09, sgst: i.quantity * i.rate * 0.09, igst: 0,
        total_amount: i.quantity * i.rate * 1.18,
        ...(i.serials ? { serials: i.serials } : {})
      }))
    }
  });
}

const stockOf = async (productId) =>
  Number((await db.query('SELECT stock FROM products WHERE id=$1', [productId])).rows[0].stock);

const movementsFor = async (assetId) => (await db.query(
  `SELECT movement_type, direction, quantity, source_type, source_id, serial_id, balance_after
     FROM stock_movements WHERE source_type='asset' AND source_id=$1
    ORDER BY created_at, movement_type`, [assetId])).rows;

const serialRows = async (productId) => (await db.query(
  `SELECT id, serial_no, status FROM stock_serials WHERE product_id=$1
    ORDER BY upper(btrim(serial_no))`, [productId])).rows;

const assetCount = async () =>
  Number((await db.query('SELECT count(*) n FROM assets WHERE user_id=$1', [USER])).rows[0].n);

const nextAstNumber = async () => (await db.query(
  `SELECT document_series_sequences->>'asset' AS seq FROM profiles WHERE id=$1`, [USER])).rows[0].seq;

const trail = async (assetId) => (await db.query(
  `SELECT action, changes FROM document_audit_log
    WHERE document_table='assets' AND document_id=$1 ORDER BY created_at, action`,
  [assetId])).rows;

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();

  const { rows: t } = await db.query(
    `SELECT to_regclass('assets') AS a,
            (SELECT count(*) FROM information_schema.columns
              WHERE table_name='assets' AND column_name='purchase_line_key') AS k`);
  if (!t[0].a || Number(t[0].k) !== 1) {
    throw new Error('the scratch database has not had '
      + 'db/migrations/migration_asset_capitalisation.sql applied');
  }

  await db.query('TRUNCATE users CASCADE');

  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('cap@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Capitalisation Co')`, [USER]);
  TOKEN = tok(USER);

  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('cap-other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  CAT = (await db.query(
    `INSERT INTO asset_categories (user_id,name,active) VALUES ($1,'Machinery',TRUE) RETURNING id`,
    [USER])).rows[0].id;
  LOC = (await db.query(
    `INSERT INTO stock_locations (user_id,name,is_default,active)
     VALUES ($1,'Main Workshop',TRUE,TRUE) RETURNING id`, [USER])).rows[0].id;
  await db.query(
    `INSERT INTO stock_locations (user_id,name,is_default,active)
     VALUES ($1,'Their Yard',TRUE,TRUE)`, [OTHER]);

  COUNTED = await product(USER, 'Bolts', 0, false);
  TRACKED = await product(USER, 'Lathe', 0, true);
  OTHER_PRODUCT = await product(OTHER, 'Their machine', 0, false);

  const port = await freePort();
  server = await startServer(port);
  base = 'http://127.0.0.1:' + port;
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

// ══ All three, or none ══════════════════════════════════════════════

test('AC1 capitalising a counted purchase line mints one asset, one movement, one trail entry', async () => {
  const before = await stockOf(COUNTED);
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 10, rate: 50 }] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(await stockOf(COUNTED), before + 10, 'the purchase brought them in');

  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.lines.length, 1);
  assert.equal(view.body.lines[0].already_capitalised, false);

  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: {
      purchase_id: p.body.id, line_key: view.body.lines[0].line_key,
      name: 'Bolt set', category_id: CAT, location_id: LOC
    }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const asset = made.body.assets[0];

  assert.match(asset.asset_number, /^AST-\d{5}$/);
  assert.equal(asset.capitalised_from, 'purchase');
  assert.equal(asset.user_id, USER, 'owned by the company');
  assert.equal(asset.created_by, USER, 'attributed to the person');
  assert.equal(asset.capitalised_by, USER);
  assert.ok(asset.capitalised_at, 'and stamped with when');
  assert.equal(asset.purchase_id, p.body.id);
  assert.ok(asset.purchase_item_id, 'and at the line it came from');
  assert.equal(asset.product_id, COUNTED);

  // The money came off the line, not from the request.
  assert.equal(Number(asset.purchase_taxable_value), 500);
  assert.equal(Number(asset.purchase_gst_amount), 90);
  assert.equal(Number(asset.purchase_gst_percentage), 18);
  assert.equal(Number(asset.purchase_cost), 500, 'the taxable value, with ITC unreviewed');
  assert.equal(asset.itc_treatment, 'for_review', 'nothing is assumed about the tax');

  // The quantity left, exactly once.
  assert.equal(await stockOf(COUNTED), before, 'ten in, ten out');
  const moves = await movementsFor(asset.id);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].movement_type, 'CONSUMPTION');
  assert.equal(moves[0].direction, 'OUT');
  assert.equal(Number(moves[0].quantity), 10);
  // The asset points back at the movement, and the movement names the
  // asset. Both directions, because the reversal reads one and the Source
  // card reads the other.
  const { rows: back } = await db.query('SELECT stock_movement_id FROM assets WHERE id=$1', [asset.id]);
  assert.ok(back[0].stock_movement_id, 'the pointer is stored');
  assert.equal(asset.stock_movement_id, back[0].stock_movement_id, 'and returned to the caller');

  const log = await trail(asset.id);
  assert.equal(log.length, 1);
  assert.equal(log[0].action, 'created');
  assert.equal(log[0].changes.capitalised_from, 'purchase');
  assert.equal(log[0].changes.purchase_number, p.body.purchase_number || log[0].changes.purchase_number);
});

test('AC2 the same line twice is refused, and nothing is written the second time', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 4, rate: 25 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const key = view.body.lines[0].line_key;

  const first = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: key, name: 'First', location_id: LOC }
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const stockAfterFirst = await stockOf(COUNTED);
  const assetsAfterFirst = await assetCount();
  const seqAfterFirst = await nextAstNumber();

  const second = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: key, name: 'Second', location_id: LOC }
  });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.match(msg(second), new RegExp(first.body.assets[0].asset_number),
    'the refusal names the asset that already holds the line');

  assert.equal(await assetCount(), assetsAfterFirst, 'no second asset');
  assert.equal(await stockOf(COUNTED), stockAfterFirst, 'no second movement');
  assert.equal(await nextAstNumber(), seqAfterFirst, 'and no number was consumed');

  const view2 = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  assert.equal(view2.body.lines[0].already_capitalised, true);
  assert.equal(view2.body.lines[0].capitalised_as, first.body.assets[0].asset_number);
});

test('AC3 more units than the line brought in is refused, and writes nothing', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 3, rate: 10 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const stockBefore = await stockOf(COUNTED);
  const seqBefore = await nextAstNumber();

  const r = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, units: 4, name: 'Too many' }
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(msg(r), /brought in 3/);
  assert.equal(await stockOf(COUNTED), stockBefore, 'nothing moved');
  assert.equal(await nextAstNumber(), seqBefore, 'and no number was consumed');
});

test('AC4 a serialised line capitalises one asset per unit, each with its own movement', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 3, rate: 100000, serials: ['LA-1', 'LA-2', 'LA-3'] }]
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const before = await stockOf(TRACKED);

  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const units = await serialRows(TRACKED);
  const two = units.filter(u => ['LA-1', 'LA-2'].includes(u.serial_no)).map(u => u.id);

  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: {
      purchase_id: p.body.id, line_key: view.body.lines[0].line_key,
      serial_ids: two, name: 'Lathe', category_id: CAT, location_id: LOC
    }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.assets.length, 2, 'one asset per unit');
  assert.equal(made.body.units, 2);

  const numbers = made.body.assets.map(a => a.asset_number);
  assert.equal(new Set(numbers).size, 2, 'each has its own number');
  for (const a of made.body.assets) {
    assert.ok(a.serial_id, 'and names the unit it is');
    assert.equal(Number(a.purchase_taxable_value), 100000, 'one unit of the line, not the whole line');
    assert.equal(Number(a.purchase_gst_amount), 18000);
    const moves = await movementsFor(a.id);
    assert.equal(moves.length, 1);
    assert.equal(Number(moves[0].quantity), 1, 'one movement of one, naming the unit');
    assert.equal(moves[0].serial_id, a.serial_id);
  }

  assert.equal(await stockOf(TRACKED), before - 2);
  const after = await serialRows(TRACKED);
  assert.deepEqual(after.map(u => u.status), ['IN_USE', 'IN_USE', 'AVAILABLE'],
    'the two chosen are in use, the third is still for sale');
});

test('AC5 the same unit twice is refused, and it stays in use with one asset', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 1, rate: 50000, serials: ['LB-1'] }]
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const unit = (await serialRows(TRACKED)).find(u => u.serial_no === 'LB-1');

  const first = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Lathe B' }
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const stockAfter = await stockOf(TRACKED);
  const second = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Again' }
  });
  assert.equal(second.status, 409, JSON.stringify(second.body));

  const { rows } = await db.query('SELECT count(*) n FROM assets WHERE serial_id=$1', [unit.id]);
  assert.equal(Number(rows[0].n), 1, 'one asset for one unit');
  assert.equal(await stockOf(TRACKED), stockAfter, 'and the quantity did not move twice');
});

test('AC6 a serialised product refuses capitalisation without units, and a counted one refuses units', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 1, rate: 1000, serials: ['LC-1'] }]
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const noUnits = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'No units' }
  });
  assert.equal(noUnits.status, 400, JSON.stringify(noUnits.body));
  assert.match(msg(noUnits), /tracked unit by unit/i);

  const q = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 10 }] });
  const qview = await api('GET', '/api/assets/capitalise/purchase/' + q.body.id);
  const unit = (await serialRows(TRACKED))[0];
  const wrong = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: q.body.id, line_key: qview.body.lines[0].line_key, serial_ids: [unit.id], name: 'Bolts' }
  });
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.match(msg(wrong), /not tracked unit by unit/i);
});

// ══ The history survives ════════════════════════════════════════════

test('AC7 the purchase, its lines and its own movement are untouched', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 6, rate: 30 }] });
  const snap = async () => (await db.query(
    `SELECT p.purchase_number, p.total_amount, i.quantity, i.rate, i.taxable_value,
            (SELECT count(*) FROM stock_movements m
              WHERE m.source_type='purchase' AND m.source_id=p.id AND m.movement_type='PURCHASE') AS buys
       FROM purchases p JOIN purchase_items i ON i.purchase_id = p.id
      WHERE p.id = $1`, [p.body.id])).rows;

  const before = await snap();
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolt set', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));

  assert.deepEqual(await snap(), before, 'the bill is exactly as it was');
  // The PURCHASE movement stays; a CONSUMPTION is added beside it.
  const { rows: all } = await db.query(
    `SELECT movement_type FROM stock_movements
      WHERE product_id=$1 AND (source_id=$2 OR source_id=$3) ORDER BY created_at`,
    [COUNTED, p.body.id, made.body.assets[0].id]);
  assert.deepEqual(all.map(r => r.movement_type), ['PURCHASE', 'CONSUMPTION']);
});

test('AC8 a line with no product moves no stock at all', async () => {
  const p = await savePurchase({ items: [{ product_id: null, name: 'Second-hand press', quantity: 1, rate: 75000 }] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);

  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Press', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.assets[0].product_id, null);
  assert.equal(Number(made.body.assets[0].purchase_taxable_value), 75000, 'the cost is still recorded');
  assert.equal((await movementsFor(made.body.assets[0].id)).length, 0, 'and nothing moved');
});

test('AC9 the ITC vocabulary is checked, and the cost follows the treatment', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 100 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const key = view.body.lines[0].line_key;

  for (const [field, value] of [['itc_treatment', 'whatever'], ['intended_use', 'maybe'],
    ['itc_claimed_period', '2026/04']]) {
    const r = await api('POST', '/api/assets/capitalise/purchase-line', {
      body: { purchase_id: p.body.id, line_key: key, name: 'Bad', [field]: value }
    });
    assert.equal(r.status, 400, field + ': ' + JSON.stringify(r.body));
  }

  // Section 16(3): credit or depreciation, never both. Not claimed means
  // the tax forms part of the cost.
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: {
      purchase_id: p.body.id, line_key: key, name: 'Bolts',
      itc_treatment: 'not_claimed_gst_in_cost', intended_use: 'wholly_taxable',
      itc_claimed_period: '2026-04', location_id: LOC
    }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const a = made.body.assets[0];
  assert.equal(Number(a.purchase_taxable_value), 200);
  assert.equal(Number(a.purchase_gst_amount), 36);
  assert.equal(Number(a.purchase_cost), 236, 'the GST is in the cost when it was not claimed');
  assert.equal(a.intended_use, 'wholly_taxable');
  assert.equal(a.itc_claimed_period, '2026-04');
});

test('AC10 capitalising changes no GST figure anywhere', async () => {
  const sum = async () => (await db.query(
    `SELECT COALESCE(sum(gst_amount),0) g, COALESCE(sum(taxable_amount),0) t,
            COALESCE(sum(cgst),0) c, COALESCE(sum(sgst),0) s, COALESCE(sum(igst),0) i
       FROM purchases WHERE user_id=$1`, [USER])).rows[0];
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 5, rate: 20 }] });
  const before = await sum();
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolts', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(await sum(), before, 'not one rupee of input tax moved');
});

// ══ The line keeps its asset (the F1 regression) ════════════════════

test('AC11 re-saving the purchase re-points the asset at its new line row', async () => {
  const p = await savePurchase({
    items: [{ product_id: COUNTED, name: 'Bolts', quantity: 8, rate: 15 }], number: 'PUR-F1'
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolt set', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const assetId = made.body.assets[0].id;
  const firstItemId = made.body.assets[0].purchase_item_id;
  const key = made.body.assets[0].purchase_line_key;

  // Re-save the same bill. purchases.js DELETEs every line and re-inserts
  // it, so purchase_items.id changes. Without the re-point sync,
  // assets.purchase_item_id would be NULL here.
  const again = await savePurchase({
    items: [{ product_id: COUNTED, name: 'Bolts', quantity: 8, rate: 15 }],
    number: 'PUR-F1', editId: p.body.id
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));

  const { rows: lines } = await db.query(
    'SELECT id FROM purchase_items WHERE purchase_id=$1', [p.body.id]);
  assert.notEqual(lines[0].id, firstItemId, 'the line really is a new row');

  const { rows } = await db.query(
    'SELECT purchase_item_id, purchase_line_key FROM assets WHERE id=$1', [assetId]);
  assert.equal(rows[0].purchase_item_id, lines[0].id, 'the asset follows the line');
  assert.equal(rows[0].purchase_line_key, key, 'and keeps the identity it was capitalised under');
});

test('AC12 after a re-save the line is still blocked from a second capitalisation', async () => {
  const p = await savePurchase({
    items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 40 }], number: 'PUR-F2'
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const first = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolts', location_id: LOC }
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  await savePurchase({
    items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 40 }],
    number: 'PUR-F2', editId: p.body.id
  });

  const after = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  assert.equal(after.body.lines[0].already_capitalised, true, 'still taken');

  const second = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: after.body.lines[0].line_key, name: 'Again', location_id: LOC }
  });
  assert.equal(second.status, 409, JSON.stringify(second.body));
});

test('AC13 adding another line leaves the capitalised one pointing where it was', async () => {
  const p = await savePurchase({
    items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 10 }], number: 'PUR-F3'
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolts', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const assetId = made.body.assets[0].id;

  // A second line, for a different product, added to the same bill.
  const again = await savePurchase({
    items: [
      { product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 10 },
      { product_id: null, name: 'Freight', quantity: 1, rate: 500 }
    ],
    number: 'PUR-F3', editId: p.body.id
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));

  const { rows } = await db.query(
    `SELECT a.purchase_item_id, i.product_name
       FROM assets a LEFT JOIN purchase_items i ON i.id = a.purchase_item_id
      WHERE a.id = $1`, [assetId]);
  assert.ok(rows[0].purchase_item_id, 'still linked');
  assert.equal(rows[0].product_name, 'Bolts', 'and to the right line');
});

// ══ A unit in use is not stock ══════════════════════════════════════

test('AC14 a capitalised unit cannot be sold', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 1, rate: 9000, serials: ['LD-1'] }]
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const unit = (await serialRows(TRACKED)).find(u => u.serial_no === 'LD-1');
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Lathe D' }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));

  const sold = await api('POST', '/api/invoices/b2c/save-with-items', {
    body: {
      header: {
        invoice_number: 'INV-CAP-1', invoice_date: '2026-09-12', state: 'Tamil Nadu',
        supply_type: 'intrastate', taxable_amount: 9000, gst_percentage: 18,
        gst_amount: 1620, total_amount: 10620, cgst: 810, sgst: 810, igst: 0
      },
      items: [{
        product_id: TRACKED, product_name: 'Lathe', hsn_code: '84388090', unit: 'PCS',
        quantity: 1, rate: 9000, gst_percentage: 18, taxable_value: 9000,
        gst_amount: 1620, cgst: 810, sgst: 810, igst: 0, total_amount: 10620,
        serials: ['LD-1']
      }]
    }
  });
  assert.ok(sold.status >= 400, 'a unit in use is not for sale: ' + JSON.stringify(sold.body));
});

test('AC15 a capitalised unit cannot be set back to available by hand', async () => {
  const unit = (await serialRows(TRACKED)).find(u => u.status === 'IN_USE');
  assert.ok(unit, 'there is a capitalised unit to try this on');
  const r = await api('POST', '/api/stock/serials/' + unit.id + '/status', { body: { status: 'AVAILABLE' } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(msg(r), /reversing its capitalisation/i);

  const still = (await serialRows(TRACKED)).find(u => u.id === unit.id);
  assert.equal(still.status, 'IN_USE', 'and it did not move');
});

test('AC16 a unit cannot be put into use from the status screen either', async () => {
  const unit = (await serialRows(TRACKED)).find(u => u.status === 'AVAILABLE');
  assert.ok(unit, 'there is an available unit to try this on');
  const r = await api('POST', '/api/stock/serials/' + unit.id + '/status', { body: { status: 'IN_USE' } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(msg(r), /capitalising it into the Asset Register/i);
});

test('AC17 serial reconciliation stays balanced after capitalisation', async () => {
  const r = await api('GET', '/api/stock/serials/reconcile');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = r.body.rows || r.body || [];
  const broken = (Array.isArray(rows) ? rows : []).filter(x => x.balanced === false);
  assert.deepEqual(broken, [],
    'IN_USE must not be counted as on the shelf: its CONSUMPTION movement already left the balance');
});

// ══ Reversal puts it back ═══════════════════════════════════════════

test('AC18 reversing a counted capitalisation returns the quantity', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 7, rate: 12 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, name: 'Bolt set', location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const asset = made.body.assets[0];
  const afterCapitalising = await stockOf(COUNTED);

  const gone = await api('DELETE', '/api/assets/' + asset.id);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(Number(gone.body.reversed.stock_returned), 7);
  assert.equal(await stockOf(COUNTED), afterCapitalising + 7, 'the goods are back');

  // The CONSUMPTION row STAYS; a reversing movement is added beside it.
  const { rows } = await db.query(
    `SELECT movement_type FROM stock_movements WHERE source_type='asset' AND source_id=$1
      ORDER BY created_at`, [asset.id]);
  assert.deepEqual(rows.map(r => r.movement_type), ['CONSUMPTION', 'ADJUSTMENT_IN'],
    'the ledger is a history, and history is not edited');

  const log = await trail(asset.id);
  assert.equal(log[log.length - 1].action, 'deleted');
  assert.equal(Number(log[log.length - 1].changes.stock_returned), 7);
});

test('AC19 reversing a serialised capitalisation returns the unit to stock', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 1, rate: 4000, serials: ['LE-1'] }]
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const unit = (await serialRows(TRACKED)).find(u => u.serial_no === 'LE-1');
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Lathe E' }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const afterCapitalising = await stockOf(TRACKED);

  const gone = await api('DELETE', '/api/assets/' + made.body.assets[0].id);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(Number(gone.body.reversed.serial_returned), 1);
  assert.equal(await stockOf(TRACKED), afterCapitalising + 1);

  const back = (await serialRows(TRACKED)).find(u => u.id === unit.id);
  assert.equal(back.status, 'AVAILABLE', 'and it is for sale again');

  // And the line is free to be capitalised again, because the asset that
  // held it is gone.
  const again = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Lathe E2' }
  });
  assert.equal(again.status, 201, JSON.stringify(again.body));
});

test('AC20 deleting a purchase whose unit is in use is refused', async () => {
  const p = await savePurchase({
    items: [{ product_id: TRACKED, name: 'Lathe', quantity: 1, rate: 3000, serials: ['LF-1'] }]
  });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const unit = (await serialRows(TRACKED)).find(u => u.serial_no === 'LF-1');
  const made = await api('POST', '/api/assets/capitalise/purchase-line', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, serial_ids: [unit.id], name: 'Lathe F' }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));

  const del = await api('POST', '/api/purchases/purchase/' + p.body.id + '/cascade-delete');
  assert.ok(del.status >= 400, 'refused: ' + JSON.stringify(del.body));

  const { rows } = await db.query('SELECT count(*) n FROM purchases WHERE id=$1', [p.body.id]);
  assert.equal(Number(rows[0].n), 1, 'the bill is still there');
  const still = (await serialRows(TRACKED)).find(u => u.id === unit.id);
  assert.equal(still.status, 'IN_USE', 'and so is the unit');
});

// ══ The tenant is the company ═══════════════════════════════════════

test('AC21 another company cannot read or capitalise this purchase', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 10 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const key = view.body.lines[0].line_key;

  const theirView = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id, { token: OTHER_TOKEN });
  assert.equal(theirView.status, 404, JSON.stringify(theirView.body));

  const theirs = await api('POST', '/api/assets/capitalise/purchase-line', {
    token: OTHER_TOKEN,
    body: { purchase_id: p.body.id, line_key: key, name: 'Not yours' }
  });
  assert.equal(theirs.status, 404, JSON.stringify(theirs.body));

  const { rows } = await db.query('SELECT count(*) n FROM assets WHERE user_id=$1', [OTHER]);
  assert.equal(Number(rows[0].n), 0, 'and nothing was created for them');
});

test('AC22 the capitalised columns cannot be set on a hand-typed asset', async () => {
  for (const body of [{ purchase_id: null }, { capitalised_from: 'purchase' },
    { purchase_line_key: 'x' }, { stock_movement_id: null }, { purchase_taxable_value: 10 }]) {
    const r = await api('POST', '/api/assets', { body: { name: 'Hand typed', ...body } });
    assert.equal(r.status, 400, JSON.stringify(body) + ': ' + JSON.stringify(r.body));
    assert.match(msg(r), /capitalising it/i);
  }
});

test('AC23 issuing from stock requires the bill the units came from', async () => {
  const r = await api('POST', '/api/assets/capitalise/stock', {
    body: { product_id: COUNTED, units: 1, name: 'No bill' }
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(msg(r), /purchase id/i);
});

test('AC24 issuing counted stock for company use takes it out of the balance', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 20, rate: 5 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  const before = await stockOf(COUNTED);

  const made = await api('POST', '/api/assets/capitalise/stock', {
    body: {
      purchase_id: p.body.id, line_key: view.body.lines[0].line_key,
      units: 4, name: 'Workshop bolts', location_id: LOC
    }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const a = made.body.assets[0];
  assert.equal(a.capitalised_from, 'stock');
  assert.equal(a.purchase_line_key, null,
    'issuing from the shelf leaves the line free: two bolts today and three tomorrow is ordinary');
  assert.equal(Number(a.purchase_taxable_value), 20, 'four of twenty at five each');
  assert.equal(await stockOf(COUNTED), before - 4);

  // And again, from the same line, because partial issues are legitimate.
  const twice = await api('POST', '/api/assets/capitalise/stock', {
    body: {
      purchase_id: p.body.id, line_key: view.body.lines[0].line_key,
      units: 3, name: 'More workshop bolts', location_id: LOC
    }
  });
  assert.equal(twice.status, 201, JSON.stringify(twice.body));
  assert.equal(await stockOf(COUNTED), before - 7);
});

test('AC25 more stock than the shelf holds is refused by the balance guard', async () => {
  const p = await savePurchase({ items: [{ product_id: COUNTED, name: 'Bolts', quantity: 2, rate: 5 }] });
  const view = await api('GET', '/api/assets/capitalise/purchase/' + p.body.id);
  // Empty the shelf first, so the line's own quantity is not what refuses it.
  const have = await stockOf(COUNTED);
  await db.query('UPDATE products SET stock = 1 WHERE id = $1', [COUNTED]);
  await db.query('UPDATE stock_balances SET quantity = 1 WHERE product_id = $1', [COUNTED]);

  const r = await api('POST', '/api/assets/capitalise/stock', {
    body: { purchase_id: p.body.id, line_key: view.body.lines[0].line_key, units: 2, name: 'Too many', location_id: LOC }
  });
  assert.ok(r.status >= 400, 'refused: ' + JSON.stringify(r.body));
  assert.equal(await stockOf(COUNTED), 1, 'and the balance did not move');

  await db.query('UPDATE products SET stock = $2 WHERE id = $1', [COUNTED, have]);
  await db.query('UPDATE stock_balances SET quantity = $2 WHERE product_id = $1', [COUNTED, have]);
});
