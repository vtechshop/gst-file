// ─────────────────────────────────────────────────────────────────────────
// The old machine recorded as PART PAYMENT.
//
// The customer hands over a defective machine worth 55,000 against a 75,000
// machine. GST stays on 75,000 — Rule 27, consideration not wholly in money
// — and the BALANCE falls to 20,000 because the machine is value already
// received.
//
// Everything that can go wrong here is a money bug, so each guarantee is
// pinned separately:
//
//   the value is counted ONCE   — never both deducted from tax and counted
//                                 as paid
//   it is not cash              — no cash position is invented, no bank
//                                 reconciliation is polluted
//   saving twice pays once      — the ledger row is keyed, not appended
//   removing it un-pays         — the row does not outlive the trade-in
//   "paid" has one definition   — this file must not compute its own
//
// Static analysis, like the rest of the return-adjustment suite: no database
// is required, so these run everywhere the gate runs.
// ─────────────────────────────────────────────────────────────────────────

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..');
const rd = (...p) => fs.readFileSync(path.resolve(SERVER_ROOT, ...p), 'utf8');

const SVC = rd('src', 'services', 'exchange-payment.js');
const ROUTE = rd('src', 'routes', 'invoices.js');
const PAYMENTS = rd('src', 'routes', 'payments.js');
const RULES = rd('shared', 'return-adjustment-rules.js');

