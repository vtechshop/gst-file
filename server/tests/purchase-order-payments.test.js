// An advance paid against a Purchase Order.
//
// A purchase order is a commitment, not a bill, but money moves against it
// long before the goods do. The rules held here:
//
//   * An advance is recorded through the SAME code every other payable
//     document uses. The server side is one entry in TYPE_TABLE, not a
//     parallel implementation, so cheque tracking, the over-commitment
//     guard and the idempotency token all apply to an order for free.
//   * The advance STAYS on the order. It is not carried into the purchase
//     bill that receiving creates — one order can be received in parts and
//     produce several bills, and splitting one advance across them is a
//     rule whose wrong answer counts money twice.
//   * The migration only adds. Widening a CHECK cannot invalidate a row,
//     and the rollback REFUSES to narrow it back while advances exist
//     rather than deleting them to make itself succeed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const MIG = rd('server', 'db', 'migrations', 'migration_purchase_order_payments.sql');
const ROLLBACK = rd('server', 'db', 'migrations', 'rollback', 'migration_purchase_order_payments_rollback.sql');
const SCHEMA = rd('server', 'db', 'schema', 'schema.sql');
const ROUTER = rd('server', 'src', 'routes', 'payments.js');
const PAGE = rd('purchase-order.html');
const PAGEJS = rd('client', 'js', 'pages', 'purchase-order-entry.js');
const MANIFEST = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));

// ── the migration ─────────────────────────────────────────────────────

test('POP1 the migration only adds, and touches no business row', () => {
  assert.strictEqual(/\bUPDATE\s+\w/i.test(MIG.replace(/--[^\n]*/g, '')), false, 'no UPDATE');
  assert.strictEqual(/\bDELETE\s+FROM/i.test(MIG.replace(/--[^\n]*/g, '')), false, 'no DELETE');
  assert.strictEqual(/\bTRUNCATE\b/i.test(MIG), false, 'no TRUNCATE');
  assert.strictEqual(/\bDROP\s+TABLE\b/i.test(MIG), false, 'no DROP TABLE');
  assert.strictEqual(/\bDROP\s+COLUMN\b/i.test(MIG), false, 'no DROP COLUMN');
  // The only INSERT a migration may make is its own bookkeeping row.
  const inserts = MIG.match(/INSERT\s+INTO\s+(\w+)/gi) || [];
  inserts.forEach(i => assert.match(i, /schema_migrations/i, 'only schema_migrations: ' + i));
});

test('POP2 both new columns default, so every existing order stays valid', () => {
  assert.match(MIG, /ADD COLUMN IF NOT EXISTS amount_paid\s+DECIMAL\(15,2\) NOT NULL DEFAULT 0/i);
  assert.match(MIG, /ADD COLUMN IF NOT EXISTS payment_status\s+TEXT NOT NULL DEFAULT 'unpaid'/i);
  // NOT NULL with a DEFAULT is the only safe shape here: an order already
  // on the books has paid nothing, which is exactly what the default says.
  assert.match(MIG, /purchase_orders_payment_status_values/);
  assert.match(MIG, /CHECK \(payment_status IN \('unpaid', 'partial', 'paid'\)\)/);
});

test('POP3 the CHECK is proved before it is replaced', () => {
  // Widening cannot invalidate a row, but the migration demonstrates that
  // on the actual database rather than asserting it, and stops rather than
  // dropping a constraint it could not put back.
  const i = MIG.indexOf('invoice_type NOT IN');
  const j = MIG.indexOf('DROP CONSTRAINT');
  assert.ok(i !== -1, 'the proof exists');
  assert.ok(j !== -1, 'the drop exists');
  assert.ok(i < j, 'and the proof comes FIRST');
  assert.match(MIG, /RAISE EXCEPTION[\s\S]{0,200}refusing to touch the constraint/);
  // Found by what it constrains, not by a name the migration guesses:
  // schema.sql declared it inline, so Postgres named it.
  assert.match(MIG, /pg_get_constraintdef\(con\.oid\) ILIKE '%invoice_type%'/);
});

test('POP4 the migration adds no foreign key, so the users(id) gates still hold', () => {
  assert.strictEqual(/REFERENCES\s+users/i.test(MIG), false, 'no new edge to users(id)');
  // It asserts the count it must not have changed — RESTRICT only, which
  // is the population migration_cascade_protection left at 50. Counting
  // every single-column edge regardless of delete action gives 106 and
  // would be asserting a number nothing in the chain maintains.
  assert.match(MIG, /confdeltype = 'r'/);
  assert.match(MIG, /expected 50, found/);
});

