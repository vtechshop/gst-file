// Recording payments against a purchase, through the real HTTP surface and
// a real database — the three guarantees server/src/routes/payments.js is
// responsible for, tested the only way they can be: by racing it, retrying
// it, and breaking it halfway through.
//
//   THE HEADER IS LOCKED     BA1-BA3 fire two requests at one purchase, each
//                            affordable on its own and not together. Without
//                            SELECT ... FOR UPDATE both read the same
//                            balance, both find room, and both insert.
//   ALL OR NOTHING           BA6 makes the THIRD entry of a submission fail
//                            at INSERT time (a temporary CHECK on the table,
//                            dropped again afterwards) and proves the first
//                            two did not survive it.
//   A RETRY IS NOT A SECOND
//   PAYMENT                  BA4/BA5/BA12 retry a token with the same body
//                            and with a different one.
//
// Plus what must stay true of data that already exists: a payment recorded
// before bank accounts existed (bank_account_id and client_token both NULL)
// is still valid, still counted, and still readable (BA9), an account that
// has been paid from cannot be deleted or quietly dropped from history
// (BA8), and the generic CRUD router cannot write the ledger at all (BA10).
//
// Skipped unless STOCK_TEST_DATABASE_URL names a DISPOSABLE database. It
// must never be gst_invoicing: the setup below TRUNCATEs users CASCADE,
// which in this schema cascades to every tenant table.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const SCRATCH = process.env.STOCK_TEST_DATABASE_URL;
if (!SCRATCH) {
  test('payments / bank accounts API (skipped)', { skip: 'STOCK_TEST_DATABASE_URL is not set' }, () => {});
  return;
}
if (/gst_invoicing/.test(SCRATCH)) {
  throw new Error('refusing to run: STOCK_TEST_DATABASE_URL points at gst_invoicing, '
    + 'and this suite TRUNCATEs users CASCADE');
}
process.env.DATABASE_URL = SCRATCH;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'bank-accounts-test-secret';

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
let SBI, HDFC, CLOSED, OTHERS_ACCOUNT;
const tok = id => jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: '1h' });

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

// The server's error envelope is { error: { message, code, requestId } },
// so a failure is read for its message rather than stringified.
const msg = (r) => ((r.body && r.body.error && r.body.error.message) || '');

// A purchase of its own for each case, so one test's ledger can never be
// another's starting point.
let purchaseSeq = 0;
async function newPurchase(total, { user = USER } = {}) {
  purchaseSeq += 1;
  const { rows } = await db.query(
    `INSERT INTO purchases (user_id,vendor_id,vendor_name,purchase_number,purchase_date,
       taxable_amount,gst_percentage,gst_amount,total_amount,supply_type,payment_status,amount_paid)
     VALUES ($1,$2,'Acme Traders',$3,'2026-11-10',$4,18,0,$4,'intrastate','unpaid',0) RETURNING id`,
    [user, user === USER ? VENDOR : null, 'PUR-' + purchaseSeq, total]
  );
  return rows[0].id;
}

async function ledger(purchaseId) {
  const { rows } = await db.query(
    `SELECT amount::float8 AS amount, method, bank_account_id, client_token, client_seq,
            to_char(payment_date,'YYYY-MM-DD') AS date, note, reference_number,
            cheque_number, to_char(cheque_date,'YYYY-MM-DD') AS cheque_date,
            cheque_status, cheque_status_at, cheque_status_by
       FROM payments WHERE invoice_id = $1 AND invoice_type = 'purchase'
      ORDER BY client_seq NULLS FIRST, created_at`, [purchaseId]);
  return rows;
}
async function header(purchaseId) {
  const { rows } = await db.query(
    'SELECT payment_status, amount_paid::float8 AS amount_paid FROM purchases WHERE id = $1', [purchaseId]);
  return rows[0];
}
const sum = rows => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;

const uuid = () => require('crypto').randomUUID();

test.before(async () => {
  db = new Client({ connectionString: SCRATCH });
  await db.connect();

  // This suite is meaningless against a schema that predates the feature,
  // and a confusing pile of 500s is a worse answer than saying so.
  const { rows: cols } = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'payments' AND column_name IN ('bank_account_id','client_token','client_seq')`);
  const { rows: chq } = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'payments'
        AND column_name IN ('cheque_number','cheque_date','cheque_status','cheque_status_at','cheque_status_by')`);
  const { rows: tbl } = await db.query(
    `SELECT to_regclass('bank_accounts') AS t`);
  if (cols.length !== 3 || !tbl[0].t) {
    throw new Error('the scratch database has not had db/migrations/migration_bank_accounts.sql applied');
  }
  if (chq.length !== 5) {
    throw new Error('the scratch database has not had db/migrations/migration_cheque_tracking.sql applied '
      + '(found ' + chq.length + ' of 5 cheque columns)');
  }

  await db.query('TRUNCATE users CASCADE');

  USER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('bank@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Bank Scratch Co')`, [USER]);
  TOKEN = tok(USER);

  OTHER = (await db.query(
    `INSERT INTO users (email,password_hash) VALUES ('bank-other@scratch.test','x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO profiles (id,name) VALUES ($1,'Other Co')`, [OTHER]);
  OTHER_TOKEN = tok(OTHER);

  VENDOR = (await db.query(
    `INSERT INTO vendors (user_id,name,phone,state) VALUES ($1,'Acme Traders','9000000001','Tamil Nadu') RETURNING id`,
    [USER])).rows[0].id;

  const account = async (user, nickname, number, active) => (await db.query(
    `INSERT INTO bank_accounts (user_id,nickname,bank_name,account_holder,account_number,ifsc,branch,is_active)
     VALUES ($1,$2,'State Bank of India','Bank Scratch Co',$3,'SBIN0001234','Main',$4) RETURNING id`,
    [user, nickname, number, active])).rows[0].id;

  SBI = await account(USER, 'SBI Current', '123456789012', true);
  HDFC = await account(USER, 'HDFC OD', '998877665544', true);
  CLOSED = await account(USER, 'Closed Account', '555566667777', false);
  OTHERS_ACCOUNT = await account(OTHER, 'Their SBI', '111122223333', true);

  const port = await freePort();
  server = await startServer(port);
  base = 'http://127.0.0.1:' + port;
});

test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

// ══════════════════════════════════════════════════════════════════════
//  The header lock: two requests, one balance
// ══════════════════════════════════════════════════════════════════════
//
// Each request below asks for an amount that IS affordable against the
// purchase's balance on its own. Together they are not. Exactly one may
// succeed; the other must be refused, and the ledger must end on the total
// rather than on twice it.

async function raceTwo(reqA, reqB) {
  const [a, b] = await Promise.all([reqA, reqB]);
  const codes = [a.status, b.status].sort();
  return { a, b, codes };
}

test('BA1 concurrent record vs record cannot both pay the same balance', async () => {
  const id = await newPurchase(25000);
  const { codes } = await raceTwo(
    api('POST', `/api/payments/purchase/${id}/record`, { body: { amount: 20000, method: 'cash', date: '2026-11-10' } }),
    api('POST', `/api/payments/purchase/${id}/record`, { body: { amount: 20000, method: 'cash', date: '2026-11-10' } })
  );
  assert.deepStrictEqual(codes, [200, 400], 'one recorded, one refused');
  const rows = await ledger(id);
  assert.strictEqual(rows.length, 1, 'exactly one payment on the ledger');
  assert.strictEqual(sum(rows), 20000);
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 20000 });
});

test('BA2 concurrent record-many vs record-many cannot both pay the same balance', async () => {
  const id = await newPurchase(25000);
  const three = (n) => ({
    client_token: uuid(),
    entries: [
      { amount: n, method: 'cash', date: '2026-11-10' },
      { amount: n, method: 'bank_transfer', date: '2026-11-10', bank_account_id: SBI },
      { amount: n, method: 'upi', date: '2026-11-10' }
    ]
  });
  const { codes } = await raceTwo(
    api('POST', `/api/payments/purchase/${id}/record-many`, { body: three(5000) }),
    api('POST', `/api/payments/purchase/${id}/record-many`, { body: three(5000) })
  );
  assert.deepStrictEqual(codes, [200, 400]);
  const rows = await ledger(id);
  assert.strictEqual(rows.length, 3, 'one submission landed whole; the other not at all');
  assert.strictEqual(sum(rows), 15000);
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 15000 });
});

