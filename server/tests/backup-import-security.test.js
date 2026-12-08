// Backup restore: SQL injection and ownership (Phase 0, Security Fix 1).
//
// POST /api/backup/import used to paste every key of every uploaded row into
// `INSERT INTO <table> (<keys>)` as a column name, so a crafted backup file
// could carry SQL. These tests pin the fix three ways:
//
//   A. The pure parts (validator, INSERT builder, admin check) — no database.
//   B. The real route, wired with a recording fake pool — proves a refused
//      file reaches no write at all and attack text never reaches SQL text.
//   C. The real server against a DISPOSABLE database (skipped unless
//      STOCK_TEST_DATABASE_URL names one) — round trip, injection attempts,
//      cross-company references, employee refusal.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'backup-test-secret';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const EMPLOYEE = '33333333-3333-4333-8333-333333333333';
const STRANGER = '44444444-4444-4444-8444-444444444444';

// A stand-in for the catalogue: the columns each backup table has.
const CATALOGUE = {
  b2b_invoices: ['id', 'user_id', 'created_by', 'invoice_number', 'invoice_date', 'grand_total'],
  b2c_invoices: ['id', 'user_id', 'created_by', 'invoice_number', 'invoice_date', 'grand_total'],
  b2b_hsn: ['id', 'user_id', 'created_by', 'hsn_code', 'source_invoice_id'],
  b2c_hsn: ['id', 'user_id', 'created_by', 'hsn_code', 'source_invoice_id'],
  customers: ['id', 'user_id', 'created_by', 'name', 'gstin'],
  cdn_notes: ['id', 'user_id', 'created_by', 'note_number', 'original_invoice_id'],
  products: ['id', 'user_id', 'created_by', 'name', 'sku'],
  import_mappings: ['id', 'user_id', 'created_by', 'import_type', 'mapping'],
  invoice_items: ['id', 'user_id', 'created_by', 'invoice_id', 'invoice_type', 'product_id', 'description'],
  payments: ['id', 'user_id', 'created_by', 'invoice_id', 'invoice_type', 'amount'],
};
const allowFrom = (catalogue) => new Map(Object.entries(catalogue).map(([t, cols]) => [t, new Set(cols)]));
const ALLOW = allowFrom(CATALOGUE);

// Column names an attacker might try. Each must be refused by name.
const MALICIOUS_COLUMNS = [
  'name) VALUES (1); DROP TABLE users; --',
  'name","user_id") VALUES ((SELECT password_hash FROM users LIMIT 1),$1) --',
  '"; DELETE FROM customers; --',
  'name UNION SELECT email FROM users',
  'name, (SELECT 1)',
  'NAME',
  'name ',
  'na\u0000me',
  'nàme',
  'pg_sleep(10)',
  'x'.repeat(200),
];
const MALICIOUS_TABLES = [
  'customers; DROP TABLE users',
  'users',
  'profiles',
  'employee_accounts',
  'pg_catalog.pg_authid',
  'information_schema.tables',
  'customers"; DELETE FROM users; --',
  'CUSTOMERS',
];

function validBackup() {
  return {
    _version: '1.0',
    _exported_at: '2026-11-18T05:00:00.000Z',
    b2b_invoices: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', user_id: COMPANY, created_by: COMPANY, invoice_number: 'INV-1', invoice_date: '2026-11-01', grand_total: 1180 }],
    b2c_invoices: [],
    b2b_hsn: [],
    b2c_hsn: [],
    customers: [{ id: 'aaaaaaaa-0000-4000-8000-000000000002', user_id: COMPANY, created_by: EMPLOYEE, name: 'Acme', gstin: null }],
    cdn_notes: [],
    products: [{ id: 'aaaaaaaa-0000-4000-8000-000000000003', user_id: COMPANY, created_by: null, name: 'Widget', sku: 'W-1' }],
    import_mappings: [],
    invoice_items: [{ id: 'aaaaaaaa-0000-4000-8000-000000000004', user_id: COMPANY, created_by: COMPANY, invoice_id: 'aaaaaaaa-0000-4000-8000-000000000001', invoice_type: 'b2b', product_id: 'aaaaaaaa-0000-4000-8000-000000000003', description: 'Widget' }],
    payments: [],
  };
}

