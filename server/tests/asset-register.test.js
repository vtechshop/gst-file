// Asset Register — the API, through the real HTTP surface and a real
// database. Phase 1: the register itself, nothing later.
//
// What this file is responsible for proving:
//
//   THE NUMBER IS THE BOOK'S   AS2-AS5: AST numbers are issued in order, in
//                              the save transaction, and a number sent by a
//                              caller is refused rather than honoured.
//   THE TENANT IS THE COMPANY  AS18-AS20: another company's asset cannot be
//                              read, edited or deleted, and an id belonging
//                              to another company cannot be referenced -
//                              which a foreign key alone would allow,
//                              because the row does exist.
//   PERMISSION IS THE SERVER'S AS21-AS24: view alone cannot write, no grant
//                              cannot read, and an employee limited to
//                              their own records sees only those.
//   THE TRAIL IS HONEST        AS25-AS26: one entry per change, in the same
//                              transaction, unwritable from the browser,
//                              and it outlives the asset it describes.
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup below TRUNCATEs users CASCADE.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('asset register API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'asset-register-test-secret';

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
let CAT, CAT_INACTIVE, OTHER_CAT, VENDOR, OTHER_VENDOR, LOC, LOC_INACTIVE, OTHER_LOC;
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

let nameSeq = 0;
async function newAsset(extra, opts) {
  nameSeq += 1;
  return api('POST', '/api/assets', {
    ...(opts || {}),
    body: { name: 'Asset ' + nameSeq, ...(extra || {}) }
  });
}

async function trail(assetId) {
  const { rows } = await db.query(
    `SELECT action, document_number, changes FROM document_audit_log
      WHERE document_table = 'assets' AND document_id = $1
      ORDER BY created_at, action`, [assetId]);
  return rows;
}

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();

  // A confusing pile of 500s is a worse answer than saying the schema is
  // not the one this suite was written against.
  const { rows: t } = await db.query(
    `SELECT to_regclass('assets') AS a, to_regclass('asset_categories') AS c`);
  if (!t[0].a || !t[0].c) {
    throw new Error('the scratch database has not had '
      + 'db/migrations/migration_asset_register.sql applied');
  }

  await db.query('TRUNCATE users CASCADE');

  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('assets@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Asset Scratch Co')`, [USER]);
  TOKEN = tok(USER);

  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('assets-other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  const cat = async (user, name, active) => (await db.query(
    `INSERT INTO asset_categories (user_id,name,it_block_name,depreciation_rate,active)
     VALUES ($1,$2,'Plant & Machinery',15,$3) RETURNING id`, [user, name, active])).rows[0].id;
  CAT = await cat(USER, 'Machinery', true);
  CAT_INACTIVE = await cat(USER, 'Retired category', false);
  OTHER_CAT = await cat(OTHER, 'Their machinery', true);

  const vend = async (user, name) => (await db.query(
    `INSERT INTO vendors (user_id,name,phone,state) VALUES ($1,$2,'9000000001','Tamil Nadu') RETURNING id`,
    [user, name])).rows[0].id;
  VENDOR = await vend(USER, 'Acme Machine Tools');
  OTHER_VENDOR = await vend(OTHER, 'Their Supplier');

  const loc = async (user, name, active) => (await db.query(
    `INSERT INTO stock_locations (user_id,name,code,is_default,active)
     VALUES ($1,$2,NULL,FALSE,$3) RETURNING id`, [user, name, active])).rows[0].id;
  LOC = await loc(USER, 'Main Workshop', true);
  LOC_INACTIVE = await loc(USER, 'Old Shed', false);
  OTHER_LOC = await loc(OTHER, 'Their Yard', true);

  const port = await freePort();
  server = await startServer(port);
  base = 'http://127.0.0.1:' + port;
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

// ══ Creating ════════════════════════════════════════════════════════
test('AS1 an asset needs a name and nothing else', async () => {
  const blank = await api('POST', '/api/assets', { body: {} });
  assert.equal(blank.status, 400, JSON.stringify(blank.body));
  assert.match(msg(blank), /name is required/i);

  const made = await newAsset();
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.user_id, USER, 'owned by the company');
  assert.equal(made.body.created_by, USER, 'and attributed to the person');
  assert.equal(made.body.status, 'active', 'active unless told otherwise');
  assert.equal(Number(made.body.purchase_cost), 0, 'cost defaults to zero, not null');
  assert.equal(made.body.document_series, 'asset');
});

test('AS2 numbers come from the asset book, in order', async () => {
  const a = await newAsset();
  const b = await newAsset();
  assert.match(a.body.asset_number, /^AST-\d{5}$/, a.body.asset_number);
  assert.match(b.body.asset_number, /^AST-\d{5}$/, b.body.asset_number);
  const n = s => parseInt(s.slice(4), 10);
  assert.equal(n(b.body.asset_number), n(a.body.asset_number) + 1, 'consecutive');

  // Drawn from the asset's own counter, which no invoice book shares.
  const { rows } = await db.query(
    `SELECT document_series_sequences->>'asset' AS seq FROM profiles WHERE id = $1`, [USER]);
  assert.ok(Number(rows[0].seq) > n(b.body.asset_number), 'the counter moved past it');
});

test('AS3 a number, series or owner sent by a caller is refused, not honoured', async () => {
  for (const body of [{ asset_number: 'AST-99999' }, { document_series: 'proforma_invoice' },
    { user_id: OTHER }, { created_by: OTHER }, { id: '11111111-1111-4111-8111-111111111111' }]) {
    const r = await api('POST', '/api/assets', { body: { name: 'Tampered', ...body } });
    assert.equal(r.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(r.body));
    assert.match(msg(r), /cannot be set from a request/i);
  }
});

test('AS4 a failed insert leaves no hole in the book', async () => {
  const before = await newAsset();
  const n = s => parseInt(s.slice(4), 10);

  // A tag that is already taken, so the insert is refused AFTER the
  // number would have been drawn.
  const tagged = await newAsset({ asset_tag: 'HOLE-TEST' });
  assert.equal(tagged.status, 201);
  const clash = await newAsset({ asset_tag: 'hole-test' });
  assert.equal(clash.status, 409, JSON.stringify(clash.body));

  const after = await newAsset();
  assert.equal(n(after.body.asset_number), n(tagged.body.asset_number) + 1,
    'the refused save consumed no number');
  assert.ok(n(before.body.asset_number) < n(tagged.body.asset_number));
});

test('AS5 creating an asset writes no other book', async () => {
  const made = await newAsset();
  for (const table of ['b2b_invoices', 'b2c_invoices', 'proforma_invoices', 'purchase_orders',
    'payments', 'expenses', 'stock_movements', 'warranties']) {
    const { rows } = await db.query(
      'SELECT COUNT(*)::int n FROM ' + table + ' WHERE user_id = $1', [USER]);
    assert.equal(rows[0].n, 0, 'creating an asset must not write ' + table);
  }
  assert.match(made.body.asset_number, /^AST-/);
});

// ══ Validation ══════════════════════════════════════════════════════
test('AS6 a duplicate tag is refused and names the asset already wearing it', async () => {
  const first = await newAsset({ asset_tag: 'TAG-001' });
  assert.equal(first.status, 201);
  for (const tag of ['TAG-001', 'tag-001', '  TAG-001  ']) {
    const dup = await newAsset({ asset_tag: tag });
    assert.equal(dup.status, 409, tag);
    assert.ok(msg(dup).includes(first.body.asset_number), 'names the clash: ' + msg(dup));
  }
  // A serial is deliberately NOT unique: two vendors reuse serial patterns.
  const s1 = await newAsset({ serial_number: 'SN-SAME' });
  const s2 = await newAsset({ serial_number: 'SN-SAME' });
  assert.equal(s1.status, 201);
  assert.equal(s2.status, 201, 'a repeated serial is legitimate');
});

test('AS7 a cost may be zero but never negative or absurd', async () => {
  assert.equal((await newAsset({ purchase_cost: 0 })).status, 201);
  assert.equal((await newAsset({ purchase_cost: '' })).status, 201, 'blank reads as zero');
  const neg = await newAsset({ purchase_cost: -1 });
  assert.equal(neg.status, 400);
  assert.match(msg(neg), /cannot be negative/i);
  assert.equal((await newAsset({ purchase_cost: 1e15 })).status, 400, 'too large');
  assert.equal((await newAsset({ purchase_cost: 'abc' })).status, 400, 'not a number');
  // Rounded to paise rather than stored at full float precision.
  const r = await newAsset({ purchase_cost: 1234.567 });
  assert.equal(Number(r.body.purchase_cost), 1234.57);
});

test('AS8 in-service cannot precede the purchase, and a purchase cannot be future-dated', async () => {
  const bad = await newAsset({ purchase_date: '2026-06-01', in_service_date: '2026-05-31' });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.match(msg(bad), /before the purchase date/i);

  const future = new Date(Date.now() + 86400000 * 3).toISOString().slice(0, 10);
  const f = await newAsset({ purchase_date: future });
  assert.equal(f.status, 400);
  assert.match(msg(f), /future/i);

  const ok = await newAsset({ purchase_date: '2026-06-01', in_service_date: '2026-06-01' });
  assert.equal(ok.status, 201, 'the same day is fine');
  // An in-service date ahead of today is ordinary: a machine on order with
  // a known commissioning date.
  assert.equal((await newAsset({ in_service_date: future })).status, 201);
});

test('AS9 a date that is not a day is refused rather than shifted', async () => {
  for (const d of ['2026-02-31', '2026-13-01', 'yesterday', '01-06-2026']) {
    const r = await newAsset({ purchase_date: d });
    assert.equal(r.status, 400, d + ' -> ' + JSON.stringify(r.body));
  }
  // And a real date comes back as the day it was sent, in every timezone.
  const r = await newAsset({ purchase_date: '2026-03-10' });
  assert.equal(String(r.body.purchase_date).slice(0, 10), '2026-03-10');
});

test('AS10 only the two Phase 1 statuses may be set, and the rest name their phase', async () => {
  assert.equal((await newAsset({ status: 'active' })).status, 201);
  assert.equal((await newAsset({ status: 'idle' })).status, 201);
  for (const [s, phase] of [['under_repair', /Phase 4/], ['transferred', /Phase 6/],
    ['disposed', /Phase 7/]]) {
    const r = await newAsset({ status: s });
    assert.equal(r.status, 400, s);
    assert.match(msg(r), phase, s + ' must name its phase: ' + msg(r));
  }
  const nonsense = await newAsset({ status: 'melted' });
  assert.equal(nonsense.status, 400);
  assert.match(msg(nonsense), /Active or Idle/i);
});

test('AS11 the columns a later phase owns are refused with that phase named', async () => {
  // Phase 2 arrived, so the four capitalisation columns no longer name a
  // phase - they name the way in. They are still refused here, and that
  // is the point: set from this endpoint they would claim a purchase the
  // stock never left. Only the capitalisation endpoints write them, where
  // the asset, the movement and the serial are settled together.
  const uuid = require('crypto').randomUUID();
  for (const [col, phase] of [['purchase_id', /capitalising it/], ['purchase_item_id', /capitalising it/],
    ['product_id', /capitalising it/], ['serial_id', /capitalising it/],
    ['assigned_employee_id', /Phase 6/]]) {
    const r = await api('POST', '/api/assets', { body: { name: 'Early', [col]: uuid } });
    assert.equal(r.status, 400, col);
    assert.match(msg(r), phase, col + ': ' + msg(r));
  }
});

test('AS12 a category and vendor are copied from the row, never from the request', async () => {
  const r = await newAsset({ category_id: CAT, vendor_id: VENDOR, category_name: 'Lies', vendor_name: 'Lies' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.category_name, 'Machinery', 'the real category name');
  assert.equal(r.body.vendor_name, 'Acme Machine Tools', 'the real vendor name');

  // With no vendor chosen a typed name is still allowed: an asset bought
  // from someone who is not in the master still has a supplier.
  const typed = await newAsset({ vendor_name: 'A man with a van' });
  assert.equal(typed.body.vendor_id, null);
  assert.equal(typed.body.vendor_name, 'A man with a van');
});

test('AS13 an inactive category or location cannot be newly chosen', async () => {
  const c = await newAsset({ category_id: CAT_INACTIVE });
  assert.equal(c.status, 400, JSON.stringify(c.body));
  assert.match(msg(c), /no longer in use/i);
  const l = await newAsset({ location_id: LOC_INACTIVE });
  assert.equal(l.status, 400);
  assert.match(msg(l), /inactive/i);
});

test('AS14 a malformed id is a clear refusal, not a 500', async () => {
  for (const col of ['category_id', 'vendor_id', 'location_id']) {
    const r = await api('POST', '/api/assets', { body: { name: 'Bad id', [col]: 'not-a-uuid' } });
    assert.equal(r.status, 400, col);
  }
  assert.equal((await api('GET', '/api/assets/not-a-uuid')).status, 400);
  assert.equal((await api('PATCH', '/api/assets/not-a-uuid', { body: { name: 'x' } })).status, 400);
  assert.equal((await api('DELETE', '/api/assets/not-a-uuid')).status, 400);
});

// ══ Reading, searching, editing ═════════════════════════════════════
test('AS15 search filters in SQL, and its wildcards are literal', async () => {
  const a = await newAsset({ name: 'Bandsaw 100%', asset_tag: 'BS-100', location_id: LOC, category_id: CAT });
  assert.equal(a.status, 201);
  await newAsset({ name: 'Pillar drill', serial_number: 'PD-9' });

  const byName = await api('GET', '/api/assets/search?q=Bandsaw');
  assert.equal(byName.status, 200);
  assert.ok(byName.body.rows.some(r => r.id === a.body.id), 'found by name');
  assert.ok(byName.body.rows.every(r => /bandsaw/i.test(r.name)), 'and only by name');

  assert.ok((await api('GET', '/api/assets/search?q=BS-100')).body.rows.length >= 1, 'by tag');
  assert.ok((await api('GET', '/api/assets/search?q=PD-9')).body.rows.length >= 1, 'by serial');
  assert.ok((await api('GET', '/api/assets/search?q=Acme')).body.rows.length >= 1, 'by vendor');

  // A typed % is a percent sign, not "match everything".
  const pct = await api('GET', '/api/assets/search?q=' + encodeURIComponent('100%'));
  assert.ok(pct.body.rows.length >= 1, 'the literal match is found');
  assert.ok(pct.body.rows.every(r => /100%/.test(r.name) || /100%/.test(r.asset_tag || '')),
    'an escaped wildcard matched ' + pct.body.rows.length + ' rows');

  // The joined location name saves the page a second read, and is joined
  // on the owner as well as the id.
  const found = byName.body.rows.find(r => r.id === a.body.id);
  assert.equal(found.location_name, 'Main Workshop');

  // Filters, and totals over the whole filtered set rather than a page.
  const byLoc = await api('GET', '/api/assets/search?location_id=' + LOC);
  assert.ok(byLoc.body.rows.every(r => r.location_id === LOC));
  assert.equal(byLoc.body.totals.count, byLoc.body.rows.length);
  const byCat = await api('GET', '/api/assets/search?category_id=' + CAT);
  assert.ok(byCat.body.rows.every(r => r.category_id === CAT));
  const none = await api('GET', '/api/assets/search?location_id=none');
  assert.ok(none.body.rows.every(r => r.location_id === null), 'unplaced assets are findable');
  const dated = await api('GET', '/api/assets/search?from=2026-01-01&to=2026-12-31');
  assert.ok(dated.body.rows.every(r => String(r.purchase_date).slice(0, 10) >= '2026-01-01'));
  // A later phase's status must stay filterable even though Phase 1
  // cannot set it, or its rows become unfindable.
  assert.equal((await api('GET', '/api/assets/search?status=disposed')).status, 200);
  assert.equal((await api('GET', '/api/assets/search?status=melted')).status, 400);
});

test('AS16 editing records what changed, and refuses what it must', async () => {
  const made = await newAsset({ name: 'Old name', purchase_cost: 100 });
  const id = made.body.id;

  const patched = await api('PATCH', '/api/assets/' + id,
    { body: { name: 'New name', purchase_cost: 250.5, status: 'idle' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.name, 'New name');
  assert.equal(Number(patched.body.purchase_cost), 250.5);
  assert.equal(patched.body.status, 'idle');
  assert.equal(patched.body.asset_number, made.body.asset_number, 'the number never changes');

  const rows = await trail(id);
  const updated = rows.filter(r => r.action === 'updated');
  assert.equal(updated.length, 1);
  assert.deepEqual(Object.keys(updated[0].changes).sort(), ['name', 'purchase_cost', 'status']);
  assert.equal(updated[0].changes.name.from, 'Old name');
  assert.equal(updated[0].changes.name.to, 'New name');

  // The identity and the later phases' columns stay closed on edit too.
  for (const body of [{ asset_number: 'AST-00001' }, { purchase_id: id }]) {
    const r = await api('PATCH', '/api/assets/' + id, { body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  // An edit that changes nothing is recorded as one, with an empty change
  // set, rather than claiming a change that did not happen.
  const noop = await api('PATCH', '/api/assets/' + id, { body: { name: 'New name' } });
  assert.equal(noop.status, 200);
  const after = (await trail(id)).filter(r => r.action === 'updated');
  assert.equal(after.length, 2);
  assert.deepEqual(after[1].changes, {});
});

test('AS17 an asset already holding a later phase status keeps it through an edit', async () => {
  const made = await newAsset();
  // Set directly, as Phase 7 will.
  await db.query(`UPDATE assets SET status = 'disposed' WHERE id = $1`, [made.body.id]);
  const patched = await api('PATCH', '/api/assets/' + made.body.id, { body: { name: 'Renamed' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.status, 'disposed',
    'an edit that says nothing about status must not quietly reset it to active');
});

// ══ Tenancy ═════════════════════════════════════════════════════════
test('AS18 another company asset cannot be read, edited or deleted', async () => {
  const mine = await newAsset({ name: 'Mine alone' });
  const id = mine.body.id;

  assert.equal((await api('GET', '/api/assets/' + id, { token: OTHER_TOKEN })).status, 404);
  assert.equal((await api('PATCH', '/api/assets/' + id,
    { token: OTHER_TOKEN, body: { name: 'Theirs now' } })).status, 404);
  assert.equal((await api('DELETE', '/api/assets/' + id, { token: OTHER_TOKEN })).status, 404);

  const theirSearch = await api('GET', '/api/assets/search', { token: OTHER_TOKEN });
  assert.equal(theirSearch.status, 200);
  assert.equal(theirSearch.body.rows.some(r => r.id === id), false, 'and it is not in their register');

  // The refusals changed nothing.
  const { rows } = await db.query('SELECT name, user_id FROM assets WHERE id = $1', [id]);
  assert.equal(rows[0].name, 'Mine alone');
  assert.equal(rows[0].user_id, USER);

  // The generic read router is scoped too.
  const generic = await fetch(base + '/api/assets?eq_id=' + id,
    { headers: { authorization: 'Bearer ' + OTHER_TOKEN } });
  assert.deepEqual(await generic.json(), []);
});

test('AS19 an id from another company cannot be referenced, though the row exists', async () => {
  // A foreign key only proves the row exists. These ids are all real -
  // they just belong to someone else.
  for (const [col, id] of [['category_id', OTHER_CAT], ['vendor_id', OTHER_VENDOR],
    ['location_id', OTHER_LOC]]) {
    const r = await api('POST', '/api/assets', { body: { name: 'Borrowed', [col]: id } });
    assert.equal(r.status, 400, col + ' -> ' + JSON.stringify(r.body));
    assert.match(msg(r), /not found/i, col);
  }
  // And the same on edit, not only on create.
  const mine = await newAsset();
  const r = await api('PATCH', '/api/assets/' + mine.body.id, { body: { category_id: OTHER_CAT } });
  assert.equal(r.status, 400);
});

test('AS20 the register cannot be written through the generic table router', async () => {
  const mine = await newAsset();
  for (const [method, url] of [['PATCH', '/api/assets?eq_id=' + mine.body.id],
    ['DELETE', '/api/assets?eq_id=' + mine.body.id]]) {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
      body: method === 'DELETE' ? undefined : JSON.stringify({ name: 'Through the back door' })
    });
    assert.equal(res.status, 405, method + ' ' + url + ' must be refused');
  }
  const { rows } = await db.query('SELECT name FROM assets WHERE id = $1', [mine.body.id]);
  assert.equal(rows[0].name, mine.body.name, 'and nothing changed');
});

// ══ Employee permissions ════════════════════════════════════════════
//
// A real employee login, its employee_accounts row, and a permissions map -
// the same path an Admin uses in the Employees page. The temporary password
// is cleared in the database rather than spent over HTTP, which is rate
// limited and would make the ORDER of these tests decide whether they pass.
async function makeEmployee(fullName, mobile, permissions, scope) {
  const made = await api('POST', '/api/employees', { body: { full_name: fullName, mobile } });
  assert.equal(made.status, 201, 'employee create: ' + JSON.stringify(made.body));
  const code = made.body.employee.employee_code;
  await db.query('UPDATE users SET must_change_password = false WHERE upper(employee_code) = upper($1)', [code]);
  const patch = {};
  if (permissions) patch.permissions = permissions;
  if (scope) patch.record_scope = scope;
  if (Object.keys(patch).length) {
    const granted = await api('PATCH', '/api/employees/' + made.body.employee.id, { body: patch });
    assert.equal(granted.status, 200, 'grant: ' + JSON.stringify(granted.body));
  }
  // Read AFTER the grant: changing access bumps session_epoch, and a token
  // minted under the old one is refused.
  const { rows } = await db.query(
    'SELECT id, session_epoch FROM users WHERE upper(employee_code) = upper($1)', [code]);
  return {
    userId: rows[0].id,
    token: jwt.sign({ sub: rows[0].id, epoch: rows[0].session_epoch || 0 },
      process.env.JWT_SECRET, { expiresIn: '1h' })
  };
}

test('AS21 an employee with no grant cannot reach the register at all', async () => {
  const emp = await makeEmployee('No Access', '9100000001', {});
  for (const [method, url] of [['GET', '/api/assets/search'], ['POST', '/api/assets'],
    ['GET', '/api/assets'], ['PATCH', '/api/assets/' + require('crypto').randomUUID()]]) {
    const r = await api(method, url, { token: emp.token, body: method === 'GET' ? undefined : { name: 'x' } });
    assert.equal(r.status, 403, method + ' ' + url + ' -> ' + r.status);
  }
});

test('AS22 view alone can look and not write', async () => {
  const emp = await makeEmployee('Looker', '9100000002', { assets: ['view'] });
  const seen = await api('GET', '/api/assets/search', { token: emp.token });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));

  assert.equal((await api('POST', '/api/assets',
    { token: emp.token, body: { name: 'Not allowed' } })).status, 403);
  const mine = await newAsset();
  assert.equal((await api('PATCH', '/api/assets/' + mine.body.id,
    { token: emp.token, body: { name: 'Nope' } })).status, 403);
  assert.equal((await api('DELETE', '/api/assets/' + mine.body.id, { token: emp.token })).status, 403);

  // And the category list IS readable, because the picker cannot be built
  // without it - while writing one stays with the Admin.
  const cats = await api('GET', '/api/asset_categories', { token: emp.token });
  assert.equal(cats.status, 200, 'the read exception applies: ' + JSON.stringify(cats.body));
  assert.ok(Array.isArray(cats.body));
  const wrote = await api('POST', '/api/asset_categories',
    { token: emp.token, body: { name: 'Invented block', depreciation_rate: 99 } });
  assert.equal(wrote.status, 403, 'a category sets a tax rate, so it is an Admin setting');
});

test('AS23 an employee asset belongs to the company, not to the employee', async () => {
  const emp = await makeEmployee('Creator', '9100000003', { assets: ['view', 'create', 'edit'] });
  const made = await api('POST', '/api/assets',
    { token: emp.token, body: { name: 'Bought by an employee', purchase_cost: 500 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));

  const { rows } = await db.query('SELECT user_id, created_by FROM assets WHERE id = $1', [made.body.id]);
  assert.equal(rows[0].user_id, USER, 'owned by the company');
  assert.equal(rows[0].created_by, emp.userId, 'and attributed to the employee who raised it');

  // Which is the whole point: the Admin can see it.
  const adminSees = await api('GET', '/api/assets/' + made.body.id);
  assert.equal(adminSees.status, 200);
  assert.equal(adminSees.body.name, 'Bought by an employee');
});

test('AS24 an employee limited to their own records sees only those', async () => {
  const mineAsAdmin = await newAsset({ name: 'Admin raised this' });
  const emp = await makeEmployee('Own Scope', '9100000004',
    { assets: ['view', 'create', 'edit', 'delete'] }, 'own');

  const theirs = await api('POST', '/api/assets',
    { token: emp.token, body: { name: 'Employee raised this' } });
  assert.equal(theirs.status, 201, JSON.stringify(theirs.body));

  const list = await api('GET', '/api/assets/search', { token: emp.token });
  assert.equal(list.status, 200);
  assert.ok(list.body.rows.some(r => r.id === theirs.body.id), 'their own row is there');
  assert.equal(list.body.rows.some(r => r.id === mineAsAdmin.body.id), false,
    'and the Admin row is not');

  // Scope narrows reads AND writes, on the detail read too.
  assert.equal((await api('GET', '/api/assets/' + mineAsAdmin.body.id, { token: emp.token })).status, 404);
  assert.equal((await api('PATCH', '/api/assets/' + mineAsAdmin.body.id,
    { token: emp.token, body: { name: 'Mine now' } })).status, 404);
  assert.equal((await api('DELETE', '/api/assets/' + mineAsAdmin.body.id, { token: emp.token })).status, 404);

  // The Admin still sees everything.
  const all = await api('GET', '/api/assets/search');
  assert.ok(all.body.rows.some(r => r.id === theirs.body.id));
  assert.ok(all.body.rows.some(r => r.id === mineAsAdmin.body.id));
});

// ══ The audit trail ═════════════════════════════════════════════════
test('AS25 every change lands exactly one entry, in the write own transaction', async () => {
  const made = await newAsset({ name: 'Audited' });
  const id = made.body.id;
  let rows = await trail(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'created');
  assert.equal(rows[0].document_number, made.body.asset_number);
  assert.equal(rows[0].changes.name, 'Audited');

  await api('PATCH', '/api/assets/' + id, { body: { notes: 'Serviced' } });
  rows = await trail(id);
  assert.equal(rows.length, 2);

  // A REFUSED write leaves no entry: the audit row is written on the same
  // client as the insert, so it rolls back with it.
  const refused = await api('PATCH', '/api/assets/' + id, { body: { purchase_cost: -5 } });
  assert.equal(refused.status, 400);
  assert.equal((await trail(id)).length, 2, 'a refusal is not history');

  const refusedCreate = await newAsset({ asset_tag: 'TAG-001' });   // taken in AS6
  assert.equal(refusedCreate.status, 409);
  const { rows: orphans } = await db.query(
    `SELECT COUNT(*)::int n FROM document_audit_log d
      WHERE d.document_table = 'assets'
        AND d.action = 'created'
        AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id = d.document_id)`);
  assert.equal(orphans[0].n, 0, 'no log line for a row that never existed');
});

test('AS26 the trail outlives the asset, and the browser cannot touch it', async () => {
  const made = await newAsset({ name: 'Short lived' });
  const id = made.body.id;
  const gone = await api('DELETE', '/api/assets/' + id);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(gone.body.asset_number, made.body.asset_number);

  const { rows } = await db.query('SELECT COUNT(*)::int n FROM assets WHERE id = $1', [id]);
  assert.equal(rows[0].n, 0, 'the asset is gone');

  const t = await trail(id);
  assert.equal(t.length, 2, 'created and deleted');
  assert.deepEqual(t.map(r => r.action).sort(), ['created', 'deleted']);
  assert.equal(t.find(r => r.action === 'deleted').document_number, made.body.asset_number,
    'the trail still names it');

  // Read through the generic router, which is how the detail page shows it,
  // and which refuses every write to it.
  const read = await api('GET', '/api/document_audit_log?eq_document_table=assets&eq_document_id=' + id);
  assert.equal(read.status, 200);
  assert.equal(read.body.length, 2);
  for (const [method, body] of [['POST', { document_table: 'assets', action: 'created' }],
    ['PATCH', { action: 'cancelled' }], ['DELETE', undefined]]) {
    const res = await fetch(base + '/api/document_audit_log?eq_document_id=' + id, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    assert.equal(res.status, 405, method + ' on the audit log must be refused');
  }
  assert.equal((await trail(id)).length, 2, 'and it is unchanged');
});

// ══ The location guard ══════════════════════════════════════════════
test('AS27 a location holding an asset cannot be deleted, and says so before the click', async () => {
  const { rows: made } = await db.query(
    `INSERT INTO stock_locations (user_id,name,code,is_default,active)
     VALUES ($1,'Doomed Shed',NULL,FALSE,TRUE) RETURNING id`, [USER]);
  const locId = made[0].id;

  // Empty, so the delete is allowed - the honest starting point.
  const list1 = await api('GET', '/api/stock/locations');
  assert.equal(list1.status, 200);
  const before = list1.body.rows.find(r => r.id === locId);
  assert.equal(before.assets_held, 0, 'the list reports the count the page hides its button on');

  const asset = await newAsset({ location_id: locId });
  assert.equal(asset.status, 201);

  const list2 = await api('GET', '/api/stock/locations');
  assert.equal(list2.body.rows.find(r => r.id === locId).assets_held, 1);

  const refused = await api('DELETE', '/api/stock/locations/' + locId);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(msg(refused), /Asset Register/, msg(refused));
  assert.match(msg(refused), /1 asset\b/, 'singular reads correctly: ' + msg(refused));

  // Still there, and still holding the asset.
  const { rows: still } = await db.query('SELECT COUNT(*)::int n FROM stock_locations WHERE id = $1', [locId]);
  assert.equal(still[0].n, 1);

  // Move the asset off it and the delete is allowed again.
  assert.equal((await api('PATCH', '/api/assets/' + asset.body.id, { body: { location_id: null } })).status, 200);
  assert.equal((await api('DELETE', '/api/stock/locations/' + locId)).status, 200);
});

test('AS28 the database refuses the same thing the endpoint does', async () => {
  // The guard is the readable refusal in FRONT of the constraint, not
  // instead of it. If the endpoint were bypassed, RESTRICT still holds.
  const { rows: made } = await db.query(
    `INSERT INTO stock_locations (user_id,name,code,is_default,active)
     VALUES ($1,'Constraint Shed',NULL,FALSE,TRUE) RETURNING id`, [USER]);
  const locId = made[0].id;
  await newAsset({ location_id: locId });

  await assert.rejects(
    () => db.query('DELETE FROM stock_locations WHERE id = $1', [locId]),
    (err) => err.code === '23503',
    'assets.location_id must be ON DELETE RESTRICT');
});

// == Pickers an employee can actually fill ===========================
//
// Three lists the register's form cannot be used without: categories,
// vendors and locations. All three were empty for an employee, each for
// its own reason, and an empty dropdown gives no hint why.
test('AS29 an employee reads the COMPANY lists, not their own and nobody else\'s', async () => {
  const emp = await makeEmployee('Picker', '9100000005', { assets: ['view', 'create'] }, 'all');

  // Categories: the generic router, with the company id the page now
  // sends - /auth/me's account_owner_id rather than its `id`.
  const cats = await api('GET', '/api/asset_categories?eq_user_id=' + USER, { token: emp.token });
  assert.equal(cats.status, 200, JSON.stringify(cats.body));
  assert.ok(cats.body.some(c => c.id === CAT), 'the company category is there');
  assert.equal(cats.body.some(c => c.id === OTHER_CAT), false, 'and no other company\'s');

  // Vendors: this module's own names-only read.
  const vends = await api('GET', '/api/assets/vendors', { token: emp.token });
  assert.equal(vends.status, 200, JSON.stringify(vends.body));
  assert.ok(vends.body.rows.some(v => v.id === VENDOR), 'the company vendor is there');
  assert.equal(vends.body.rows.some(v => v.id === OTHER_VENDOR), false, 'and no other company\'s');
  for (const v of vends.body.rows) {
    assert.deepEqual(Object.keys(v).sort(), ['id', 'name'],
      'a name is all an asset needs - not the vendor master: ' + JSON.stringify(v));
  }

  // What the page USED to send for a tenant-scoped read: the person's own
  // id. The router scopes the read to the company and then ANDs this on,
  // so it asks for rows whose user_id is both the company and the employee
  // at once - which nothing can satisfy. This is the bug, stated as the
  // behaviour that proves it: every picker came back empty.
  const asPerson = await api('GET', '/api/asset_categories?eq_user_id=' + emp.userId, { token: emp.token });
  assert.equal(asPerson.status, 200);
  assert.deepEqual(asPerson.body, [], 'filtering on the signed-in person cannot match a company row');

  // And an id belonging to someone else is not a way in either: the
  // company scope is ANDed on and cannot be overridden from a request.
  const borrowed = await api('GET', '/api/asset_categories?eq_user_id=' + OTHER, { token: emp.token });
  assert.deepEqual(borrowed.body, [], 'another company id in a filter still returns nothing');

  // The Vendors module itself is untouched: an asset-only employee still
  // cannot reach the vendor master, its ledger or any write to it.
  assert.equal((await api('GET', '/api/vendors', { token: emp.token })).status, 403,
    'the fix must not have granted the Vendors module');
  assert.equal((await api('POST', '/api/vendors',
    { token: emp.token, body: { name: 'Invented supplier', state: 'Tamil Nadu' } })).status, 403);
  const wrote = await api('POST', '/api/assets/vendors', { token: emp.token, body: { name: 'Nope' } });
  assert.ok(wrote.status === 404 || wrote.status === 405, 'no write path here: got ' + wrote.status);
});

test('AS29b another company reads its own vendors on the same endpoint', async () => {
  const theirs = await api('GET', '/api/assets/vendors', { token: OTHER_TOKEN });
  assert.equal(theirs.status, 200);
  const ids = theirs.body.rows.map(v => v.id);
  assert.ok(ids.includes(OTHER_VENDOR), 'their own');
  assert.equal(ids.includes(VENDOR), false, 'and none of ours');
});

test('AS29c record scope does not empty the pickers', async () => {
  // 'own' is the DEFAULT record scope for a new employee, so this is the
  // ordinary case and not an edge one. A category is a LOOKUP an Admin
  // maintains - it carries an Income Tax block and rate - so author
  // scoping it would hide every category from exactly the employees meant
  // to file assets. asset_categories is in UNAUTHORED_TABLES for the same
  // reason bank_accounts is; see routes/generic.js.
  const own = await makeEmployee('Own Picker', '9100000009', { assets: ['view', 'create'] }, 'own');

  const cats = await api('GET', '/api/asset_categories?eq_user_id=' + USER, { token: own.token });
  assert.equal(cats.status, 200, JSON.stringify(cats.body));
  assert.ok(cats.body.some(c => c.id === CAT),
    'an employee at the default record scope can still file an asset under a category');
  assert.equal(cats.body.some(c => c.id === OTHER_CAT), false, 'tenancy is untouched by it');

  // The other two lists are this module's own reads, so record scope - a
  // question about documents - never applied to them in the first place.
  assert.ok((await api('GET', '/api/assets/locations', { token: own.token }))
    .body.rows.some(r => r.id === LOC), 'and still place it somewhere');
  assert.ok((await api('GET', '/api/assets/vendors', { token: own.token }))
    .body.rows.some(v => v.id === VENDOR), 'and still say who sold it');

  // Which is the point of all of the above: the asset is filed, under the
  // company, with the category and vendor the employee chose.
  const made = await api('POST', '/api/assets', {
    token: own.token,
    body: { name: 'Filed by an own-scope employee', category_id: CAT, vendor_id: VENDOR, location_id: LOC }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.user_id, USER, 'owned by the company');
  assert.equal(made.body.created_by, own.userId, 'raised by the employee');
  assert.equal(made.body.category_name, 'Machinery');
  assert.equal(made.body.vendor_name, 'Acme Machine Tools');

  // And their own record scope still narrows the REGISTER, which is what
  // it is for.
  const list = await api('GET', '/api/assets/search', { token: own.token });
  assert.ok(list.body.rows.every(r => r.created_by === own.userId),
    'an own-scope employee still sees only the assets they raised');
});

test('AS30 an employee with only the register reads the company locations', async () => {
  const emp = await makeEmployee('Placer', '9100000006', { assets: ['view', 'create'] });

  const list = await api('GET', '/api/assets/locations', { token: emp.token });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const ids = list.body.rows.map(r => r.id);
  assert.ok(ids.includes(LOC), 'the company location is offered');
  assert.equal(ids.includes(OTHER_LOC), false, 'another company\'s is not');

  // An inactive location is listed and FLAGGED, not hidden: an asset
  // standing in one must still show where it is. The page offers only the
  // active ones for a new placement.
  const inactive = list.body.rows.find(r => r.id === LOC_INACTIVE);
  assert.ok(inactive, 'an inactive location is still named');
  assert.equal(inactive.active, false);

  // The smallest thing that fills a picker. An asset-only employee learns
  // which places exist - which every asset in the register tells them
  // anyway - and nothing about what is stored in them.
  for (const r of list.body.rows) {
    assert.deepEqual(Object.keys(r).sort(), ['active', 'code', 'id', 'is_default', 'name'],
      'no stock figures on an Asset Register read: ' + JSON.stringify(r));
  }

  // Stock itself is untouched: the module that owns locations still
  // refuses them, and so does every write.
  assert.equal((await api('GET', '/api/stock/locations', { token: emp.token })).status, 403,
    'the fix must not have granted the Stock module');
  for (const [method, url, body] of [
    ['POST', '/api/stock/locations', { name: 'Invented' }],
    ['PATCH', '/api/stock/locations/' + LOC, { name: 'Renamed' }],
    ['DELETE', '/api/stock/locations/' + LOC, undefined]]) {
    const r = await api(method, url, { token: emp.token, body });
    assert.equal(r.status, 403, method + ' ' + url + ' must stay with the Stock module');
  }
  // And the register's own list is read-only - there is no write path here.
  const wrote = await api('POST', '/api/assets/locations', { token: emp.token, body: { name: 'Nope' } });
  assert.ok(wrote.status === 404 || wrote.status === 405, 'no write path: got ' + wrote.status);
  const { rows: still } = await db.query(
    'SELECT COUNT(*)::int n FROM stock_locations WHERE user_id = $1', [USER]);
  assert.ok(still[0].n >= 2, 'and nothing was created or removed');
});

test('AS31 another company sees only its own locations on the same endpoint', async () => {
  const theirs = await api('GET', '/api/assets/locations', { token: OTHER_TOKEN });
  assert.equal(theirs.status, 200);
  const ids = theirs.body.rows.map(r => r.id);
  assert.ok(ids.includes(OTHER_LOC), 'their own');
  assert.equal(ids.includes(LOC), false, 'and none of ours');
  assert.equal(ids.includes(LOC_INACTIVE), false);
});

test('AS32 the Admin sees exactly what they saw before', async () => {
  // For an Admin the person and the company are one id, so none of this
  // changed for them. Both endpoints must agree on which locations exist.
  const viaAssets = await api('GET', '/api/assets/locations');
  const viaStock = await api('GET', '/api/stock/locations');
  assert.equal(viaAssets.status, 200);
  assert.equal(viaStock.status, 200);
  assert.deepEqual(viaAssets.body.rows.map(r => r.id).sort(),
    viaStock.body.rows.map(r => r.id).sort(),
    'the register and the Stock page must not disagree about what exists');
  // The Stock page keeps its own figures; the register's read does not.
  assert.ok(Object.prototype.hasOwnProperty.call(viaStock.body.rows[0], 'quantity_held'),
    'the Stock page still gets its stock figures');
  assert.ok(Object.prototype.hasOwnProperty.call(viaStock.body.rows[0], 'assets_held'),
    'and the asset count the delete guard shows');
  // An Admin's own picker reads are unchanged too.
  const cats = await api('GET', '/api/asset_categories?eq_user_id=' + USER);
  assert.ok(cats.body.some(c => c.id === CAT));
});

test('AS33 an employee without the register is still refused the locations', async () => {
  const none = await makeEmployee('No Assets', '9100000007', { stock: ['view'] });
  assert.equal((await api('GET', '/api/assets/locations', { token: none.token })).status, 403,
    'the new endpoint belongs to the Asset Register module, like every other asset read');
  // Granting Stock does not grant the register, in either direction.
  assert.equal((await api('GET', '/api/assets/search', { token: none.token })).status, 403);

  const nothing = await makeEmployee('No Grant At All', '9100000008', {});
  assert.equal((await api('GET', '/api/assets/locations', { token: nothing.token })).status, 403);
});
