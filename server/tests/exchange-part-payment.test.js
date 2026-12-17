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
const vm = require('vm');

const SERVER_ROOT = path.resolve(__dirname, '..');
const rd = (...p) => fs.readFileSync(path.resolve(SERVER_ROOT, ...p), 'utf8');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
const rdc = (...p) => fs.readFileSync(path.resolve(REPO_ROOT, ...p), 'utf8');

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
  // merely not written. The DELETE now runs unconditionally BEFORE that
  // decision - it both clears a stale row and makes the measurement in XP9b
  // honest - so what is pinned here is that the branch returns without ever
  // reaching the INSERT.
  const del = SVC.indexOf('DELETE FROM payments');
  const branch = SVC.indexOf('if (!belongsInLedger)');
  const insert = SVC.indexOf('INSERT INTO payments');
  assert.ok(del > 0 && del < branch,
    'any existing row must be removed before the treatment is even considered');
  assert.ok(branch < insert, 'and the refusal must come before the INSERT');
  const notBlock = SVC.slice(branch, insert);
  assert.match(notBlock, /exchangeApplied: 0/,
    'the net_of_exchange branch must report that nothing was counted');
  assert.doesNotMatch(notBlock, /INSERT INTO payments/,
    'and must never fall through to writing a row');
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

test('XP9 the ledger entry can never push an invoice past its own total', () => {
  // This replaces an earlier rule that the payment always equalled the
  // recorded value. It did not survive contact with a real invoice: one
  // already marked fully paid in cash, with a 55,000 machine recorded
  // against it, became 130,000 paid on a 75,000 bill.
  //
  // This row is written automatically, so it is the one that gives way. The
  // machine's full value is NOT lost - it stays in invoice_return_adjustments
  // and is what the invoice prints. Only what the ledger claims is capped,
  // because the ledger may not claim money the invoice cannot owe.
  assert.match(SVC, /recorded = r2\(adjustments && adjustments\.recordedTotal\)/,
    'the recorded value is still read whole');
  assert.match(SVC, /const room = r2\(Math\.max\(0, \(\+without\.total \|\| 0\) - \(\+without\.paid \|\| 0\)\)\)/,
    'the room left on the invoice is total minus what is already paid');
  assert.match(SVC, /const applied = r2\(Math\.min\(recorded, room\)\)/,
    'and the entry takes the smaller of the machine and the room');
  // The capped figure, not the recorded one, is what reaches the ledger.
  assert.match(SVC, /type, applied, EXCHANGE_METHOD/,
    'the INSERT must carry the applied figure, not the recorded one');
  assert.match(SVC, /exchangeCapped: applied < recorded/,
    'and the caller is told when the two differ');
});