test('BA3 concurrent record vs record-many serialise against the same purchase', async () => {
  const id = await newPurchase(10000);
  const { codes } = await raceTwo(
    api('POST', `/api/payments/purchase/${id}/record`, { body: { amount: 8000, method: 'cash', date: '2026-11-10' } }),
    api('POST', `/api/payments/purchase/${id}/record-many`, {
      body: { entries: [
        { amount: 4000, method: 'cash', date: '2026-11-10' },
        { amount: 4000, method: 'cheque', date: '2026-11-10', reference_number: 'CHQ-1' }
      ] }
    })
  );
  assert.deepStrictEqual(codes, [200, 400]);
  const rows = await ledger(id);
  assert.ok(rows.length === 1 || rows.length === 2, 'whichever won, it landed whole');
  assert.ok(sum(rows) <= 10000 + 0.005, 'and the purchase was never over-paid');
  assert.strictEqual((await header(id)).amount_paid, sum(rows), 'the header agrees with the ledger');
});

// ══════════════════════════════════════════════════════════════════════
//  A retry is not a second payment
// ══════════════════════════════════════════════════════════════════════

test('BA4 the same token with the same contents files the payment once', async () => {
  const id = await newPurchase(25000);
  const token = uuid();
  const body = {
    client_token: token,
    entries: [
      { amount: 5000, method: 'cash', date: '2026-11-10' },
      { amount: 10000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: SBI },
      { amount: 5000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: HDFC }
    ]
  };
  const first = await api('POST', `/api/payments/purchase/${id}/record-many`, { body });
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));
  assert.strictEqual(first.body.entries_recorded, 3);
  assert.strictEqual(first.body.paid, 20000);

  // The retry a dropped response would cause.
  const retry = await api('POST', `/api/payments/purchase/${id}/record-many`, { body });
  assert.strictEqual(retry.status, 200, 'a retry is not an error');
  assert.strictEqual(retry.body.idempotent_replay, true);
  assert.strictEqual(retry.body.entries_recorded, 0, 'and writes nothing');
  assert.strictEqual(retry.body.paid, 20000, 'while still reporting the real state');

  const rows = await ledger(id);
  assert.strictEqual(rows.length, 3, 'three payments, not six');
  assert.deepStrictEqual(rows.map(r => [r.amount, r.method, r.bank_account_id]), [
    [5000, 'cash', null], [10000, 'bank_transfer', SBI], [5000, 'bank_transfer', HDFC]
  ]);
  assert.deepStrictEqual(rows.map(r => r.client_seq), [0, 1, 2], 'each entry keeps its position');
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 20000 });
});

test('BA5 the same token with DIFFERENT contents is refused, not ignored', async () => {
  const id = await newPurchase(25000);
  const token = uuid();
  const first = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { client_token: token, amount: 5000, method: 'cash', date: '2026-11-10' } });
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));

  for (const [what, body] of [
    ['a different amount', { client_token: token, amount: 6000, method: 'cash', date: '2026-11-10' }],
    ['a different method', { client_token: token, amount: 5000, method: 'upi', date: '2026-11-10' }],
    ['a different date', { client_token: token, amount: 5000, method: 'cash', date: '2026-11-11' }],
    ['an added account', { client_token: token, amount: 5000, method: 'upi', date: '2026-11-10', bank_account_id: SBI }]
  ]) {
    const again = await api('POST', `/api/payments/purchase/${id}/record`, { body });
    assert.strictEqual(again.status, 409, what + ' must conflict: ' + JSON.stringify(again.body));
  }

  const rows = await ledger(id);
  assert.strictEqual(rows.length, 1, 'nothing was added by any of the refusals');
  assert.strictEqual((await header(id)).amount_paid, 5000);
});

test('BA6 a submission whose THIRD entry fails leaves no first and second', async () => {
  const id = await newPurchase(25000);
  // A payment that the DATABASE refuses, so the failure happens after the
  // first two rows have been inserted — which is the only way to tell a
  // real transaction from three separate writes. Dropped again below
  // whatever happens, so no other test sees it.
  await db.query(`ALTER TABLE payments ADD CONSTRAINT tmp_reject_boom CHECK (note <> 'BOOM')`);
  try {
    const r = await api('POST', `/api/payments/purchase/${id}/record-many`, {
      body: { client_token: uuid(), entries: [
        { amount: 5000, method: 'cash', date: '2026-11-10', note: 'first' },
        { amount: 5000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: SBI, note: 'second' },
        { amount: 5000, method: 'cash', date: '2026-11-10', note: 'BOOM' }
      ] }
    });
    assert.ok(r.status >= 400, 'the submission fails: ' + JSON.stringify(r.body));
    assert.deepStrictEqual(await ledger(id), [], 'and not one of the three entries survived');
    assert.deepStrictEqual(await header(id), { payment_status: 'unpaid', amount_paid: 0 },
      'the status was never moved by the entries that briefly existed');
  } finally {
    await db.query('ALTER TABLE payments DROP CONSTRAINT tmp_reject_boom');
  }
  // The same submission, now that nothing refuses it, goes in whole.
  const ok = await api('POST', `/api/payments/purchase/${id}/record-many`, {
    body: { client_token: uuid(), entries: [
      { amount: 5000, method: 'cash', date: '2026-11-10', note: 'first' },
      { amount: 5000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: SBI, note: 'second' },
      { amount: 5000, method: 'cash', date: '2026-11-10', note: 'third' }
    ] }
  });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.strictEqual((await ledger(id)).length, 3);
});

test('BA7 a submission that exceeds the balance as a WHOLE records none of it', async () => {
  const id = await newPurchase(10000);
  const r = await api('POST', `/api/payments/purchase/${id}/record-many`, {
    body: { entries: [
      { amount: 4000, method: 'cash', date: '2026-11-10' },
      { amount: 4000, method: 'cash', date: '2026-11-10' },
      { amount: 4000, method: 'cash', date: '2026-11-10' }
    ] }
  });
  assert.strictEqual(r.status, 400, 'three affordable payments that together are not');
  assert.match(msg(r), /outstanding balance/i);
  assert.deepStrictEqual(await ledger(id), []);
  assert.deepStrictEqual(await header(id), { payment_status: 'unpaid', amount_paid: 0 });
});

// ══════════════════════════════════════════════════════════════════════
//  Whose account, and whether it is still open
// ══════════════════════════════════════════════════════════════════════

test('BA8 another tenant\'s bank account is not available, and nothing is written', async () => {
  const id = await newPurchase(10000);
  const r = await api('POST', `/api/payments/purchase/${id}/record-many`, {
    body: { entries: [
      { amount: 1000, method: 'cash', date: '2026-11-10' },
      { amount: 1000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: OTHERS_ACCOUNT }
    ] }
  });
  assert.strictEqual(r.status, 400);
  assert.match(msg(r), /not one of yours/i);
  assert.deepStrictEqual(await ledger(id), [], 'the cash entry beside it did not land either');

  // And an id that does not exist anywhere reads the same, so the reply
  // cannot be used to find out whose accounts exist.
  const missing = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 1000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: uuid() } });
  assert.strictEqual(missing.status, 400);
  assert.match(msg(missing), /not one of yours/i);
});

test('BA9 an INACTIVE account takes no new payments, and keeps the ones it has', async () => {
  const id = await newPurchase(10000);
  // It was active when this payment was made.
  await db.query(
    `UPDATE bank_accounts SET is_active = true WHERE id = $1`, [CLOSED]);
  const made = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 4000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: CLOSED } });
  assert.strictEqual(made.status, 200, JSON.stringify(made.body));

  // Then the account is closed.
  await db.query(`UPDATE bank_accounts SET is_active = false WHERE id = $1`, [CLOSED]);

  const refused = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 1000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: CLOSED } });
  assert.strictEqual(refused.status, 400, 'no NEW payment may name it');
  assert.match(msg(refused), /no longer active/i);

  // The payment it already carries is untouched, and still counted.
  const rows = await ledger(id);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].bank_account_id, CLOSED, 'history keeps naming the account');
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 4000 });

  // And it cannot be deleted out from under that payment. This is the
  // foreign key (ON DELETE RESTRICT), not a convention the UI observes.
  await assert.rejects(
    () => db.query('DELETE FROM bank_accounts WHERE id = $1', [CLOSED]),
    /violates foreign key constraint/,
    'an account with payments against it cannot be deleted');
});