test('POP5 it is listed in the manifest, after the migrations it follows', () => {
  // What matters is the ORDER, not the last position: pinning it to the
  // end of the list would break on the next migration anyone adds, which
  // says nothing about this one. (It did: the Asset Register now follows.)
  const o = MANIFEST.order;
  const me = o.indexOf('migration_purchase_order_payments.sql');
  assert.ok(me !== -1, 'listed at all');
  assert.ok(o.indexOf('migration_cheque_tracking.sql') < me,
    'an advance can be a cheque, so cheque tracking comes first');
  assert.ok(o.indexOf('migration_bank_accounts.sql') < me,
    'an advance can name a bank account, so the accounts table comes first');
  assert.strictEqual(o.filter(x => x === 'migration_purchase_order_payments.sql').length, 1,
    'listed exactly once');
  for (const file of o) {
    assert.ok(fs.existsSync(path.join(ROOT, 'server', 'db', 'migrations', file)),
      'the manifest names a file that does not exist: ' + file);
  }
});

test('POP6 the rollback refuses to destroy an advance to make itself succeed', () => {
  // This is the one step in the whole feature that could lose a record of
  // money. It must stop, not clean up.
  assert.match(ROLLBACK, /invoice_type = 'purchase_order'/);
  assert.match(ROLLBACK, /RAISE EXCEPTION[\s\S]{0,200}refusing to roll back/);
  const refuse = ROLLBACK.indexOf('refusing to roll back');
  const drop = ROLLBACK.indexOf('DROP CONSTRAINT');
  assert.ok(refuse !== -1 && drop !== -1 && refuse < drop,
    'the refusal is checked BEFORE anything is dropped');
  assert.strictEqual(/DELETE FROM payments/i.test(ROLLBACK), false,
    'it never deletes a payment itself');
  // Runnable against a database built straight from schema.sql, so it can
  // be rehearsed before it is ever pointed at production.
  assert.match(ROLLBACK, /to_regclass\('public\.schema_migrations'\) IS NOT NULL/);
});