test('XP1 the service exists and the invoice save path actually calls it', () => {
  assert.ok(SVC.length > 0, 'the service must exist');
  assert.match(ROUTE, /require\('\.\.\/services\/exchange-payment'\)/,
    'the invoice route must load it');
  assert.match(ROUTE, /syncExchangePayment\(/,
    'and must call it, or none of this happens');
});

test('XP2 it runs INSIDE the invoice transaction, before COMMIT', () => {
  // A ledger row that commits separately from the invoice can survive an
  // invoice that rolled back, which would credit a customer for a machine
  // against a document that does not exist.
  const call = ROUTE.indexOf('syncExchangePayment(');
  const commit = ROUTE.indexOf("client.query('COMMIT')");
  assert.ok(call > 0 && commit > 0, 'both must be present');
  assert.ok(call < commit, 'the ledger write must happen before COMMIT');
  assert.match(ROUTE, /syncExchangePayment\(client,/,
    'it must use the invoice transaction\'s own client, not a new connection');
});

test('XP3 THE money rule: the value is counted once, never twice', () => {
  // Under net_of_exchange the 55,000 has already come off the taxable value
  // of the line. Counting it as money received as well would hand it to the
  // customer twice. This is the single most expensive bug this file could
  // have, so the guard is pinned by name.
  assert.match(SVC, /treatment === rules\.TREATMENTS\.RECORD_ONLY/,
    'the ledger row may only be written under record_only');
  assert.match(SVC, /belongsInLedger/,
    'the decision must be a named condition, not an inline accident');
  // And when it does not belong, the row is actively removed rather than
  // merely not written.
  const notBlock = SVC.slice(SVC.indexOf('if (!belongsInLedger)'));
  assert.match(notBlock.slice(0, 500), /DELETE FROM payments/,
    'switching to net_of_exchange must remove any row already written');
});

test('XP4 removing the trade-in removes the payment', () => {
  // An invoice edited to drop the old machine must stop being part paid,
  // or the customer is credited for a machine the invoice no longer claims.
  assert.match(SVC, /recorded > 0/,
    'a zero recorded value must not leave a row behind');
  assert.match(SVC, /DELETE FROM payments/);
});

test('XP5 saving the same invoice twice pays it once', () => {
  // The ledger row is keyed on (user_id, client_token, client_seq), which
  // carries a unique index, and the token is the invoice's own id. Re-saving
  // therefore updates one row. An ordinary INSERT here would file the
  // machine as money again on every edit.
  assert.match(SVC, /ON CONFLICT \(user_id, client_token, client_seq\)/,
    'the write must be an upsert on the unique key');
  assert.match(SVC, /WHERE client_token IS NOT NULL/,
    'the index is PARTIAL, so the conflict target must carry its predicate');
  assert.match(SVC, /DO UPDATE SET amount = EXCLUDED\.amount/,
    're-saving must update the amount rather than add a second row');
  assert.match(SVC, /EXCHANGE_SEQ = -1/,
    'a negative seq cannot collide with a real submission, which counts from 0');
});

test('XP6 it is not cash and it names no bank account', () => {
  // No money moved. A cash row would invent a cash position that never
  // existed; a bank method would put a figure into a reconciliation that no
  // bank statement can ever match.
  assert.match(SVC, /EXCHANGE_METHOD = 'other'/);
  assert.doesNotMatch(codeOnly(SVC), /'cash'/, 'an exchange is never cash');
  assert.match(SVC, /bank_account_id/, 'the column must be addressed explicitly');
  assert.match(SVC, /NULL, \$2, \$9, \$10/,
    'bank_account_id must be written as NULL');
});

test('XP7 "paid" keeps exactly one definition', () => {
  // payments.js says in its own comment that recomputeAndApply is the one
  // place amount_paid and payment_status are computed. This file must call
  // it, not re-derive the sum.
  assert.match(SVC, /recomputeAndApply/,
    'the service must reuse the canonical recompute');
  assert.match(PAYMENTS, /module\.exports\.recomputeAndApply = recomputeAndApply/,
    'which means payments.js must export it');
  assert.doesNotMatch(codeOnly(SVC), /SUM\(amount\)/i,
    'the service must not compute its own paid total');
  assert.doesNotMatch(SVC, /payment_status\s*=/,
    'nor set payment_status behind recomputeAndApply\'s back');
});

// Comments in this service explain the GST reasoning, and necessarily name
// CGST and Rule 27 while doing so. The CODE is what must be free of tax
// arithmetic, so the checks below read the code with comments removed.
function codeOnly(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(l => l.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n');
}

test('XP8 it moves the BALANCE and never the tax', () => {
  // The whole point of choosing part payment over a deduction. What matters
  // is not which words appear — the note it writes cites Rule 27 of the CGST
  // Rules on purpose — but which TABLES and COLUMNS it writes.
  const code = codeOnly(SVC);

  // Every table this service writes to, taken from the SQL itself.
  // `DO UPDATE SET` is the upsert's conflict clause, not a second statement,
  // so it is removed before the statements are counted.
  const statements = code.replace(/DO UPDATE SET/g, '');
  const written = (statements.match(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/g) || [])
    .map(m => m.split(/\s+/).pop());
  assert.ok(written.length >= 2, 'it must contain the ledger writes');
  for (const t of written) {
    assert.strictEqual(t, 'payments',
      'the only table this service may write is payments, not ' + t);
  }

  // No tax figure may be assigned anywhere in the code.
  for (const forbidden of [/taxable_value\s*=/, /gst_amount\s*=/, /total_amount\s*=/]) {
    assert.doesNotMatch(code, forbidden,
      'the exchange payment must not assign any tax or total figure');
  }
  assert.doesNotMatch(code, /(b2b|b2c)_invoices/,
    'it must not write the invoice header itself — recomputeAndApply owns that');
});

test('XP9 the recorded value and the payment are the same number', () => {
  // The ledger must say exactly what the trade-in section recorded. A cap or
  // a fudge here would make Paid disagree with the machine on the invoice.
  assert.match(SVC, /recorded = r2\(adjustments && adjustments\.recordedTotal\)/,
    'the amount comes from the recorded total, unmodified');
  assert.match(SVC, /\$4/, 'and is passed as the amount parameter');
});

test('XP10 record_only is still the default, so this is the normal path', () => {
  assert.match(RULES, /DEFAULT_TREATMENT = TREATMENTS\.RECORD_ONLY/,
    'part payment is what happens by default, which is the point');
});

test('XP11 the require paths stay inside the application root', () => {
  // The 15 Dec 2026 outage was a require that climbed above server/. This
  // file is new and loads two modules, so it is checked directly as well as
  // by the repo-wide scan.
  const requires = SVC.match(/require\('([^']+)'\)/g) || [];
  assert.ok(requires.length >= 2, 'it loads the rules and the recompute');
  for (const r of requires) {
    const spec = r.slice(r.indexOf("'") + 1, r.lastIndexOf("'"));
    if (!spec.startsWith('.')) continue;
    const resolved = path.resolve(SERVER_ROOT, 'src', 'services', spec);
    const rel = path.relative(SERVER_ROOT, resolved);
    assert.ok(!rel.startsWith('..'), spec + ' escapes the application root');
    assert.ok(fs.existsSync(resolved) || fs.existsSync(resolved + '.js'),
      spec + ' does not resolve to a file');
  }
});

test('XP12 the screen tells the user both halves of the truth', () => {
  const ENTRY = fs.readFileSync(
    path.resolve(SERVER_ROOT, '..', 'client', 'js', 'pages', 'invoice-entry.js'), 'utf8');
  // Saying only "GST is still charged on the full value" is why the screen
  // looked like it was doing nothing at all.
  assert.match(ENTRY, /balance due drops by/,
    'the summary must say the balance falls');
  assert.match(ENTRY, /GST is still charged on the full value/,
    'and must still say the tax does not');
});

// ── The screen ───────────────────────────────────────────────────────────
//
// The ledger half of this feature was invisible: the totals panel showed
// Grand Total 75,000 and said nothing about the machine just recorded, so
// the screen looked like it had ignored it. These pin the rows that say so.

const ITEMS_JS = fs.readFileSync(
  path.resolve(SERVER_ROOT, '..', 'client', 'js', 'pages', 'invoice-items.js'), 'utf8');
const ENTRY_JS = fs.readFileSync(
  path.resolve(SERVER_ROOT, '..', 'client', 'js', 'pages', 'invoice-entry.js'), 'utf8');

test('XP13 the totals panel carries the part-payment rows', () => {
  for (const id of ['itemsPartExchangeRow', 'itemsPartExchangeValue',
    'itemsBalancePayableRow', 'itemsBalancePayable']) {
    assert.ok(ITEMS_JS.includes('id="' + id + '"'), id + ' must exist in the markup');
    assert.ok(ITEMS_JS.includes("'" + id + "'"), id + ' must be filled by the rollup');
  }
  assert.match(ITEMS_JS, /Less: Old Machine Received/);
  assert.match(ITEMS_JS, /Payable After Exchange/);
  // Named for what it actually is. It is the Grand Total less the machine,
  // BEFORE any cash payment entered on the same screen, so calling it the
  // balance would be wrong on an invoice that has both.
  assert.ok(!ITEMS_JS.includes('<span class="label">Balance Payable</span>'),
    'the row must not claim to be the final balance');
});

test('XP14 Payable After Exchange is the Grand Total minus the machine, and never negative', () => {
  assert.match(ITEMS_JS,
    /txt\('itemsBalancePayable', formatNum\(round2\(Math\.max\(0, grandTotal - partExchange\)\)\)\)/,
    'balance payable must be grandTotal - partExchange, floored at zero');
});

test('XP15 the Grand Total itself is never reduced', () => {
  // The row above Payable After Exchange is the value the GST is charged on and
  // the figure that goes to the department. It must be written from the
  // rollup's own grandTotal, untouched by the trade-in.
  assert.match(ITEMS_JS, /set\('itemsGrandTotal', formatNum\(grandTotal\)\)/,
    'Grand Total must come straight from the rollup');
  assert.doesNotMatch(ITEMS_JS, /grandTotal\s*-=/, 'nothing may subtract from grandTotal');
  assert.doesNotMatch(ITEMS_JS, /grandTotal = .*partExchange/,
    'grandTotal must never be redefined in terms of the trade-in');
});

test('XP16 under net_of_exchange the machine is NOT shown as part payment', () => {
  // There it has already come off the taxable value above. Showing it again
  // as part payment would subtract the same machine twice on one screen.
  assert.match(ITEMS_JS,
    /GST_RETURN_ADJUSTMENT_TREATMENT !== 'net_of_exchange'[\s\S]{0,120}collectReturnAdjustments/,
    'the part-payment figure may only be computed under record_only');
});

test('XP17 typing, adding, removing or switching off a machine refreshes the totals', () => {
  // Every path through renderReturnAdjSummary must refresh, including the
  // one that CLEARS the trade-in - that is the branch which has to hide the
  // rows again.
  const fn = ENTRY_JS.slice(ENTRY_JS.indexOf('function renderReturnAdjSummary'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /const refreshTotals = \(\) =>/, 'a single refresh helper');
  const calls = (body.match(/refreshTotals\(\)/g) || []).length;
  assert.ok(calls >= 3,
    'every exit from renderReturnAdjSummary must refresh the totals, found ' + calls);
  assert.match(body, /box\.textContent = '';\s*\n\s*refreshTotals\(\);/,
    'the branch that clears the trade-in must refresh too, or the rows never hide');
});

test('XP18 the cache keys moved with both changed scripts', () => {
  const html = fs.readFileSync(path.resolve(SERVER_ROOT, '..', 'invoice.html'), 'utf8');
  assert.match(html, /invoice-items\.js\?v=54/, 'invoice-items.js changed, so its key moved');
  assert.match(html, /invoice-entry\.js\?v=50/, 'invoice-entry.js changed, so its key moved');
  const mirror = fs.readFileSync(path.resolve(SERVER_ROOT, 'public', 'invoice.html'), 'utf8');
  assert.strictEqual(html, mirror, 'the mirror cannot disagree with the page');
});