test('BA10 cash may not name an account, and a transfer must', async () => {
  const id = await newPurchase(10000);
  const cash = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 1000, method: 'cash', date: '2026-11-10', bank_account_id: SBI } });
  assert.strictEqual(cash.status, 400);
  assert.match(msg(cash), /cash payment does not come from a bank account/i);

  const transfer = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 1000, method: 'bank_transfer', date: '2026-11-10' } });
  assert.strictEqual(transfer.status, 400);
  assert.match(msg(transfer), /which bank account/i);

  // A cheque must name one too, as of cheque tracking, AND carry a number
  // and a date. It used to sit in the loop below as a "may name one"
  // method; it is now as strict as a transfer, which is the approved rule.
  const chequeNoAccount = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 100, method: 'cheque', date: '2026-11-10',
      cheque_number: 'C-1', cheque_date: '2026-11-10' } });
  assert.strictEqual(chequeNoAccount.status, 400, 'a cheque must name its account');
  assert.match(msg(chequeNoAccount), /bank account the cheque is drawn on/i);

  // The three methods in between may name one, or not.
  for (const method of ['upi', 'card', 'other']) {
    const withAccount = await api('POST', `/api/payments/purchase/${id}/record`,
      { body: { amount: 100, method, date: '2026-11-10', bank_account_id: SBI } });
    assert.strictEqual(withAccount.status, 200, method + ' with an account: ' + JSON.stringify(withAccount.body));
    const without = await api('POST', `/api/payments/purchase/${id}/record`,
      { body: { amount: 100, method, date: '2026-11-10' } });
    assert.strictEqual(without.status, 200, method + ' without one: ' + JSON.stringify(without.body));
  }
  // A complete cheque is accepted, with all three parts.
  const goodCheque = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 100, method: 'cheque', date: '2026-11-10', bank_account_id: SBI,
      cheque_number: 'C-2', cheque_date: '2026-11-12' } });
  assert.strictEqual(goodCheque.status, 200, 'a complete cheque: ' + JSON.stringify(goodCheque.body));
  assert.deepStrictEqual(await ledger(id).then(r => r.length), 7,
    'six for the three loose methods, plus the one complete cheque');
});

// ══════════════════════════════════════════════════════════════════════
//  What already exists
// ══════════════════════════════════════════════════════════════════════

test('BA11 a payment recorded before bank accounts existed is still valid and still counted', async () => {
  const id = await newPurchase(10000);
  // The shape every historical row is in: no account, no token.
  await db.query(
    `INSERT INTO payments (user_id,invoice_id,invoice_type,amount,method,payment_date,note)
     VALUES ($1,$2,'purchase',3000,'cash','2026-01-05','paid before this feature existed')`,
    [USER, id]);

  // A new payment recomputes over BOTH.
  const r = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 7000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: HDFC } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(await header(id), { payment_status: 'paid', amount_paid: 10000 },
    'the old payment counts towards Paid in Full');

  const rows = await ledger(id);
  assert.strictEqual(rows.length, 2);
  const old = rows.find(x => x.amount === 3000);
  assert.strictEqual(old.bank_account_id, null, 'and is left exactly as it was');
  assert.strictEqual(old.client_token, null);

  // Removing the NEW one leaves the old one, and the status follows.
  const { rows: ids } = await db.query(
    `SELECT id FROM payments WHERE invoice_id = $1 AND amount = 7000`, [id]);
  const del = await api('POST', `/api/payments/purchase/${id}/${ids[0].id}/delete`);
  assert.strictEqual(del.status, 200, JSON.stringify(del.body));
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 3000 });
});

test('BA12 the ledger is readable through the generic route but not writable', async () => {
  const id = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 2000, method: 'bank_transfer', date: '2026-11-10', bank_account_id: SBI } });

  // eq_<column>, which is how the generic router takes a filter.
  const list = await api('GET', `/api/payments?eq_invoice_id=${id}&eq_invoice_type=purchase`);
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.body.length, 1, 'reading still works');
  assert.strictEqual(list.body[0].bank_account_id, SBI, 'and says which account it came from');
  // Which account, never the account number: the ledger names the account
  // by id and nothing in a payment row carries the digits.
  assert.strictEqual(JSON.stringify(list.body).includes('123456789012'), false,
    'no account number is exposed by the payment history');

  // Writes are closed, so nothing can bypass the transactional endpoints.
  const insert = await api('POST', '/api/payments',
    { body: { invoice_id: id, invoice_type: 'purchase', amount: 999, method: 'cash', payment_date: '2026-11-10' } });
  assert.strictEqual(insert.status, 405, JSON.stringify(insert.body));
  // The generic router updates and deletes by filter on the collection
  // itself (PATCH/DELETE /api/payments?eq_id=...), not by a path id.
  const patch = await api('PATCH', `/api/payments?eq_id=${id}`, { body: { amount: 1 } });
  assert.strictEqual(patch.status, 405, JSON.stringify(patch.body));
  const remove = await api('DELETE', `/api/payments?eq_id=${id}`);
  assert.strictEqual(remove.status, 405, JSON.stringify(remove.body));

  // The amounts are untouched by all three refusals.
  assert.strictEqual(sum(await ledger(id)), 2000);
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 2000 });
});

test('BA13 bank accounts are per tenant, both to read and to pay from', async () => {
  const mine = await api('GET', '/api/bank_accounts');
  assert.strictEqual(mine.status, 200);
  const nicknames = mine.body.map(a => a.nickname).sort();
  assert.deepStrictEqual(nicknames, ['Closed Account', 'HDFC OD', 'SBI Current'],
    'my accounts, and only mine');

  const theirs = await api('GET', '/api/bank_accounts', { token: OTHER_TOKEN });
  assert.strictEqual(theirs.status, 200);
  assert.deepStrictEqual(theirs.body.map(a => a.nickname), ['Their SBI']);

  // A nickname is unique per tenant, not globally: the other tenant may
  // have an account named the same as mine.
  const clash = await db.query(
    `INSERT INTO bank_accounts (user_id,nickname,bank_name,account_number)
     VALUES ($1,'SBI Current','State Bank of India','000000000000') RETURNING id`, [OTHER]);
  assert.ok(clash.rows[0].id);
  // ...but not twice within one tenant.
  await assert.rejects(
    () => db.query(
      `INSERT INTO bank_accounts (user_id,nickname,bank_name,account_number)
       VALUES ($1,' sbi current ','State Bank of India','000000000001')`, [USER]),
    /duplicate key value|unique constraint/i,
    'the same nickname, differently spaced and cased, is still the same nickname');
});

test('BA14 a submission is bounded, and an empty one records nothing', async () => {
  const id = await newPurchase(1000000);
  const many = {
    entries: Array.from({ length: 51 }, () => ({ amount: 1, method: 'cash', date: '2026-11-10' }))
  };
  const tooMany = await api('POST', `/api/payments/purchase/${id}/record-many`, { body: many });
  assert.strictEqual(tooMany.status, 400);
  assert.match(msg(tooMany), /at most 50/i);

  const none = await api('POST', `/api/payments/purchase/${id}/record-many`, { body: { entries: [] } });
  assert.strictEqual(none.status, 400);
  assert.deepStrictEqual(await ledger(id), []);

  // 50 is allowed, and lands as one submission.
  const fifty = await api('POST', `/api/payments/purchase/${id}/record-many`, {
    body: { entries: Array.from({ length: 50 }, () => ({ amount: 1, method: 'cash', date: '2026-11-10' })) }
  });
  assert.strictEqual(fifty.status, 200, JSON.stringify(fifty.body));
  assert.strictEqual((await ledger(id)).length, 50);
});