// The route module loads config/pool, which needs a live DATABASE_URL. Every
// in-process test here uses a recording fake instead; section C talks to a
// real disposable database through a separate server process.
const recorded = [];
const fake = { foreignIdHit: false, foreignLinkHit: false };
function answer(text, params) {
  recorded.push({ text, params });
  if (/information_schema\.columns/.test(text)) {
    return { rows: Object.entries(CATALOGUE).flatMap(([table_name, cols]) => cols.map((column_name) => ({ table_name, column_name }))) };
  }
  if (/information_schema\.tables/.test(text)) return { rows: params[0].map((table_name) => ({ table_name })) };
  if (/to_regclass\('public\.employee_accounts'\)/.test(text)) return { rows: [{ t: 'employee_accounts' }] };
  if (/FROM employee_accounts WHERE owner_user_id/.test(text)) return { rows: [{ user_id: EMPLOYEE }] };
  if (/::text = ANY\(\$1::text\[\]\)/.test(text)) return { rows: fake.foreignIdHit ? [{ '?column?': 1 }] : [] };
  if (/EXISTS \(SELECT 1 FROM/.test(text)) return { rows: fake.foreignLinkHit ? [{ '?column?': 1 }] : [] };
  return { rows: [], rowCount: 0 };
}
const fakePool = {
  query: async (text, params) => answer(text, params),
  connect: async () => ({ query: async (text, params) => answer(text, params), release() {} }),
};
require.cache[require.resolve(path.join(__dirname, '..', 'src', 'config', 'pool'))] = {
  id: 'fake-pool', filename: 'fake-pool', loaded: true, exports: fakePool,
};
const backupRouter = require('../src/routes/backup');
const { __testing: backupTesting } = backupRouter;
const { planRestore, buildInsert, quoteIdent, companyIdForRestore, DB_TABLES } = backupTesting;

const expectInvalid = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.strictEqual(err.status, 400, err.message);
    assert.strictEqual(err.code, 'invalid_backup');
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

/* ========================================================================== *
 * A. The pure parts
 * ========================================================================== */

test('A1 a valid backup becomes a plan for every table, in restore order, with user_id dropped', () => {
  const plan = planRestore(validBackup(), ALLOW);
  assert.deepStrictEqual(plan.map((p) => p.table), DB_TABLES);
  const customers = plan.find((p) => p.table === 'customers').rows;
  assert.strictEqual(customers.length, 1);
  assert.ok(!customers[0].columns.includes('user_id'), 'ownership must never come from the file');
  assert.deepStrictEqual(customers[0].columns, ['id', 'created_by', 'name', 'gstin']);
});

test('A2 a column name carrying SQL is refused, whatever it tries', () => {
  for (const column of MALICIOUS_COLUMNS) {
    const backup = validBackup();
    backup.customers[0][column] = 'x';
    expectInvalid(() => planRestore(backup, ALLOW), /customers/);
  }
});

test('A3 a table name that is not a backup table is refused', () => {
  for (const table of MALICIOUS_TABLES) {
    const backup = validBackup();
    backup[table] = [{ id: 'x' }];
    expectInvalid(() => planRestore(backup, ALLOW));
  }
});

test('A4 an unknown but well-formed column is refused by name, not skipped', () => {
  const backup = validBackup();
  backup.products[0].password_hash = 'x';
  expectInvalid(() => planRestore(backup, ALLOW), /unknown field: password_hash/);
});

test('A5 an unknown but well-formed table is refused by name', () => {
  const backup = validBackup();
  backup.users = [];
  expectInvalid(() => planRestore(backup, ALLOW), /unknown table: users/);
});

test('A6 malformed files are refused', () => {
  const cases = [
    null, [], 'backup', 42,
    {},                                                    // no version
    { _version: '9.9' },                                   // unsupported version
    { _version: '1.0', customers: {} },                    // table not a list
    { _version: '1.0', customers: 'x' },
    { _version: '1.0', customers: [null] },                // record not an object
    { _version: '1.0', customers: [[1, 2]] },
    { _version: '1.0', customers: ['row'] },
    { _version: '1.0', '_x); DROP TABLE users; --': 1 },   // metadata key with SQL
  ];
  for (const backup of cases) expectInvalid(() => planRestore(backup, ALLOW));
});

test('A7 a forged user_id is ignored: the INSERT owner is always the signed-in company', () => {
  const backup = validBackup();
  backup.customers[0].user_id = OTHER_COMPANY;
  const row = planRestore(backup, ALLOW).find((p) => p.table === 'customers').rows[0];
  const insert = buildInsert('customers', row, COMPANY);
  assert.strictEqual(insert.values[insert.values.length - 1], COMPANY);
  assert.ok(!insert.values.includes(OTHER_COMPANY));
  assert.strictEqual((insert.text.match(/"user_id"/g) || []).length, 1);
});

test('A8 the INSERT text holds only quoted allow-listed names and $n placeholders; values never enter it', () => {
  const backup = validBackup();
  backup.customers[0].name = "x'); DROP TABLE users; --";
  backup.customers[0].gstin = '1 UNION SELECT password_hash FROM users';
  for (const { table, rows } of planRestore(backup, ALLOW)) {
    for (const row of rows) {
      const { text, values } = buildInsert(table, row, COMPANY);
      assert.match(text, /^INSERT INTO "[a-z0-9_]+" \("[a-z0-9_]+"(,"[a-z0-9_]+")*\) VALUES \(\$1(,\$\d+)*\)$/);
      for (const value of values) {
        if (typeof value === 'string' && value.length > 3) assert.ok(!text.includes(value), `value leaked into SQL: ${value}`);
      }
    }
  }
});

test('A9 identifiers are quoted only after validation; tables outside the list are refused', () => {
  assert.strictEqual(quoteIdent('customers'), '"customers"');
  for (const bad of ['a"b', 'Customers', 'a b', '', '1abc', 'a;b']) {
    assert.throws(() => quoteIdent(bad));
  }
  assert.throws(() => buildInsert('users', { columns: [], values: [] }, COMPANY));
});

test('A10 only an Admin restores, and only into their own company', () => {
  const refused = (req) => assert.throws(() => companyIdForRestore(req), (e) => e.status === 403 && e.code === 'admin_only');
  refused({ isAdmin: false, accountOwnerId: COMPANY, userId: EMPLOYEE });          // employee
  refused({ isAdmin: true, accountOwnerId: COMPANY, userId: OTHER_COMPANY });      // owner and token disagree
  refused({ isAdmin: true, userId: COMPANY });                                     // account not loaded
  refused({ accountOwnerId: COMPANY, userId: COMPANY });                           // role unknown
  assert.strictEqual(companyIdForRestore({ isAdmin: true, accountOwnerId: COMPANY, userId: COMPANY }), COMPANY);
});

test('A11 the existing export format restores: metadata keys, every table, empty tables, absent tables', () => {
  const backup = validBackup();
  backup._exported_by = 'settings';
  delete backup.payments;
  assert.doesNotThrow(() => planRestore(backup, ALLOW));
});

/* ========================================================================== *
 * B. The real route, with a recording fake pool
 * ========================================================================== */

const express = require('express');
const jwt = require('jsonwebtoken');
const { errorHandler } = require('../src/middleware/errorHandler');

// What app.js's chain leaves on the request: loadAccount's verdict, keyed by
// a test header standing in for the database lookup it does.
const ACCOUNTS = {
  admin: { isAdmin: true, accountOwnerId: COMPANY },
  employee: { isAdmin: false, accountOwnerId: COMPANY },
  confused: { isAdmin: true, accountOwnerId: OTHER_COMPANY },
};
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { Object.assign(req, ACCOUNTS[req.get('x-test-account')] || {}); next(); });
app.use('/api/backup', backupRouter);
app.use(errorHandler);