test('XP9b the room is measured WITHOUT this row, or it would cap against itself', () => {
  // The exchange row is deleted before the recompute that measures the room.
  // Measuring with it still present would count the machine as money already
  // received, leaving no room for the machine.
  const del = SVC.indexOf('DELETE FROM payments');
  const measure = SVC.indexOf('const without = await recomputeAndApply');
  const insert = SVC.indexOf('INSERT INTO payments');
  assert.ok(del > 0 && measure > del, 'the row must be removed before the room is measured');
  assert.ok(measure < insert, 'and the room measured before the new row is written');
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

// ── The printed bill ─────────────────────────────────────────────────────

const PDF_JS = fs.readFileSync(
  path.resolve(SERVER_ROOT, '..', 'client', 'js', 'pages', 'invoice-pdf.js'), 'utf8');

// ── Rendering the HTML document, not grepping its source ────────────────
//
// XP19 used to assert that "Net Payable After Exchange" appeared SOMEWHERE
// in invoice-pdf.js. It did - in the jsPDF branch - and the check passed for
// months while buildInvoiceHTML(), which is what View and Print actually
// use, rendered no such row. A source grep cannot tell which of two
// renderers a string belongs to, so these call the renderer and read what
// it produced.
//
// No jsPDF is needed: buildInvoiceHTML returns a string of HTML. So these
// run everywhere the gate runs, like the rest of this file.
const PROFILE = {
  business_name: 'VTECH ENGINEERING WORKS', address: '14 Avinashi Road, Coimbatore',
  state: 'Tamil Nadu', gstin: '33AAGCV4521K1ZB', email: 'sales@vtech.test',
  phone: '9840000000', header_color: '#004D40'
};

function renderInvoiceHTML(inv) {
  const noop = () => {};
  const mkEl = () => ({ value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild: noop, removeChild: noop, remove: noop, addEventListener: noop,
    getContext: () => null, toDataURL: () => '' });
  const sb = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Math, Date, JSON, Promise, Error, RegExp, Map, Set, Intl,
    Number, String, Array, Object, parseInt, parseFloat, isFinite, isNaN,
    Buffer, TextEncoder, TextDecoder,
    navigator: { userAgent: 'node' },
    location: { href: '', search: '', hostname: 'x', origin: 'http://x' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { getElementById: () => null, querySelector: () => null,
      querySelectorAll: () => [], addEventListener: noop, createElement: () => mkEl() },
    alert: noop, fetch: () => Promise.reject(new Error('no net'))
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rdc('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  vm.runInContext(rdc('client', 'js', 'pages', 'invoice-pdf.js'), sb, { filename: 'invoice-pdf.js' });
  vm.runInContext(`
    showToast = function () {};
    handleApiError = function () {};
    getCachedProfile = function () { return ${JSON.stringify(PROFILE)}; };
    generateQRDataUrl = async function () { return null; };
    imageUrlToDataUrl = async function () { return null; };
    // Lives in client/js/core/config.js, which the pages load before this
    // one. Stubbed rather than loaded: config.js picks an API base from the
    // hostname, which has nothing to do with what the document prints.
    invoiceVerifyUrl = function (type, id) { return 'https://example.test/v/' + type + '/' + id; };
  `, sb);
  return sb.buildInvoiceHTML(inv, { autoPrint: false });
}

// Production invoice 386's shape: 75,000 inclusive at 18% intra-state, with
// an 55,000 machine taken in part exchange under record_only.
const INV_386 = {
  type: 'b2c', id: '11111111-1111-1111-1111-111111111111',
  invoice_number: '386', invoice_date: '2026-12-15',
  customer_name: 'Padmavathi patil', gstin: '', state: 'Tamil Nadu',
  address: '12 Mill Road', phone: '9876500123', email: '',
  supply_type: 'intrastate',
  taxable_amount: 63559.32, gst_amount: 11440.68,
  cgst: 5720.34, sgst: 5720.34, igst: 0,
  total_amount: 75000, round_off: 0, reverse_charge: false,
  items: [{
    product_name: '10 inch Chapathi Press', hsn_code: '84388090', unit: 'NOS',
    quantity: 1, rate: 63559.32, discount_percentage: 0, gst_percentage: 18,
    taxable_value: 63559.32, gst_amount: 11440.68,
    cgst: 5720.34, sgst: 5720.34, igst: 0, total_amount: 75000
  }],
  return_adjustments: [{
    machine_name: '8 inch Chapathi Press', brand_model: 'VTECH',
    quantity: 1, condition: 'DEFECTIVE', return_value: 55000,
    tax_treatment: 'record_only', applied_adjustment: 0
  }]
};

const noTradeIn = () => Object.assign({}, INV_386, { return_adjustments: [] });

test('XP19 the rendered bill shows the machine and what is left to pay', async () => {
  const html = await renderInvoiceHTML(INV_386);
  assert.match(html, /Less: Old Machine Received/,
    'the rendered document must show the machine coming off');
  assert.match(html, /-Rs\.55,000\.00/, 'at its full value');
  assert.match(html, /Net Payable After Exchange/, 'and what is left to pay');
  assert.match(html, /Rs\.20,000\.00/, 'which is 75,000 less the 55,000 machine');
});

test('XP19b the rendered bill carries the Rule 27 disclosure', async () => {
  const html = await renderInvoiceHTML(INV_386);
  // A customer reading a return value beside an invoice total will assume
  // it came off the tax unless the document says otherwise.
  assert.match(html, /Defective Machine \/ Old Machine Received:/);
  assert.match(html, /8 inch Chapathi Press/, 'the machine is named');
  assert.match(html, /NOT been\s+deducted from the taxable value/,
    'the document must say the tax was not reduced');
});

test('XP19c the rendered Grand Total and tax are untouched by the exchange', async () => {
  const html = await renderInvoiceHTML(INV_386);
  // The Grand Total is the value of the supply and the base the GST was
  // charged on. The exchange rows sit UNDER it, never instead of it.
  assert.match(html, /class="grand"><td>Grand Total<\/td><td>Rs\.75,000\.00<\/td>/,
    'Grand Total must still print the full value');
  assert.match(html, /Sub Total \(Taxable Value\)<\/td><td>Rs\.63,559\.32</,
    'the taxable value must not move');
  assert.match(html, /<td>CGST<\/td><td>Rs\.5,720\.34</, 'CGST must not move');
  assert.match(html, /<td>SGST<\/td><td>Rs\.5,720\.34</, 'SGST must not move');
  // The Grand Total must come BEFORE the deduction in the document, or the
  // column would read as an arithmetic that did not happen.
  assert.ok(html.indexOf('Grand Total') < html.indexOf('Less: Old Machine Received'),
    'the deduction is printed under the Grand Total');
});

test('XP19d an invoice with no trade-in renders neither row', async () => {
  const html = await renderInvoiceHTML(noTradeIn());
  assert.doesNotMatch(html, /Less: Old Machine Received/);
  assert.doesNotMatch(html, /Net Payable After Exchange/);
  assert.doesNotMatch(html, /Old Machine Received:/);
  // ...and it still prints normally.
  assert.match(html, /Grand Total/);
});

test('XP19e View and Print render the same document', () => {
  // Both go through buildInvoiceHTML; only autoPrint differs. If either ever
  // grows its own renderer, the two can disagree about the money again -
  // which is exactly the bug these tests were added for.
  assert.match(PDF_JS, /async function viewInvoiceHTML[\s\S]{0,300}?buildInvoiceHTML\(inv, \{ autoPrint: false \}\)/,
    'View must render through buildInvoiceHTML');
  assert.match(PDF_JS, /async function printInvoice[\s\S]{0,300}?buildInvoiceHTML\(inv, \{ autoPrint: true \}\)/,
    'Print must render through the same builder');
});

test('XP19f both renderers read the trade-in from one helper', () => {
  // One definition of the figure, so the A4 PDF and the HTML document
  // cannot drift apart.
  assert.match(PDF_JS, /function returnAdjustmentTotal/,
    'totalled from the same rows the exchange block prints');
  const uses = PDF_JS.match(/returnAdjustmentTotal\(inv\)/g) || [];
  assert.ok(uses.length >= 2,
    'both the A4 renderer and the HTML renderer must call it, not re-sum the rows');
  assert.match(PDF_JS, /const exchangePayableHtml = Math\.max\(0, \(\+inv\.total_amount \|\| 0\) - exchangeTotalHtml\)/,
    'the HTML payable figure is derived, and never written back');
});

test('XP20 the printed Grand Total and taxable value are untouched', () => {
  // The lines are drawn UNDER the Grand Total, never instead of it. The
  // Grand Total is the value of the supply and the base the GST was charged
  // on; a bill that reduced it would be a wrong tax invoice.
  assert.match(PDF_JS, /doc\.text\(cellMoney\(formatNum\(inv\.total_amount\)\), R - 2, ROW_C_Y \+ 6\.4/,
    'Grand Total must still print inv.total_amount');
  assert.match(PDF_JS, /exchangePayable = Math\.max\(0, \(\+inv\.total_amount \|\| 0\) - exchangeTotal\)/,
    'the payable figure is derived, and never written back');
  assert.doesNotMatch(PDF_JS, /inv\.total_amount\s*-=/, 'nothing may reduce the printed total');
  assert.doesNotMatch(PDF_JS, /inv\.taxable_amount\s*=/, 'nor the printed taxable value');
});

test('XP21 the row grows to fit the two lines rather than overlapping', () => {
  // ROW_C_H was a fixed 9mm. Drawing two more lines into it without making
  // room would print them over the terms block below.
  assert.match(PDF_JS, /const ROW_C_H = 9 \+ \(showExchangePayable \? 10 : 0\)/,
    'the row must reserve the space it draws into');
});

test('XP22 the lines appear only when a machine was actually taken', () => {
  assert.match(PDF_JS, /showExchangePayable = exchangeTotal > 0/,
    'no trade-in, no rows');
  // Suppressed on a foreign-currency invoice, which already prints two
  // totals of its own and has no room for a third story.
  assert.match(PDF_JS, /showExchangePayable = exchangeTotal > 0 && !fx/,
    'and not on an invoice billed abroad');
});