test('BA15 a payment can only be recorded against your own purchase', async () => {
  const theirs = await newPurchase(5000, { user: OTHER });
  const r = await api('POST', `/api/payments/purchase/${theirs}/record`,
    { body: { amount: 100, method: 'cash', date: '2026-11-10' } });
  assert.strictEqual(r.status, 404, 'not 403 — the purchase simply is not there for this token');
  assert.deepStrictEqual(await ledger(theirs), []);
});

// ── BA16-BA17  a token belongs to ONE document ──────────────────────
//
// The idempotency lookup is scoped to (user, token, document). Scoped only
// to (user, token) it was wider than a replay actually is: the same token
// sent against a DIFFERENT purchase with identical amount/method/date read
// as "the same submission arriving again", so the endpoint answered 200,
// reported the OTHER document's state as settled, and wrote nothing. A
// client that trusted that answer would record a payment that does not
// exist. Refusing is the only safe answer; the unique index is what gives it.
test('BA16 a token reused on a different purchase is refused, not replayed', async () => {
  const first = await newPurchase(9000);
  const second = await newPurchase(9000);
  const token = uuid();
  // Byte-for-byte identical bodies, so the fingerprints match exactly and
  // only the document in the URL differs.
  const body = { client_token: token, entries: [{ amount: 4000, method: 'cash', date: '2026-11-12' }] };

  const a = await api('POST', `/api/payments/purchase/${first}/record-many`, { body });
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  assert.strictEqual(a.body.entries_recorded, 1);

  const b = await api('POST', `/api/payments/purchase/${second}/record-many`, { body });
  assert.strictEqual(b.status, 409, 'the second document must not accept a spent token');
  assert.match(msg(b), /already been used/i);
  assert.notStrictEqual(b.body && b.body.idempotent_replay, true,
    'and it must never be reported as a replay');

  // Neither ledger was damaged: the first still holds its one payment, the
  // second holds nothing, and neither balance moved by accident.
  assert.strictEqual((await ledger(first)).length, 1);
  assert.deepStrictEqual(await ledger(second), []);
  assert.strictEqual((await header(first)).amount_paid, 4000);
  assert.strictEqual((await header(second)).amount_paid, 0);
  assert.strictEqual((await header(second)).payment_status, 'unpaid');
});

test('BA17 a replay is still a replay on the document it belongs to', async () => {
  // The other half of BA16: narrowing the lookup must not have broken the
  // case it exists for.
  const id = await newPurchase(7000);
  const token = uuid();
  const body = { client_token: token, entries: [{ amount: 2500, method: 'cash', date: '2026-11-12' }] };

  const a = await api('POST', `/api/payments/purchase/${id}/record-many`, { body });
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  const b = await api('POST', `/api/payments/purchase/${id}/record-many`, { body });
  assert.strictEqual(b.status, 200, 'the same token on the same document is a retry');
  assert.strictEqual(b.body.idempotent_replay, true);
  assert.strictEqual(b.body.entries_recorded, 0);
  assert.strictEqual(b.body.paid, 2500, 'and reports the real state');
  assert.strictEqual((await ledger(id)).length, 1, 'one payment, not two');
});

// ══════════════════════════════════════════════════════════════════════
//  An employee working in their employer's books
// ══════════════════════════════════════════════════════════════════════
//
// Three identities meet on every one of these requests, and the whole
// group exists because conflating two of them was a real defect: the
// router read req.userId as the tenant key, and its own
// `router.use(requireAuth)` had already reset that to the CALLER, undoing
// app.js's actAsAccountOwner substitution. An employee granted Payments
// could therefore record NOTHING — not a transfer, not even cash — and the
// failure arrived as 404 "Record not found." on their employer's own
// purchase. An Admin never saw it, because for an Admin the owner and the
// caller are one id, which is why it survived this long.
//
// So each test below pins down which identity decides what:
//   permission   the employee (enforceModuleAccess, before any
//                substitution — BA22, BA23, BA27)
//   ownership    the employer (BA19, BA20, BA24)
//   authorship   the employee (BA19, BA20)

// Made through the real endpoints, so the rows land exactly as the
// application makes them: a users row carrying an employee_code, an
// employee_accounts row naming its owner, and a permissions map. The
// temporary password is cleared in the database rather than spent through
// /auth/change-password, which is rate-limited — doing it over HTTP would
// make the ORDER of the tests in this file decide whether they pass.
async function makeEmployee(fullName, mobile, permissions) {
  const made = await api('POST', '/api/employees', { body: { full_name: fullName, mobile } });
  assert.strictEqual(made.status, 201, 'employee create: ' + JSON.stringify(made.body));
  const code = made.body.employee.employee_code;
  await db.query(
    'UPDATE users SET must_change_password = false WHERE upper(employee_code) = upper($1)', [code]);
  if (permissions) {
    const granted = await api('PATCH', '/api/employees/' + made.body.employee.id, { body: { permissions } });
    assert.strictEqual(granted.status, 200, 'grant: ' + JSON.stringify(granted.body));
  }
  // Read AFTER the grant: changing an employee's access bumps
  // session_epoch, and a token minted under the old one is refused.
  const { rows } = await db.query(
    'SELECT id, session_epoch FROM users WHERE upper(employee_code) = upper($1)', [code]);
  return {
    id: made.body.employee.id,
    userId: rows[0].id,
    token: jwt.sign({ sub: rows[0].id, epoch: rows[0].session_epoch || 0 },
      process.env.JWT_SECRET, { expiresIn: '1h' })
  };
}

let EMP_PAY, EMP_NONE, EMP_REMOVE;
async function employees() {
  if (EMP_PAY) return;
  EMP_NONE = await makeEmployee('No Permissions At All', '9000000011', null);
  EMP_PAY = await makeEmployee('Payments Only', '9000000012',
    { payments: ['view', 'create'], purchases: ['view', 'create'] });
  EMP_REMOVE = await makeEmployee('Payments And Removal', '9000000013',
    { payments: ['view', 'create', 'delete'], purchases: ['view', 'create'] });
}

async function authorOf(purchaseId) {
  const { rows } = await db.query(
    'SELECT user_id, created_by FROM payments WHERE invoice_id = $1 ORDER BY created_at', [purchaseId]);
  return rows;
}

test('BA18 an Admin records a payment: unchanged, and owned and authored by them', async () => {
  const id = await newPurchase(5000);
  const r = await api('POST', `/api/payments/purchase/${id}/record`,
    { body: { amount: 2000, method: 'cash', date: '2026-11-12' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const rows = await authorOf(id);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].user_id, USER);
  assert.strictEqual(rows[0].created_by, USER, 'for an Admin the owner and the author are one person');
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 2000 });
});

test('BA19 an employee granted Payments records CASH into their employer\'s books', async () => {
  await employees();
  const id = await newPurchase(9000);
  const r = await api('POST', `/api/payments/purchase/${id}/record`,
    { token: EMP_PAY.token, body: { amount: 3000, method: 'cash', date: '2026-11-12' } });
  // The defect's signature was 404 here, on a purchase that plainly exists.
  assert.notStrictEqual(r.status, 404, 'the employer\'s purchase must be visible to their employee');
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));

  const rows = await authorOf(id);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].user_id, USER, 'the money is filed in the employer\'s books');
  assert.strictEqual(rows[0].created_by, EMP_PAY.userId, 'and attributed to the employee who recorded it');
  assert.notStrictEqual(rows[0].user_id, EMP_PAY.userId, 'never in the employee\'s own tenant');
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 3000 });
});

test('BA20 an employee records a BANK TRANSFER from an active account of their employer', async () => {
  await employees();
  const id = await newPurchase(9000);
  const r = await api('POST', `/api/payments/purchase/${id}/record`, {
    token: EMP_PAY.token,
    body: { amount: 4000, method: 'bank_transfer', date: '2026-11-12',
      bank_account_id: SBI, reference_number: 'NEFT-EMP-1' }
  });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const rows = await ledger(id);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].bank_account_id, SBI, 'against the account that was chosen');
  assert.strictEqual(rows[0].reference_number, 'NEFT-EMP-1');
  assert.strictEqual((await authorOf(id))[0].created_by, EMP_PAY.userId);

  // An inactive account is no more available to an employee than to an
  // Admin: the picker is not the thing that enforces this.
  const closed = await api('POST', `/api/payments/purchase/${id}/record`, {
    token: EMP_PAY.token,
    body: { amount: 100, method: 'bank_transfer', date: '2026-11-12', bank_account_id: CLOSED }
  });
  assert.strictEqual(closed.status, 400, JSON.stringify(closed.body));
  assert.match(msg(closed), /no longer active/i);
  assert.strictEqual((await ledger(id)).length, 1, 'and nothing was written');
});

