// Section C of backup-import-security.test.js: the real server against a
// DISPOSABLE local database. Kept in a helper so the in-process sections of
// that file never load `pg` or need a database.
//
// Two Admins (A and B) and one employee of A. Every attack is a crafted
// backup posted by A; the assertions are on what is in the database
// afterwards, not on what the route says it did.
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

module.exports = function backupImportDbTests(test, SCRATCH) {
  // Local-only guard, as in employee-accounts.test.js. This truncates users.
  {
    const u = new URL(SCRATCH);
    if (!['localhost', '127.0.0.1', '::1'].includes(u.hostname)) {
      throw new Error('backup import tests refuse to run: host "' + u.hostname + '" is not local.');
    }
    const dbName = u.pathname.replace(/^\//, '');
    if (!/scratch|test/i.test(dbName)) {
      throw new Error('backup import tests refuse to run: "' + dbName + '" is not a scratch database.');
    }
  }

  const { Client } = require('pg');
  const MIG_SQL = fs.readFileSync(
    path.join(__dirname, '..', '..', 'db', 'migrations', 'migration_employee_accounts.sql'), 'utf8');

  let db, server, BASE;
  let ADMIN_A, ADMIN_B, TOK_A, TOK_B, EMP_USER, TOK_E;
  const ids = {};

  function freePort() {
    return new Promise((resolve, reject) => {
      const s = net.createServer();
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
  }
  function startServer(port) {
    const child = spawn(process.execPath, ['src/app.js'], {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, PORT: String(port), DATABASE_URL: SCRATCH, NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      let out = '';
      const done = setTimeout(() => { child.kill(); reject(new Error('server did not start:\n' + out)); }, 40000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('listening on')) { clearTimeout(done); resolve(child); }
      });
      child.stderr.on('data', (d) => { out += d.toString(); });
      child.on('exit', (c) => { clearTimeout(done); reject(new Error('server exited ' + c + '\n' + out)); });
    });
  }
  async function api(method, url, { token, body } = {}) {
    const res = await fetch(BASE + url, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json };
  }
  const errOf = (r) => (r && r.body && r.body.error) || {};
  const restore = (token, body) => api('POST', '/api/backup/import', { token, body });
  const exportOf = async (token) => {
    const r = await api('GET', '/api/backup/export', { token });
    assert.strictEqual(r.status, 200);
    return r.body;
  };

  // A fingerprint of one company's data, to prove a refused restore left it alone.
  async function snapshot(owner) {
    const out = {};
    for (const t of ['b2b_invoices', 'customers', 'products', 'invoice_items', 'payments']) {
      const { rows } = await db.query(`SELECT id::text, created_by::text FROM ${t} WHERE user_id = $1 ORDER BY id`, [owner]);
      out[t] = rows;
    }
    return out;
  }
  const tableExists = async (name) => (await db.query('SELECT to_regclass($1) AS t', ['public.' + name])).rows[0].t !== null;

  async function seed(owner, tag) {
    const one = async (sql, params) => (await db.query(sql, params)).rows[0].id;
    const customer = await one(
      `INSERT INTO customers (user_id, created_by, name, gstin) VALUES ($1,$1,$2,NULL) RETURNING id`, [owner, `Customer ${tag}`]);
    const product = await one(
      `INSERT INTO products (user_id, created_by, name) VALUES ($1,$1,$2) RETURNING id`, [owner, `Product ${tag}`]);
    const invoice = await one(
      `INSERT INTO b2b_invoices (user_id, created_by, gst_number, customer_name, invoice_number, invoice_date,
                                 taxable_amount, gst_percentage, gst_amount, total_amount, supply_type)
       VALUES ($1,$1,'29ABCDE1234F1Z5',$2,$3,'2026-11-01',1000,18,180,1180,'intrastate') RETURNING id`,
      [owner, `Customer ${tag}`, `INV-${tag}-1`]);
    const item = await one(
      `INSERT INTO invoice_items (user_id, created_by, invoice_id, invoice_type, product_id, product_name, quantity, rate)
       VALUES ($1,$1,$2,'b2b',$3,$4,1,1000) RETURNING id`, [owner, invoice, product, `Product ${tag}`]);
    const payment = await one(
      `INSERT INTO payments (user_id, created_by, invoice_id, invoice_type, amount) VALUES ($1,$1,$2,'b2b',500) RETURNING id`,
      [owner, invoice]);
    return { customer, product, invoice, item, payment };
  }

  test('C setup: two admins, an employee, and some data each', async () => {
    db = new Client({ connectionString: SCRATCH });
    await db.connect();
    const { rows } = await db.query('SELECT current_database() AS d');
    assert.match(rows[0].d, /scratch|test/i);
    await db.query(MIG_SQL);
    await db.query('TRUNCATE users CASCADE');

    const port = await freePort();
    server = await startServer(port);
    BASE = 'http://127.0.0.1:' + port;

    const a = await api('POST', '/api/auth/register', { body: { email: 'backup-a@scratch.test', password: 'adminpass1', name: 'Admin A' } });
    assert.strictEqual(a.status, 201);
    ADMIN_A = a.body.user.id; TOK_A = a.body.token;
    const b = await api('POST', '/api/auth/register', { body: { email: 'backup-b@scratch.test', password: 'adminpass2', name: 'Admin B' } });
    assert.strictEqual(b.status, 201);
    ADMIN_B = b.body.user.id; TOK_B = b.body.token;

    const e = await api('POST', '/api/employees', { token: TOK_A, body: { full_name: 'Backup Bea' } });
    assert.strictEqual(e.status, 201, JSON.stringify(e.body));
    const code = e.body.employee.employee_code;
    const login = await api('POST', '/api/auth/login', { body: { identifier: code, password: e.body.temporary_password } });
    assert.strictEqual(login.status, 200);
    const changed = await api('POST', '/api/auth/change-password', {
      token: login.body.token,
      body: { current_password: e.body.temporary_password, new_password: 'employee-pass-1' },
    });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    TOK_E = changed.body.token;
    EMP_USER = (await db.query('SELECT user_id FROM employee_accounts WHERE id = $1', [e.body.employee.id])).rows[0].user_id;
    // Give the employee everything grantable, so the refusal is about the
    // restore being Admin-only and not about a missing permission.
    const granted = await api('PATCH', '/api/employees/' + e.body.employee.id, {
      token: TOK_A,
      body: { record_scope: 'all', permissions: { customers: ['view', 'create', 'edit', 'delete', 'export'], settings: ['view', 'create', 'edit', 'delete', 'export'] } },
    });
    assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));

    ids.A = await seed(ADMIN_A, 'A');
    ids.B = await seed(ADMIN_B, 'B');
    // One of A's records authored by A's employee: a legitimate attribution.
    await db.query('UPDATE customers SET created_by = $1 WHERE id = $2', [EMP_USER, ids.A.customer]);
  });

  test('C1 export then import round-trips this company\'s own backup unchanged', async () => {
    const before = await snapshot(ADMIN_A);
    const backup = await exportOf(TOK_A);
    assert.strictEqual(backup._version, '1.0');
    const r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.restoredCount, 5);
    assert.strictEqual(r.body.authorsCleared, 0, "the employee's attribution is kept");
    assert.deepStrictEqual(await snapshot(ADMIN_A), before);
    const again = await exportOf(TOK_A);
    for (const t of Object.keys(backup).filter((k) => !k.startsWith('_'))) {
      const strip = (rows) => rows.map(({ updated_at, ...rest }) => rest);
      assert.deepStrictEqual(strip(again[t]), strip(backup[t]), `${t} round-trips`);
    }
  });

  test('C2 a malicious column or table name is refused and nothing is deleted or dropped', async () => {
    const before = await snapshot(ADMIN_A);
    const beforeB = await snapshot(ADMIN_B);
    const attacks = [];
    const col = (key) => { const b = { _version: '1.0', customers: [{ name: 'x' }] }; b.customers[0][key] = 'x'; return b; };
    attacks.push(col('name) VALUES (1); DROP TABLE users; --'));
    attacks.push(col('name"; DELETE FROM customers; --'));
    attacks.push(col('name) SELECT password_hash FROM users UNION SELECT (1'));
    attacks.push(col('password_hash'));
    attacks.push({ _version: '1.0', 'customers; DROP TABLE users': [] });
    attacks.push({ _version: '1.0', users: [{ id: ADMIN_B, email: 'x@x' }] });
    attacks.push({ _version: '1.0', 'products"; DELETE FROM products; --': [] });
    for (const body of attacks) {
      const r = await restore(TOK_A, body);
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.strictEqual(errOf(r).code, 'invalid_backup');
    }
    assert.ok(await tableExists('users'));
    assert.ok(await tableExists('customers'));
    assert.deepStrictEqual(await snapshot(ADMIN_A), before, "A's data untouched by a refused restore");
    assert.deepStrictEqual(await snapshot(ADMIN_B), beforeB);
    assert.strictEqual(Number((await db.query('SELECT count(*) FROM users')).rows[0].count), 3);
  });

  test('C3 SQL in VALUES is stored as text, never run', async () => {
    const backup = await exportOf(TOK_A);
    backup.customers[0].name = "x'); DROP TABLE users; --";
    backup.customers[0].gstin = "1' UNION SELECT password_hash FROM users --";
    const r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const { rows } = await db.query('SELECT name, gstin FROM customers WHERE user_id = $1', [ADMIN_A]);
    assert.strictEqual(rows[0].name, "x'); DROP TABLE users; --");
    assert.ok(await tableExists('users'));
    assert.strictEqual(Number((await db.query('SELECT count(*) FROM users')).rows[0].count), 3);
  });

  test('C4 a forged user_id still lands under the signed-in company; B is untouched', async () => {
    const beforeB = await snapshot(ADMIN_B);
    const backup = await exportOf(TOK_A);
    for (const t of Object.keys(backup).filter((k) => !k.startsWith('_'))) for (const row of backup[t]) row.user_id = ADMIN_B;
    const r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const { rows } = await db.query('SELECT count(*) FROM customers WHERE user_id = $1', [ADMIN_A]);
    assert.strictEqual(Number(rows[0].count), 1);
    assert.deepStrictEqual(await snapshot(ADMIN_B), beforeB);
  });

  test("C5 a backup cannot take over, overwrite or link to another company's records", async () => {
    const before = await snapshot(ADMIN_A);
    const beforeB = await snapshot(ADMIN_B);

    // (a) re-using B's record id
    let backup = await exportOf(TOK_A);
    backup.customers[0].id = ids.B.customer;
    let r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(errOf(r).code, 'backup_foreign_records');

    // (b) an invoice line pointing at B's product, and at B's invoice
    for (const [field, value] of [['product_id', ids.B.product], ['invoice_id', ids.B.invoice]]) {
      backup = await exportOf(TOK_A);
      backup.invoice_items[0][field] = value;
      r = await restore(TOK_A, backup);
      assert.strictEqual(r.status, 400, field + ' ' + JSON.stringify(r.body));
      assert.strictEqual(errOf(r).code, 'backup_foreign_link');
    }

    // (c) a payment recorded against B's invoice
    backup = await exportOf(TOK_A);
    backup.payments[0].invoice_id = ids.B.invoice;
    r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 400);
    assert.strictEqual(errOf(r).code, 'backup_foreign_link');

    // Every one rolled back whole: A's data is as it was, and so is B's.
    assert.deepStrictEqual(await snapshot(ADMIN_A), before);
    assert.deepStrictEqual(await snapshot(ADMIN_B), beforeB);
  });

  test('C6 created_by naming another company is cleared, not kept', async () => {
    const backup = await exportOf(TOK_A);
    backup.products[0].created_by = ADMIN_B;
    const r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.authorsCleared, 1);
    const { rows } = await db.query('SELECT created_by FROM products WHERE user_id = $1', [ADMIN_A]);
    assert.strictEqual(rows[0].created_by, null);
    const { rows: kept } = await db.query('SELECT created_by FROM customers WHERE user_id = $1', [ADMIN_A]);
    assert.strictEqual(kept[0].created_by, EMP_USER, "an employee's attribution survives");
  });

  test('C7 an employee cannot restore, even with every permission granted', async () => {
    const before = await snapshot(ADMIN_A);
    const backup = await exportOf(TOK_A);
    const r = await restore(TOK_E, backup);
    assert.strictEqual(r.status, 403);
    assert.strictEqual(errOf(r).code, 'admin_only');
    assert.deepStrictEqual(await snapshot(ADMIN_A), before);
  });

  test("C8 B cannot restore A's exported file: A's record ids are refused and A's data is untouched", async () => {
    const beforeA = await snapshot(ADMIN_A);
    const backupOfA = await exportOf(TOK_A);
    const r = await restore(TOK_B, backupOfA);
    // A's ids are A's: B may not re-create them.
    assert.strictEqual(r.status, 409, JSON.stringify(r.body));
    assert.strictEqual(errOf(r).code, 'backup_foreign_records');
    assert.deepStrictEqual(await snapshot(ADMIN_A), beforeA);
    const exportB = await exportOf(TOK_B);
    assert.strictEqual(exportB.customers.length, 1);
    assert.strictEqual(exportB.customers[0].name, 'Customer B');
  });

  test('C9 an older backup without some tables or newer columns still restores', async () => {
    const backup = await exportOf(TOK_A);
    delete backup.payments;
    delete backup.import_mappings;
    for (const row of backup.products) { delete row.gst_overrides; delete row.supply_bundle; delete row.cess_rate; }
    const r = await restore(TOK_A, backup);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const { rows } = await db.query('SELECT supply_bundle FROM products WHERE user_id = $1', [ADMIN_A]);
    assert.strictEqual(rows[0].supply_bundle, 'none', 'a missing column takes its default');
  });

  test('C teardown', async () => {
    if (server) server.kill();
    if (db) {
      await db.query('TRUNCATE users CASCADE');
      await db.end();
    }
  });
};