let server, BASE;
test('B setup', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  BASE = `http://127.0.0.1:${server.address().port}`;
});

async function restore(body, { account = 'admin', subject = COMPANY } = {}) {
  recorded.length = 0;
  const token = jwt.sign({ sub: subject, epoch: 0 }, process.env.JWT_SECRET);
  const res = await fetch(`${BASE}/api/backup/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-test-account': account },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const writes = () => recorded.filter((q) => /^\s*(BEGIN|DELETE|INSERT|UPDATE|DROP|COMMIT)/i.test(q.text));
// Every statement's text, for checking that values never become SQL.
const sqlText = () => recorded.map((q) => q.text).join('\n');

test('B1 a valid backup restores, every statement parameterised and owned by the company', async () => {
  const r = await restore(validBackup());
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.restoredCount, 4);
  const inserts = recorded.filter((q) => /^INSERT/.test(q.text));
  assert.strictEqual(inserts.length, 4);
  for (const q of inserts) {
    assert.match(q.text, /^INSERT INTO "[a-z0-9_]+" \("[a-z0-9_]+"(,"[a-z0-9_]+")*\) VALUES \(\$1(,\$\d+)*\)$/);
    assert.strictEqual(q.params[q.params.length - 1], COMPANY);
  }
  for (const q of recorded.filter((s) => /^DELETE/.test(s.text))) assert.deepStrictEqual(q.params, [COMPANY]);
  assert.ok(recorded.some((q) => q.text === 'COMMIT'));
});

test('B2 a malicious column name is refused before any write, and never reaches SQL', async () => {
  for (const column of MALICIOUS_COLUMNS) {
    const backup = validBackup();
    backup.customers[0][column] = 'x';
    const r = await restore(backup);
    assert.strictEqual(r.status, 400, column);
    assert.strictEqual(r.body.error.code, 'invalid_backup');
    assert.deepStrictEqual(writes(), [], `wrote something for ${JSON.stringify(column)}`);
    // The only statement issued was the fixed catalogue lookup — the file
    // was refused before any SQL was built from it.
    assert.strictEqual(recorded.length, 1, JSON.stringify(column));
    assert.match(recorded[0].text, /FROM information_schema\.columns/);
  }
});

test('B3 a malicious table name is refused before any write', async () => {
  for (const table of MALICIOUS_TABLES) {
    const backup = validBackup();
    backup[table] = [{ id: 'x' }];
    const r = await restore(backup);
    assert.strictEqual(r.status, 400, table);
    assert.deepStrictEqual(writes(), []);
    assert.strictEqual(recorded.length, 1, table);
    assert.match(recorded[0].text, /FROM information_schema\.columns/);
  }
});

test('B4 DROP / DELETE / UNION / stacked statements in VALUES are stored as data, never executed', async () => {
  const backup = validBackup();
  const payloads = ["'); DROP TABLE users; --", '1; DELETE FROM customers', "x' UNION SELECT password_hash FROM users --"];
  backup.customers = payloads.map((name, i) => ({ id: `aaaaaaaa-0000-4000-8000-00000000010${i}`, name }));
  const r = await restore(backup);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  for (const p of payloads) {
    assert.ok(!sqlText().includes(p), 'a value reached SQL text');
    assert.ok(recorded.some((q) => (q.params || []).includes(p)), 'the value should travel as a bound parameter');
  }
  assert.ok(!/DROP|UNION/i.test(sqlText()));
});

test('B5 a forged user_id lands under the signed-in company', async () => {
  const backup = validBackup();
  for (const t of DB_TABLES) for (const row of backup[t] || []) row.user_id = OTHER_COMPANY;
  const r = await restore(backup);
  assert.strictEqual(r.status, 200);
  for (const q of recorded.filter((s) => /^INSERT/.test(s.text))) {
    assert.ok(!q.params.includes(OTHER_COMPANY), 'the forged owner was written');
    assert.strictEqual(q.params[q.params.length - 1], COMPANY);
  }
});

test('B6 an employee cannot restore — refused before any database work', async () => {
  const r = await restore(validBackup(), { account: 'employee', subject: EMPLOYEE });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, 'admin_only');
  assert.deepStrictEqual(recorded, []);
});

test('B7 an Admin whose session and account disagree is refused, not guessed at', async () => {
  const r = await restore(validBackup(), { account: 'confused', subject: COMPANY });
  assert.strictEqual(r.status, 403);
  assert.deepStrictEqual(recorded, []);
});

test("B8 re-using another company's record id is refused and rolled back", async () => {
  fake.foreignIdHit = true;
  try {
    const r = await restore(validBackup());
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.error.code, 'backup_foreign_records');
    assert.ok(recorded.some((q) => q.text === 'ROLLBACK'));
    assert.ok(!recorded.some((q) => q.text === 'COMMIT'));
  } finally { fake.foreignIdHit = false; }
});

test("B9 a link to another company's record is refused and rolled back", async () => {
  fake.foreignLinkHit = true;
  try {
    const r = await restore(validBackup());
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.error.code, 'backup_foreign_link');
    assert.ok(recorded.some((q) => q.text === 'ROLLBACK'));
    assert.ok(!recorded.some((q) => q.text === 'COMMIT'));
  } finally { fake.foreignLinkHit = false; }
});

test('B10 created_by naming a stranger is cleared; the company and its employees are kept', async () => {
  const backup = validBackup();
  backup.products[0].created_by = STRANGER;
  const r = await restore(backup);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.authorsCleared, 1);
  const productInsert = recorded.find((q) => /^INSERT INTO "products"/.test(q.text));
  assert.ok(!productInsert.params.includes(STRANGER));
  const customerInsert = recorded.find((q) => /^INSERT INTO "customers"/.test(q.text));
  assert.ok(customerInsert.params.includes(EMPLOYEE), "an employee's authorship is kept");
});

test('B11 a body that is not a backup object is refused', async () => {
  for (const body of ['[]', '"x"', '{"_version":"1.0","customers":{}}']) {
    const r = await restore(body);
    assert.strictEqual(r.status, 400, body);
    assert.deepStrictEqual(writes(), []);
  }
});

test('B teardown', async () => {
  await new Promise((resolve) => server.close(resolve));
});

/* ========================================================================== *
 * C. The real server, against a disposable database
 * ========================================================================== */

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('C backup restore against a database (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
} else {
  require('./helpers/backup-import-db')(test, SCRATCH);
}