test('BA21 an employee granted Payments can READ the accounts a payment has to choose from', async () => {
  await employees();
  const list = await api('GET', '/api/bank_accounts', { token: EMP_PAY.token });
  assert.strictEqual(list.status, 200, 'the read exception must let the picker load: ' + JSON.stringify(list.body));
  const nicknames = list.body.map(r => r.nickname).sort();
  assert.deepStrictEqual(nicknames, ['Closed Account', 'HDFC OD', 'SBI Current'],
    'their employer\'s accounts, and only those');
  assert.strictEqual(list.body.some(r => r.nickname === 'Their SBI'), false,
    'another tenant\'s account is never offered');
  for (const row of list.body) {
    assert.strictEqual(row.user_id, USER, 'every row belongs to the employer');
  }
});

test('BA22 an employee WITHOUT Payments is refused with 403, not 404', async () => {
  await employees();
  const id = await newPurchase(5000);
  for (const [url, body] of [
    [`/api/payments/purchase/${id}/record`, { amount: 100, method: 'cash', date: '2026-11-12' }],
    [`/api/payments/purchase/${id}/record-many`,
      { client_token: uuid(), entries: [{ amount: 100, method: 'cash', date: '2026-11-12' }] }]
  ]) {
    const r = await api('POST', url, { token: EMP_NONE.token, body });
    // 403 and not 404 matters: the refusal has to come from permission,
    // not from the row being invisible. Those are different bugs and the
    // fix above turned one into the other.
    assert.strictEqual(r.status, 403, url + ' -> ' + JSON.stringify(r.body));
    assert.strictEqual(r.body.error.code, 'permission_denied', JSON.stringify(r.body));
  }
  assert.deepStrictEqual(await ledger(id), [], 'nothing was written');
  assert.strictEqual((await header(id)).amount_paid, 0);

  // And they cannot read the accounts either: the exception is granted to
  // the Payments module, not to every employee.
  const list = await api('GET', '/api/bank_accounts', { token: EMP_NONE.token });
  assert.strictEqual(list.status, 403, JSON.stringify(list.body));
});

test('BA23 an employee granted Payments still cannot add, edit or deactivate an account', async () => {
  await employees();
  const before = (await db.query(
    'SELECT count(*)::int AS n FROM bank_accounts WHERE user_id = $1', [USER])).rows[0].n;

  const attempts = [
    ['POST', '/api/bank_accounts', { nickname: 'Smuggled In', bank_name: 'X',
      account_holder: 'X', account_number: '777766665555', ifsc: 'SBIN0001234' }],
    ['PATCH', `/api/bank_accounts?eq_id=${SBI}`, { nickname: 'Renamed By Employee' }],
    ['PATCH', `/api/bank_accounts?eq_id=${SBI}`, { is_active: false }],
    ['DELETE', `/api/bank_accounts?eq_id=${HDFC}`, undefined]
  ];
  for (const [method, url, body] of attempts) {
    const r = await api(method, url, { token: EMP_PAY.token, body });
    assert.strictEqual(r.status, 403, method + ' ' + url + ' -> ' + JSON.stringify(r.body));
  }

  const after = await db.query(
    'SELECT nickname, is_active FROM bank_accounts WHERE id = $1', [SBI]);
  assert.strictEqual(after.rows[0].nickname, 'SBI Current', 'the account was not renamed');
  assert.strictEqual(after.rows[0].is_active, true, 'and not deactivated');
  assert.strictEqual((await db.query(
    'SELECT count(*)::int AS n FROM bank_accounts WHERE user_id = $1', [USER])).rows[0].n, before,
  'no account was added or removed');
});

test('BA24 cross-account access is refused in both directions', async () => {
  await employees();
  const theirs = await newPurchase(8000, { user: OTHER });
  const ours = await newPurchase(8000);

  // Our employee reaching into the other tenant's document.
  const a = await api('POST', `/api/payments/purchase/${theirs}/record`, {
    token: EMP_PAY.token, body: { amount: 500, method: 'cash', date: '2026-11-12' } });
  assert.strictEqual(a.status, 404, JSON.stringify(a.body));

  // The other tenant's Admin reaching into ours.
  const b = await api('POST', `/api/payments/purchase/${ours}/record`, {
    token: OTHER_TOKEN, body: { amount: 500, method: 'cash', date: '2026-11-12' } });
  assert.strictEqual(b.status, 404, JSON.stringify(b.body));

  // Our employee paying our document out of the other tenant's account.
  // A missing account and another tenant's account answer the same way on
  // purpose, so the reply cannot confirm that an id exists elsewhere.
  const c = await api('POST', `/api/payments/purchase/${ours}/record`, {
    token: EMP_PAY.token,
    body: { amount: 500, method: 'bank_transfer', date: '2026-11-12', bank_account_id: OTHERS_ACCOUNT } });
  assert.strictEqual(c.status, 400, JSON.stringify(c.body));
  assert.match(msg(c), /not one of yours/i);

  assert.deepStrictEqual(await ledger(theirs), []);
  assert.deepStrictEqual(await ledger(ours), []);
});

test('BA25 idempotency still holds when an employee is the one retrying', async () => {
  await employees();
  const id = await newPurchase(10000);
  const token = uuid();
  const body = { client_token: token, entries: [
    { amount: 1500, method: 'cash', date: '2026-11-12' },
    { amount: 2500, method: 'bank_transfer', date: '2026-11-12', bank_account_id: HDFC }
  ] };

  const first = await api('POST', `/api/payments/purchase/${id}/record-many`,
    { token: EMP_PAY.token, body });
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));
  assert.strictEqual(first.body.entries_recorded, 2);

  const retry = await api('POST', `/api/payments/purchase/${id}/record-many`,
    { token: EMP_PAY.token, body });
  assert.strictEqual(retry.status, 200, JSON.stringify(retry.body));
  assert.strictEqual(retry.body.idempotent_replay, true, 'the same submission twice is one payment');
  assert.strictEqual(retry.body.entries_recorded, 0);

  // The same token carrying something else is a different submission
  // wearing a spent token, and is refused rather than quietly ignored.
  const different = await api('POST', `/api/payments/purchase/${id}/record-many`, {
    token: EMP_PAY.token,
    body: { client_token: token, entries: [{ amount: 9, method: 'cash', date: '2026-11-12' }] } });
  assert.strictEqual(different.status, 409, JSON.stringify(different.body));

  assert.strictEqual((await ledger(id)).length, 2, 'two payments, from three requests');
  assert.strictEqual(sum(await ledger(id)), 4000);
  assert.strictEqual((await header(id)).amount_paid, 4000);
  // Both rows are the employee's work, in the employer's books.
  for (const row of await authorOf(id)) {
    assert.strictEqual(row.user_id, USER);
    assert.strictEqual(row.created_by, EMP_PAY.userId);
  }
});

test('BA26 the header lock still holds when an employee races an Admin', async () => {
  await employees();
  const id = await newPurchase(25000);
  const { codes } = await raceTwo(
    api('POST', `/api/payments/purchase/${id}/record`,
      { body: { amount: 20000, method: 'cash', date: '2026-11-12' } }),
    api('POST', `/api/payments/purchase/${id}/record`,
      { token: EMP_PAY.token, body: { amount: 20000, method: 'cash', date: '2026-11-12' } })
  );
  // Both act on ONE tenant's balance, which is the point: the owner
  // substitution must not have given the employee a second, separate
  // ledger to pay out of.
  assert.deepStrictEqual(codes, [200, 400], 'one recorded, one refused');
  assert.strictEqual((await ledger(id)).length, 1, 'exactly one payment on the ledger');
  assert.deepStrictEqual(await header(id), { payment_status: 'partial', amount_paid: 20000 });
});