test('POP7 schema.sql says the same thing the migration does', () => {
  const i = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS purchase_orders (');
  const table = SCHEMA.slice(i, SCHEMA.indexOf('\n);', i));
  assert.match(table, /amount_paid DECIMAL\(15,2\) NOT NULL DEFAULT 0/);
  assert.match(table, /payment_status TEXT NOT NULL DEFAULT 'unpaid'/);
  assert.match(table, /purchase_orders_payment_status_values/);
  assert.match(SCHEMA, /CHECK \(invoice_type IN \('b2b','b2c','purchase','purchase_order'\)\)/);
});

// ── the server ────────────────────────────────────────────────────────

test('POP8 an order is payable by the same router, not a parallel one', () => {
  assert.match(ROUTER, /purchase_order: 'purchase_orders'/);
  // The router needs exactly three columns on any table it serves, and the
  // order header has all three.
  const i = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS purchase_orders (');
  const table = SCHEMA.slice(i, SCHEMA.indexOf('\n);', i));
  ['total_amount', 'amount_paid', 'payment_status']
    .forEach(c => assert.match(table, new RegExp('\\b' + c + '\\b'), 'needs ' + c));
  // No branch anywhere keyed on the new type: it is a table name, not a
  // special case. A `if (type === 'purchase_order')` here would mean the
  // guard, the cheque rules or the token had been forked.
  assert.strictEqual(/===\s*'purchase_order'/.test(ROUTER), false,
    'no special-casing in the router');
});

test('POP9 the error message names every type the router accepts', () => {
  // Built from TYPE_TABLE rather than typed out, so it cannot drift from
  // what is actually accepted the next time a type is added.
  assert.match(ROUTER, /Object\.keys\(TYPE_TABLE\)\.join\(', '\)/);
  assert.strictEqual(/type must be b2b, b2c, or purchase\./.test(ROUTER), false,
    'the hardcoded list is gone');
});

// ── the page ──────────────────────────────────────────────────────────

test('POP10 the advance section is shut until the order can be paid against', () => {
  // Nothing can be recorded without an id to record it against, so an
  // unsaved draft is told to save rather than shown a form that can only
  // fail.
  assert.match(PAGE, /id="poPayUnsaved"/);
  assert.match(PAGE, /id="poPayLive"[^>]*class="d-none"/);
  assert.match(PAGEJS, /function poPaymentsReady\(\) \{ return !!poEditId; \}/);
  assert.match(PAGEJS, /if \(!poPaymentsReady\(\)\) \{[\s\S]{0,200}live\.classList\.add\('d-none'\)/);
  // And it is refreshed after a save, when the draft first gets an id.
  assert.match(PAGEJS, /await refreshPoPayments\(\);\s*\n\s*return res\.id;/);
});

test('POP11 the page records against purchase_order, through the shared library', () => {
  assert.match(PAGE, /client\/js\/pages\/payments\.js\?v=/, 'the shared library is loaded');
  assert.match(PAGEJS, /recordManyPayments\('purchase_order', poEditId/);
  assert.match(PAGEJS, /loadPaymentsForInvoice\('purchase_order', poEditId\)/);
  assert.match(PAGEJS, /setChequeStatus\('purchase_order', poEditId/);
  assert.match(PAGEJS, /deletePayment\(paymentId, 'purchase_order', poEditId/);
  assert.match(PAGEJS, /newPaymentToken\(\)/, 'one token per submission');
});

test('POP12 those helpers report failure, and the page checks', () => {
  // recordManyPayments, setChequeStatus, deletePayment and
  // loadPaymentsForInvoice all RETURN failure rather than throwing. A
  // try/catch alone would call every refusal a success.
  assert.match(PAGEJS, /if \(!res\.ok\) \{[\s\S]{0,160}poPayError\(res\.reason/);
  assert.match(PAGEJS, /const res = await setChequeStatus[\s\S]{0,200}if \(!res\.ok\)/);
  assert.match(PAGEJS, /const res = await deletePayment[\s\S]{0,200}if \(!res\.ok\)/);
  // A failed read must not be drawn as "nothing paid" — that is a
  // different and far more dangerous statement than "we could not find out".
  assert.match(PAGEJS, /if \(rows === null\) \{[\s\S]{0,300}not reliable/);
});

test('POP13 cash names no account, a transfer and a cheque must', () => {
  assert.match(PAGEJS, /bank\.disabled = \(method === 'cash'\)/);
  assert.match(PAGEJS, /if \(method === 'cash'\) bank\.value = ''/);
  assert.match(PAGEJS, /method === 'bank_transfer' \|\| method === 'cheque'\) && !bankAccountId/);
  assert.match(PAGEJS, /Choose which bank account the cheque is drawn on/);
  // Cheque fields open only for a cheque; the server refuses them on
  // anything else.
  assert.match(PAGEJS, /const isCheque = method === 'cheque'/);
  assert.match(PAGEJS, /el\.disabled = !isCheque/);
  assert.match(PAGEJS, /A cheque needs both its number and its date/);
});

test('POP14 a pending cheque is a promise, not money', () => {
  // The same rule the server applies to amount_paid, so the figure on
  // screen cannot disagree with the figure in the database.
  assert.match(PAGEJS, /paymentCountsAsPaid\(p\)/);
  const paid = /function poPaidTotal\(\)[\s\S]*?\n}/.exec(PAGEJS)[0];
  assert.match(paid, /paymentCountsAsPaid\(p\) \? \(\+p\.amount \|\| 0\) : 0/);
  // But it IS committed, so it counts against what may still be promised.
  assert.match(PAGEJS, /chequeStatusKey\(p\.cheque_status\) === 'pending'/);
  assert.match(PAGEJS, /more than the order has left to commit/);
  assert.match(PAGEJS, /counts as paid once it clears/);
});

test('POP15 only an owner moves a cheque status, and bounced is terminal', () => {
  assert.match(PAGEJS, /const isAdmin = typeof isAdminUser === 'function' \? isAdminUser\(\) : true/);
  assert.match(PAGEJS, /if \(isAdmin && p\.method === 'cheque'\)/);
  assert.match(PAGEJS, /if \(key === 'pending'\)[\s\S]{0,160}'cleared'/);
  assert.match(PAGEJS, /if \(key !== 'bounced'\)[\s\S]{0,160}'bounced'/);
});

test('POP16 the advance stays on the order, and the page says so', () => {
  // The decision this feature is built on. If it ever changes, it changes
  // deliberately — with this test, the migration comment and the router
  // comment all rewritten together.
  assert.match(PAGE, /This advance stays on the order/);
  assert.match(PAGE, /opens unpaid/);
  assert.match(MIG, /WHAT THIS DOES NOT DO, deliberately/);
  assert.match(ROUTER, /advance stays on the order and is not applied to the purchase bill/);
  // Nothing in the receive path copies a payment across.
  const RECEIVE = rd('server', 'src', 'routes', 'purchase-orders.js');
  assert.strictEqual(/INSERT INTO payments/i.test(RECEIVE), false,
    'receiving writes no payment row');
});

test('POP17 the mirror cannot disagree with the page', () => {
  assert.strictEqual(rd('server', 'public', 'purchase-order.html'), PAGE);
  assert.strictEqual(
    rd('server', 'public', 'client', 'js', 'pages', 'purchase-order-entry.js'), PAGEJS);
});