test('BA27 removing a payment needs the delete action, which POST does not imply', async () => {
  await employees();
  const id = await newPurchase(6000);
  const made = await api('POST', `/api/payments/purchase/${id}/record`,
    { token: EMP_PAY.token, body: { amount: 2000, method: 'cash', date: '2026-11-12' } });
  assert.strictEqual(made.status, 200, JSON.stringify(made.body));
  const paymentId = (await db.query(
    'SELECT id FROM payments WHERE invoice_id = $1', [id])).rows[0].id;

  // enforceModuleAccess derives the action from the HTTP method, and POST
  // means 'create'. This endpoint is a POST for transport reasons only, so
  // a view+create grant must not reach it.
  const refused = await api('POST', `/api/payments/purchase/${id}/${paymentId}/delete`,
    { token: EMP_PAY.token });
  assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
  assert.strictEqual(refused.body.error.code, 'permission_denied');
  assert.strictEqual((await ledger(id)).length, 1, 'the payment is still there');
  assert.strictEqual((await header(id)).amount_paid, 2000, 'and the balance did not move');

  // Granted the action by name, the same call goes through and the header
  // is recomputed from the ledger that is left.
  const allowed = await api('POST', `/api/payments/purchase/${id}/${paymentId}/delete`,
    { token: EMP_REMOVE.token });
  assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
  assert.deepStrictEqual(await ledger(id), []);
  assert.deepStrictEqual(await header(id), { payment_status: 'unpaid', amount_paid: 0 });
});

// ══════════════════════════════════════════════════════════════════════
//  Cheques
//
//  A cheque is a promise to pay, and the whole point of tracking its
//  status is that the promise and the payment are not the same event.
//  What has to hold, against a real database:
//
//    BA30-BA32  number, date and issuing account are mandatory
//    BA33       recording one does NOT move amount_paid
//    BA34       and clearing it does
//    BA35       bouncing it puts the debt back
//    BA36       bounced is terminal; cleared may still be bounced
//    BA37       pending still blocks further commitment
//    BA38       only an Admin moves a status
//    BA39       a cheque recorded before the feature is untouched and paid
//    BA40       the database refuses half a cheque even behind the API
//    BA41       two cheques under one token are not mistaken for a replay
//    BA42       another tenant cannot see or move a cheque
// ══════════════════════════════════════════════════════════════════════

const CHQ = (over) => ({
  amount: 1000, method: 'cheque', date: '2026-12-01',
  bank_account_id: SBI, cheque_number: 'CHQ-1001', cheque_date: '2026-12-15',
  ...over
});

test('BA30 a cheque with no number is refused', async () => {
  const p = await newPurchase(5000);
  const r = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ cheque_number: '' }) });
  assert.strictEqual(r.status, 400);
  assert.match(msg(r), /cheque number/i);
  assert.deepStrictEqual(await ledger(p), [], 'and nothing is written');
  assert.strictEqual((await header(p)).amount_paid, 0);
});

test('BA31 a cheque with no date, or a malformed one, is refused', async () => {
  const p = await newPurchase(5000);
  for (const bad of ['', '15-12-2026', '2026-13-01x']) {
    const r = await api('POST', `/api/payments/purchase/${p}/record`,
      { body: CHQ({ cheque_date: bad }) });
    assert.strictEqual(r.status, 400, 'refused: ' + JSON.stringify(bad));
    assert.match(msg(r), /cheque date/i);
  }
  assert.deepStrictEqual(await ledger(p), []);
});

test('BA32 a cheque must name the account it is drawn on', async () => {
  const p = await newPurchase(5000);
  const r = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ bank_account_id: undefined }) });
  assert.strictEqual(r.status, 400);
  assert.match(msg(r), /bank account/i);
  // An inactive account is refused for a new cheque, exactly as for a transfer.
  const closed = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ bank_account_id: CLOSED }) });
  assert.strictEqual(closed.status, 400);
  assert.match(msg(closed), /no longer active/i);
  // And another tenant's account is "not one of yours", not "not found".
  const theirs = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ bank_account_id: OTHERS_ACCOUNT }) });
  assert.strictEqual(theirs.status, 400);
  assert.match(msg(theirs), /not one of yours/i);
  assert.deepStrictEqual(await ledger(p), []);
});

test('BA33 recording a cheque does not move amount_paid', async () => {
  const p = await newPurchase(5000);
  const r = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ amount: 5000 }) });
  assert.strictEqual(r.status, 200);

  // The row is on the books, in full.
  const rows = await ledger(p);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].amount, 5000);
  assert.strictEqual(rows[0].cheque_number, 'CHQ-1001');
  assert.strictEqual(rows[0].cheque_date, '2026-12-15');
  assert.strictEqual(rows[0].cheque_status, 'pending', 'always pending on the way in');
  assert.strictEqual(rows[0].bank_account_id, SBI);
  assert.ok(rows[0].cheque_status_at, 'and stamped when it reached that status');
  assert.strictEqual(rows[0].cheque_status_by, USER);

  // But the money has not arrived, so the purchase is not paid.
  const h = await header(p);
  assert.strictEqual(h.amount_paid, 0, 'a pending cheque is not money');
  assert.strictEqual(h.payment_status, 'unpaid');
  assert.strictEqual(r.body.paid, 0);
  assert.strictEqual(r.body.pending, 5000, 'it is reported as pending instead');
  assert.strictEqual(r.body.uncommitted, 0, 'and the total is fully committed');
});

test('BA34 clearing a cheque is what makes it money', async () => {
  const p = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 5000 }) });
  const id = (await ledger(p))[0];
  const payId = (await db.query(
    `SELECT id FROM payments WHERE invoice_id = $1 ORDER BY created_at LIMIT 1`, [p])).rows[0].id;

  // Pinned BEFORE the transition as well as after. Asserting only the end
  // state cannot tell a cheque that CLEARED from one that was counted as
  // money the moment it was written — both leave amount_paid at 5000. The
  // change is the thing being tested, so both ends of it are recorded.
  const was = await header(p);
  assert.strictEqual(was.amount_paid, 0, 'nothing is paid while the cheque is pending');
  assert.strictEqual(was.payment_status, 'unpaid');

  const r = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { body: { status: 'cleared' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.changed, true);
  assert.strictEqual(r.body.previous_status, 'pending');

  const h = await header(p);
  assert.strictEqual(h.amount_paid, 5000);
  assert.strictEqual(h.payment_status, 'paid');
  assert.strictEqual(r.body.pending, 0);

  // Nothing but the status moved.
  const row = (await ledger(p))[0];
  assert.strictEqual(row.amount, 5000);
  assert.strictEqual(row.cheque_number, 'CHQ-1001');
  assert.strictEqual(row.cheque_date, '2026-12-15');
  assert.strictEqual(row.bank_account_id, SBI);
  assert.strictEqual(row.cheque_status, 'cleared');
  assert.ok(id.amount === row.amount, 'the amount is immutable');

  // Clicking Cleared again is not a second event.
  const again = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { body: { status: 'cleared' } });
  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.body.changed, false, 'idempotent by value');
  assert.strictEqual((await header(p)).amount_paid, 5000, 'and the balance did not double');
});

test('BA35 bouncing a cheque puts the debt back', async () => {
  const p = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 5000 }) });
  const payId = (await db.query(
    `SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p])).rows[0].id;

  await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`, { body: { status: 'cleared' } });
  assert.strictEqual((await header(p)).payment_status, 'paid');

  // The bank returns it.
  const r = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { body: { status: 'bounced' } });
  assert.strictEqual(r.status, 200);
  const h = await header(p);
  assert.strictEqual(h.amount_paid, 0, 'money that came back is not paid');
  assert.strictEqual(h.payment_status, 'unpaid', 'and the purchase owes it again');
  assert.strictEqual(r.body.pending, 0, 'a bounced cheque is not pending either');
  assert.strictEqual(r.body.uncommitted, 5000, 'so the full total may be paid again');

  // The row survives, bounce and all — the history is the point.
  const row = (await ledger(p))[0];
  assert.strictEqual(row.cheque_status, 'bounced');
  assert.strictEqual(row.cheque_number, 'CHQ-1001');
});

test('BA36 bounced is terminal, and the refusal says what to do instead', async () => {
  const p = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 2000 }) });
  const payId = (await db.query(
    `SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p])).rows[0].id;
  await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`, { body: { status: 'bounced' } });

  for (const to of ['pending', 'cleared']) {
    const r = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
      { body: { status: to } });
    assert.strictEqual(r.status, 400, 'bounced -> ' + to + ' must be refused');
    assert.match(msg(r), /stays bounced|cannot be marked/i);
  }
  assert.strictEqual((await ledger(p))[0].cheque_status, 'bounced', 'and it is still bounced');

  // Nothing ever returns to pending, not even from cleared.
  const p2 = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p2}/record`, { body: CHQ({ amount: 2000 }) });
  const id2 = (await db.query(`SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p2])).rows[0].id;
  await api('POST', `/api/payments/purchase/${p2}/${id2}/cheque-status`, { body: { status: 'cleared' } });
  const back = await api('POST', `/api/payments/purchase/${p2}/${id2}/cheque-status`,
    { body: { status: 'pending' } });
  assert.strictEqual(back.status, 400, 'cleared -> pending must be refused');

  // An unknown status is refused before anything is looked up.
  const junk = await api('POST', `/api/payments/purchase/${p2}/${id2}/cheque-status`,
    { body: { status: 'half-cleared' } });
  assert.strictEqual(junk.status, 400);
  // And a non-cheque payment has no status at all.
  const p3 = await newPurchase(1000);
  await api('POST', `/api/payments/purchase/${p3}/record`,
    { body: { amount: 500, method: 'cash', date: '2026-12-01' } });
  const cashId = (await db.query(`SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p3])).rows[0].id;
  const onCash = await api('POST', `/api/payments/purchase/${p3}/${cashId}/cheque-status`,
    { body: { status: 'cleared' } });
  assert.strictEqual(onCash.status, 400);
  assert.match(msg(onCash), /only a cheque/i);
});

test('BA37 a pending cheque still blocks further commitment', async () => {
  // THE hole this guard closes. A pending cheque is not in amount_paid, so a
  // guard that counted only cleared money would find the whole total free
  // and let the purchase be committed twice over — and when the cheque
  // cleared, it would be paid twice.
  const p = await newPurchase(5000);
  const cheque = await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 5000 }) });
  assert.strictEqual(cheque.status, 200);
  assert.strictEqual((await header(p)).amount_paid, 0, 'nothing is paid yet');

  const second = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: { amount: 5000, method: 'cash', date: '2026-12-02' } });
  assert.strictEqual(second.status, 400, 'the total is already committed');
  assert.match(msg(second), /uncommitted|cheques are recorded and not yet cleared/i);
  assert.strictEqual((await ledger(p)).length, 1, 'and the cash was not written');

  // Partial room is still usable, to the paisa.
  const p2 = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p2}/record`, { body: CHQ({ amount: 3000 }) });
  const fits = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: { amount: 2000, method: 'cash', date: '2026-12-02' } });
  assert.strictEqual(fits.status, 200, '3000 pending + 2000 cash = the total exactly');
  const over = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: { amount: 0.01, method: 'cash', date: '2026-12-02' } });
  assert.strictEqual(over.status, 400, 'and one paisa more is refused');
  const h2 = await header(p2);
  assert.strictEqual(h2.amount_paid, 2000, 'only the cash is paid');
  assert.strictEqual(h2.payment_status, 'partial');

  // A whole submission is weighed at once, pending included.
  const p3 = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p3}/record`, { body: CHQ({ amount: 4000 }) });
  const many = await api('POST', `/api/payments/purchase/${p3}/record-many`, {
    body: {
      client_token: uuid(),
      entries: [
        { amount: 500, method: 'cash', date: '2026-12-02' },
        { amount: 900, method: 'cash', date: '2026-12-02' }
      ]
    }
  });
  assert.strictEqual(many.status, 400, '4000 pending + 500 + 900 > 5000');
  assert.strictEqual((await ledger(p3)).length, 1, 'and neither entry survived');
});

test('BA38 only an Admin moves a cheque status', async () => {
  const emp = await makeEmployee('Cheque Clerk', '9000000731',
    { payments: ['view', 'create', 'edit', 'delete'] });
  const p = await newPurchase(5000);

  // The employee may RECORD the cheque — that is their job.
  const rec = await api('POST', `/api/payments/purchase/${p}/record`,
    { token: emp.token, body: CHQ({ amount: 5000 }) });
  assert.strictEqual(rec.status, 200, 'recording is theirs');
  const row = await db.query(`SELECT id, user_id, created_by FROM payments WHERE invoice_id = $1`, [p]);
  assert.strictEqual(row.rows[0].user_id, USER, 'filed in the employer\'s books');
  assert.strictEqual(row.rows[0].created_by, emp.userId, 'and authored by the employee');
  const payId = row.rows[0].id;

  // Deciding the bank honoured it is not. Note they hold payments:edit, so
  // this is refused on being an employee, not on a missing permission.
  const r = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { token: emp.token, body: { status: 'cleared' } });
  assert.strictEqual(r.status, 403);
  assert.match(msg(r), /account owner/i);
  assert.strictEqual((await ledger(p))[0].cheque_status, 'pending', 'still pending');
  assert.strictEqual((await header(p)).amount_paid, 0, 'and still not paid');

  // The Admin can.
  const ok = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { body: { status: 'cleared' } });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual((await header(p)).amount_paid, 5000);
  // Stamped with the Admin who decided it, not the employee who recorded it.
  assert.strictEqual((await ledger(p))[0].cheque_status_by, USER);
});

test('BA39 a cheque from before the feature is untouched and still counts', async () => {
  // Exactly the shape of every cheque already on the books: no number, no
  // date, no status, and possibly no account either. Inserted directly,
  // because the API will no longer produce one.
  const p = await newPurchase(5000);
  await db.query(
    `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date, reference_number)
     VALUES ($1,$2,'purchase',4000,'cheque','2026-06-01','440123')`, [USER, p]);

  // A recompute triggered by any later activity must read it as cleared.
  const r = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: { amount: 1000, method: 'cash', date: '2026-12-01' } });
  assert.strictEqual(r.status, 200, 'the legacy row did not block the new payment');
  const h = await header(p);
  assert.strictEqual(h.amount_paid, 5000, 'the legacy cheque still counts in full');
  assert.strictEqual(h.payment_status, 'paid');

  // And nothing about it was rewritten to make that work.
  const legacy = (await ledger(p)).find(x => x.amount === 4000);
  assert.strictEqual(legacy.cheque_number, null, 'no number was invented');
  assert.strictEqual(legacy.cheque_date, null, 'no date was invented');
  assert.strictEqual(legacy.cheque_status, null, 'and no status was written');
  assert.strictEqual(legacy.reference_number, '440123', 'its reference is as it was');

  // An Admin can still bounce it, because a cheque from June can come back.
  const legacyId = (await db.query(
    `SELECT id FROM payments WHERE invoice_id = $1 AND amount = 4000`, [p])).rows[0].id;
  const bounced = await api('POST', `/api/payments/purchase/${p}/${legacyId}/cheque-status`,
    { body: { status: 'bounced' } });
  assert.strictEqual(bounced.status, 200, 'NULL reads as cleared, and cleared may bounce');
  assert.strictEqual((await header(p)).amount_paid, 1000, 'leaving only the cash');
});

test('BA40 the database refuses half a cheque, behind the API', async () => {
  const p = await newPurchase(5000);
  const insert = (cols, vals) => db.query(
    `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date, ${cols})
     VALUES ($1,$2,'purchase',1000,$3,'2026-12-01',${vals})`, [USER, p, 'cheque']);

  // A number with no date, no status or no account is not a cheque record.
  await assert.rejects(
    () => insert('cheque_number', `'CHQ-9'`),
    /payments_cheque_complete/, 'a number alone must be refused');
  await assert.rejects(
    () => insert('cheque_number, cheque_date', `'CHQ-9','2026-12-01'`),
    /payments_cheque_complete/, 'a number and date with no status must be refused');
  await assert.rejects(
    () => insert('cheque_number, cheque_date, cheque_status',
      `'CHQ-9','2026-12-01','pending'`),
    /payments_cheque_complete/, 'and one with no bank account must be refused');

  // A status outside the three words is refused.
  await assert.rejects(
    () => db.query(
      `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date, cheque_status)
       VALUES ($1,$2,'purchase',1000,'cheque','2026-12-01','half-cleared')`, [USER, p]),
    /payments_cheque_status_values/);

  // And cheque fields on a cash row are refused. Given COMPLETE cheque
  // detail, so payments_cheque_complete is satisfied and the only
  // constraint that can fire is the one being tested.
  await assert.rejects(
    () => db.query(
      `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date,
         cheque_number, cheque_date, cheque_status, bank_account_id)
       VALUES ($1,$2,'purchase',1000,'cash','2026-12-01','CHQ-9','2026-12-01','pending',$3)`,
      [USER, p, SBI]),
    /payments_cheque_fields_need_cheque/);
  // A bare number on a cash row is refused too — by whichever of the two
  // constraints reaches it first, which is the point: it cannot get in.
  await assert.rejects(
    () => db.query(
      `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date, cheque_number)
       VALUES ($1,$2,'purchase',1000,'cash','2026-12-01','CHQ-9')`, [USER, p]),
    /payments_cheque_(complete|fields_need_cheque)/);

  assert.deepStrictEqual(await ledger(p), [], 'none of them got in');
});

test('BA41 two cheques under one token are not mistaken for a replay', async () => {
  // Same amount, same date, same account, different cheque number: paying a
  // supplier in instalments. Before cheque_number entered the fingerprint
  // these matched, so the second submission was answered 200 having written
  // nothing and one of the two cheques never reached the books.
  const p = await newPurchase(5000);
  const token = uuid();
  const first = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ amount: 1000, cheque_number: 'A-1', client_token: token }) });
  assert.strictEqual(first.status, 200);

  const different = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ amount: 1000, cheque_number: 'A-2', client_token: token }) });
  assert.strictEqual(different.status, 409, 'a different cheque on a used token is refused');
  assert.strictEqual((await ledger(p)).length, 1, 'and is not silently dropped either');

  // A genuine retry of the SAME cheque still replays.
  const replay = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: CHQ({ amount: 1000, cheque_number: 'A-1', client_token: token }) });
  assert.strictEqual(replay.status, 200);
  assert.strictEqual(replay.body.idempotent_replay, true);
  assert.strictEqual((await ledger(p)).length, 1, 'still one cheque');

  // A differing cheque DATE is caught too, not just the number.
  const p2 = await newPurchase(5000);
  const t2 = uuid();
  await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: CHQ({ amount: 1000, cheque_date: '2026-12-20', client_token: t2 }) });
  const otherDate = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: CHQ({ amount: 1000, cheque_date: '2026-12-21', client_token: t2 }) });
  assert.strictEqual(otherDate.status, 409);
  assert.strictEqual((await ledger(p2)).length, 1);

  // And two genuinely different cheques in ONE submission both land.
  const p3 = await newPurchase(5000);
  const many = await api('POST', `/api/payments/purchase/${p3}/record-many`, {
    body: {
      client_token: uuid(),
      entries: [
        { amount: 1000, method: 'cheque', date: '2026-12-01', bank_account_id: SBI,
          cheque_number: 'B-1', cheque_date: '2026-12-10' },
        { amount: 1000, method: 'cheque', date: '2026-12-01', bank_account_id: HDFC,
          cheque_number: 'B-2', cheque_date: '2026-12-11' }
      ]
    }
  });
  assert.strictEqual(many.status, 200);
  const rows = await ledger(p3);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows.map(r => r.cheque_number).sort(), ['B-1', 'B-2']);
  assert.deepStrictEqual(rows.map(r => r.cheque_status), ['pending', 'pending']);
  assert.strictEqual((await header(p3)).amount_paid, 0, 'neither is money yet');
  assert.strictEqual(many.body.pending, 2000);
});

test('BA42 another tenant cannot see or move a cheque', async () => {
  const p = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 1000 }) });
  const payId = (await db.query(`SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p])).rows[0].id;

  // 404, not 403: the reply must not confirm that the id exists.
  const r = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { token: OTHER_TOKEN, body: { status: 'cleared' } });
  assert.strictEqual(r.status, 404);
  assert.strictEqual((await ledger(p))[0].cheque_status, 'pending', 'untouched');
  assert.strictEqual((await header(p)).amount_paid, 0);

  // And with no token at all.
  const anon = await api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`,
    { token: null, body: { status: 'cleared' } });
  assert.strictEqual(anon.status, 401);
});

test('BA43 cash and bank transfer behave exactly as before', async () => {
  // The regression that matters most: this feature changed how the ledger is
  // summed, and must not have changed what a non-cheque payment does.
  const p = await newPurchase(10000);
  const cash = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: { amount: 4000, method: 'cash', date: '2026-12-01' } });
  assert.strictEqual(cash.status, 200);
  assert.strictEqual((await header(p)).amount_paid, 4000, 'cash is money at once');
  assert.strictEqual((await header(p)).payment_status, 'partial');

  const xfer = await api('POST', `/api/payments/purchase/${p}/record`,
    { body: { amount: 6000, method: 'bank_transfer', date: '2026-12-02', bank_account_id: HDFC } });
  assert.strictEqual(xfer.status, 200);
  const h = await header(p);
  assert.strictEqual(h.amount_paid, 10000, 'and so is a transfer');
  assert.strictEqual(h.payment_status, 'paid');

  // Neither carries a cheque status, and the constraint keeps it that way.
  const rows = await ledger(p);
  assert.deepStrictEqual(rows.map(r => r.cheque_status), [null, null]);
  assert.deepStrictEqual(rows.map(r => r.cheque_number), [null, null]);

  // Cash still refuses an account; a transfer still demands one.
  const p2 = await newPurchase(1000);
  const withAccount = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: { amount: 100, method: 'cash', date: '2026-12-01', bank_account_id: SBI } });
  assert.strictEqual(withAccount.status, 400);
  const noAccount = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: { amount: 100, method: 'bank_transfer', date: '2026-12-01' } });
  assert.strictEqual(noAccount.status, 400);
  // And a method that MAY name one still may not be forced to.
  const upi = await api('POST', `/api/payments/purchase/${p2}/record`,
    { body: { amount: 100, method: 'upi', date: '2026-12-01' } });
  assert.strictEqual(upi.status, 200, 'upi without an account is still allowed');
  assert.strictEqual((await header(p2)).amount_paid, 100);
});

test('BA44 clearing a cheque and a concurrent payment do not race', async () => {
  // Both paths take the same header lock, so the recompute cannot run
  // against a ledger that moved underneath it. Without the lock the two
  // interleave and amount_paid ends up computed from one of the two states
  // rather than from the final ledger.
  const p = await newPurchase(5000);
  await api('POST', `/api/payments/purchase/${p}/record`, { body: CHQ({ amount: 3000 }) });
  const payId = (await db.query(`SELECT id FROM payments WHERE invoice_id = $1 LIMIT 1`, [p])).rows[0].id;

  const { a, b } = await raceTwo(
    api('POST', `/api/payments/purchase/${p}/${payId}/cheque-status`, { body: { status: 'cleared' } }),
    api('POST', `/api/payments/purchase/${p}/record`,
      { body: { amount: 2000, method: 'cash', date: '2026-12-02' } })
  );
  assert.strictEqual(a.status, 200);
  assert.strictEqual(b.status, 200, 'both fit: 3000 cheque + 2000 cash = 5000');

  // Whichever order they resolved in, the header must equal the ledger's
  // cleared sum — which is the invariant, not a particular interleaving.
  const rows = await ledger(p);
  const cleared = rows
    .filter(r => r.method !== 'cheque' || (r.cheque_status || 'cleared') === 'cleared')
    .reduce((s, r) => s + r.amount, 0);
  const h = await header(p);
  assert.strictEqual(h.amount_paid, cleared, 'the header equals the cleared ledger');
  assert.strictEqual(h.amount_paid, 5000);
  assert.strictEqual(h.payment_status, 'paid');
});
