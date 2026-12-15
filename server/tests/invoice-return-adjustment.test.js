// =============================================
// Defective Machine Replacement / Old Machine Return.
//
// Covers the ten cases the feature was asked for, and ONE MORE that
// matters more than any of them: that the net-of-exchange deduction is
// built, correct, and NOT IN FORCE.
//
// Why that last one is a test and not a comment: the owner's instruction
// of 15 December 2026 is that the trade-in is recorded but does not reduce
// the taxable value until a CA confirms the treatment in writing. A
// treatment that is "off by convention" turns on by accident. These tests
// fail if it ever becomes reachable by default.
//
// The GST engine used here is the application's own calcGST, loaded out of
// client/js/utilities/utils.js in a sandbox rather than copied. A copy
// would be a second splitter, which is exactly what the invoice code says
// must not exist.
// =============================================

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
// Newlines normalised on read. These files are stored CRLF on this
// machine, and an anchor written with \n would silently miss.
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const rules = require(path.join(ROOT, 'shared', 'return-adjustment-rules.js'));

const MIGRATION = rd('server', 'db', 'migrations', 'migration_invoice_return_adjustments.sql');
const SCHEMA = rd('server', 'db', 'schema', 'schema.sql');
const SERVICE = rd('server', 'src', 'services', 'return-adjustments.js');
const ROUTE = rd('server', 'src', 'routes', 'invoices.js');
const ENTRY = rd('client', 'js', 'pages', 'invoice-entry.js');
const ITEMS = rd('client', 'js', 'pages', 'invoice-items.js');
const PDF = rd('client', 'js', 'pages', 'invoice-pdf.js');
const PAGE = rd('invoice.html');
const MANIFEST = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));

// ── The real GST engine, not a copy ──────────────────────────────────
function loadCalcGST() {
  const store = {};
  const ls = {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; }, clear: () => {}
  };
  const el = () => ({
    style: {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {}, addEventListener() {}, setAttribute() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    innerHTML: '', textContent: '', value: ''
  });
  const doc = {
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    createElement: el, body: el(), head: el(), addEventListener() {}
  };
  const sb = {
    console, document: doc, localStorage: ls, sessionStorage: ls,
    setTimeout, clearTimeout, setInterval, clearInterval, Intl,
    navigator: { userAgent: 'node' }, location: { href: 'http://localhost/' },
    fetch: () => Promise.reject(new Error('no network in tests'))
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { timeout: 10000 });
  assert.equal(typeof sb.calcGST, 'function', 'calcGST must load from utils.js');
  return sb.calcGST;
}
const calcGST = loadCalcGST();

// The brief's worked example.
const NEW_MACHINE = 75000;
const RETURN_VALUE = 55000;
const RATE = 18;

// ── 1. Replacement disabled — nothing changes ────────────────────────

test('RA1 with no trade-in at all, the invoice is exactly what it always was', () => {
  const plain = calcGST(NEW_MACHINE, RATE, 'intrastate');
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: 0,
    gstRate: RATE, supplyType: 'intrastate', calcGST,
    treatment: rules.DEFAULT_TREATMENT
  });
  assert.equal(got.taxableAmount, 75000);
  assert.equal(got.gstAmount, plain.cgst + plain.sgst);
  assert.equal(got.totalAmount, 88500);
  assert.equal(got.appliedAdjustment, 0);
});

// ── 2/3/4. The requested calculation — built, correct, and NOT ON ────

test('RA2 the net-of-exchange path computes 75000 - 55000 = 20000 taxable', () => {
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: RETURN_VALUE,
    gstRate: RATE, supplyType: 'intrastate', calcGST,
    treatment: rules.TREATMENTS.NET_OF_EXCHANGE
  });
  assert.equal(got.taxableAmount, 20000);
  assert.equal(got.appliedAdjustment, 55000);
  assert.equal(got.recordedAdjustment, 55000);
});

test('RA3 GST on that 20000 at 18% is 3600, and the total is 23600', () => {
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: RETURN_VALUE,
    gstRate: RATE, supplyType: 'intrastate', calcGST,
    treatment: rules.TREATMENTS.NET_OF_EXCHANGE
  });
  assert.equal(got.gstAmount, 3600);
  assert.equal(got.totalAmount, 23600);
});

test('RA4 the CGST/SGST split is exact and adds up to the tax charged', () => {
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: RETURN_VALUE,
    gstRate: RATE, supplyType: 'intrastate', calcGST,
    treatment: rules.TREATMENTS.NET_OF_EXCHANGE
  });
  assert.equal(got.cgst, 1800);
  assert.equal(got.sgst, 1800);
  assert.equal(got.igst, 0);
  assert.equal(got.cgst + got.sgst + got.igst, got.gstAmount,
    'the tax charged must BE the sum of the split, never a separate rounding');
  assert.equal(got.taxableAmount + got.gstAmount, got.totalAmount);
});

test('RA4b interstate puts the whole tax in IGST and still adds up', () => {
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: RETURN_VALUE,
    gstRate: RATE, supplyType: 'interstate', calcGST,
    treatment: rules.TREATMENTS.NET_OF_EXCHANGE
  });
  assert.equal(got.igst, 3600);
  assert.equal(got.cgst, 0);
  assert.equal(got.sgst, 0);
  assert.equal(got.totalAmount, 23600);
});

// The half-paisa case the invoice code warns about. calcGST's own
// gstAmount and the sum of its split disagree by a paisa here; the module
// must follow the split, or the printed totals column stops adding up.
test('RA4c on a half-paisa amount the tax follows the split, not calcGST', () => {
  const raw = calcGST(55.40, 12, 'intrastate');
  assert.equal(raw.gstAmount, 6.65, 'precondition: the one-step figure rounds up');
  assert.equal(raw.cgst + raw.sgst, 6.64, 'precondition: the split sums lower');
  const got = rules.figuresFor({
    taxableAmount: 55.40, adjustmentTotal: 0,
    gstRate: 12, supplyType: 'intrastate', calcGST,
    treatment: rules.DEFAULT_TREATMENT
  });
  assert.equal(got.gstAmount, 6.64);
  assert.equal(got.totalAmount, 62.04);
});

// ── THE IMPORTANT ONE ────────────────────────────────────────────────

test('RA5 the default treatment records the trade-in and deducts NOTHING', () => {
  const got = rules.figuresFor({
    taxableAmount: NEW_MACHINE, adjustmentTotal: RETURN_VALUE,
    gstRate: RATE, supplyType: 'intrastate', calcGST
    // no treatment passed: the default is what a caller gets
  });
  assert.equal(got.treatment, rules.TREATMENTS.RECORD_ONLY);
  assert.equal(got.recordedAdjustment, 55000, 'the value is still recorded');
  assert.equal(got.appliedAdjustment, 0, 'and nothing is taken off the tax base');
  assert.equal(got.taxableAmount, 75000, 'GST is charged on the full value');
  assert.equal(got.gstAmount, 13500);
  assert.equal(got.totalAmount, 88500);
});

test('RA5b the net path is unreachable without BOTH environment variables', () => {
  assert.equal(rules.activeTreatment({}), rules.TREATMENTS.RECORD_ONLY);
  assert.equal(rules.activeTreatment({ GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange' }),
    rules.TREATMENTS.RECORD_ONLY, 'asking for it is not enough');
  assert.equal(rules.activeTreatment({ GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes' }),
    rules.TREATMENTS.RECORD_ONLY, 'approving nothing is not enough');
  assert.equal(rules.activeTreatment({
    GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange',
    GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes'
  }), rules.TREATMENTS.NET_OF_EXCHANGE, 'both together, and only both');
  assert.equal(rules.deductionIsApproved({}), false);
});

test('RA5c no request field can turn the deduction on', () => {
  // activeTreatment reads an environment, never a payload. If this ever
  // starts reading req.body, an invoice could carry its own tax treatment.
  assert.match(SERVICE, /activeTreatment\(env \|\| process\.env\)/);
  assert.doesNotMatch(SERVICE, /activeTreatment\(\s*(req|body|payload)/);
  assert.doesNotMatch(ROUTE, /GST_RETURN_ADJUSTMENT/,
    'the route must not read the flag itself; one decision point only');
});

test('RA5d the server refuses to save rather than half-apply the treatment', () => {
  // The net path is now BUILT end to end, so the old "not implemented"
  // refusal is gone and the guarantee is stronger: the server derives the
  // deduction itself and refuses any invoice whose stored lines or header
  // do not follow from it. See invoice-return-adjustment-net.test.js.
  assert.doesNotMatch(SERVICE, /return_adjustment_treatment_not_implemented/,
    'the unbuilt-treatment refusal should be gone now the path exists');
  assert.match(SERVICE, /allocateAdjustments/,
    'the server must derive the deduction from the rows it stored');
  assert.match(ROUTE, /return_adjustment_line_mismatch/,
    'and refuse a line that did not actually have the credit taken off');
  assert.match(ROUTE, /return_adjustment_total_mismatch/,
    'and refuse a header that does not follow from the lines');
  // Still off by default, which is what makes all of the above moot in
  // production until a CA says otherwise.
  assert.equal(rules.activeTreatment({}), rules.TREATMENTS.RECORD_ONLY);
});

// ── 5. Over-value is refused ─────────────────────────────────────────

test('RA6 a return worth more than the machine it is offset against is refused', () => {
  const v = rules.validateReturnLine(
    { machine_name: 'Old Press', quantity: 1, condition: 'DEFECTIVE', return_value: 80000 },
    NEW_MACHINE);
  assert.equal(v.valid, false);
  assert.equal(v.field, 'return_value');
  assert.match(v.message, /cannot exceed/i);
});

test('RA6b exactly equal is allowed; negative, zero-quantity and bad condition are not', () => {
  const ok = rules.validateReturnLine(
    { machine_name: 'Old Press', quantity: 1, condition: 'DEFECTIVE', return_value: NEW_MACHINE },
    NEW_MACHINE);
  assert.equal(ok.valid, true);

  assert.equal(rules.validateReturnLine(
    { machine_name: '', quantity: 1, condition: 'DEFECTIVE', return_value: 10 }, 100).valid, false);
  assert.equal(rules.validateReturnLine(
    { machine_name: 'X', quantity: 0, condition: 'DEFECTIVE', return_value: 10 }, 100).valid, false);
  assert.equal(rules.validateReturnLine(
    { machine_name: 'X', quantity: 1, condition: 'SELLABLE', return_value: 10 }, 100).valid, false);
  assert.equal(rules.validateReturnLine(
    { machine_name: 'X', quantity: 1, condition: 'DEFECTIVE', return_value: -1 }, 100).valid, false);
});

test('RA6c the ceiling is enforced even though it changes no tax today', () => {
  // Under record_only an over-value row would be harmless arithmetically.
  // It is still refused, because it would become a bad deduction the
  // moment the treatment ever changed.
  assert.match(ITEMS, /returnAdjustmentsProblem/);
  assert.match(SERVICE, /validateReturnLine/);
});

// ── 6. Saved correctly ───────────────────────────────────────────────

test('RA7 every field the brief asks for is captured, stored and read back', () => {
  for (const col of ['machine_name', 'brand_model', 'size_specification', 'quantity',
    'condition', 'return_value', 'reason', 'remarks']) {
    assert.match(MIGRATION, new RegExp('\\b' + col + '\\b'), 'migration is missing ' + col);
    assert.match(SCHEMA, new RegExp('\\b' + col + '\\b'), 'schema.sql is missing ' + col);
    assert.match(SERVICE, new RegExp(col), 'the service never writes ' + col);
  }
});

test('RA7b the trade-in is linked to the invoice AND to the new machine line', () => {
  assert.match(MIGRATION, /invoice_id UUID NOT NULL/);
  assert.match(MIGRATION, /invoice_type TEXT NOT NULL CHECK \(invoice_type IN \('b2b','b2c'\)\)/);
  assert.match(MIGRATION, /invoice_item_id UUID REFERENCES invoice_items\(id\) ON DELETE SET NULL/);
});

test('RA7c the line link survives an edit, because lines are addressed by position', () => {
  // invoice_items.id is new after every save; an id captured when the form
  // opened is stale by the time it comes back.
  assert.match(SERVICE, /function lineAt/);
  assert.match(SERVICE, /line_index/);
  assert.equal(rules.DEFAULT_TREATMENT, 'record_only');
  const items = [{ id: 'a', taxable_value: 10 }, { id: 'b', taxable_value: 20 }];
  const svc = require(path.join(ROOT, 'server', 'src', 'services', 'return-adjustments.js'));
  assert.equal(svc.lineAt(items, 1).id, 'b');
  assert.equal(svc.lineAt(items, 9), null, 'out of range is null, not a crash');
  assert.equal(svc.lineAt(items, null), null);
});

test('RA7d the database itself refuses an unapproved deduction', () => {
  // Not merely the application. A row claiming record_only cannot also
  // claim to have reduced the tax base.
  assert.match(MIGRATION, /tax_treatment <> 'record_only' OR applied_adjustment = 0/);
  assert.match(SCHEMA, /tax_treatment <> 'record_only' OR applied_adjustment = 0/);
  assert.match(MIGRATION, /applied_adjustment <= return_value/);
});

// ── 7. Never sellable stock ──────────────────────────────────────────

test('RA8 a returned machine never reaches sellable stock', () => {
  // No stock table is written, no ledger helper is called, and the
  // conditions are deliberately not the stock_serials vocabulary.
  for (const forbidden of ['stock_serials', 'stock_balances', 'stock_movements',
    'applyStockDelta', 'products']) {
    assert.doesNotMatch(SERVICE, new RegExp(forbidden),
      'the service must not touch ' + forbidden);
  }
  assert.doesNotMatch(MIGRATION, /REFERENCES\s+products/);
  assert.doesNotMatch(MIGRATION, /REFERENCES\s+stock_serials/);
  assert.deepEqual(rules.CONDITIONS, ['DEFECTIVE', 'DAMAGED', 'REPAIR_PENDING']);
  assert.ok(!rules.CONDITIONS.includes('AVAILABLE'));
});

test('RA8b it does not touch the Asset Register or its pending Phase 2 work', () => {
  for (const forbidden of ['assets', 'asset_categories', 'capitalis']) {
    assert.doesNotMatch(SERVICE, new RegExp(forbidden, 'i'));
    assert.doesNotMatch(MIGRATION, new RegExp(forbidden, 'i'));
  }
});

// ── 8. The printed invoice ───────────────────────────────────────────

test('RA9 the PDF prints both machines and the recorded adjustment', () => {
  assert.match(PDF, /function returnAdjustmentLines/);
  assert.match(PDF, /MACHINE RECEIVED IN EXCHANGE/);
  assert.match(PDF, /Total Return Adjustment Recorded/);
  assert.match(PDF, /return_adjustments: returnAdjustments/);
  // Height reserved, or the block would be drawn over the signature.
  assert.match(PDF, /returnBlockH/);
  assert.match(PDF, /bankBlockH \+ warrantyBlockH \+ returnBlockH/);
});

test('RA9b the PDF never prints it as a deduction, and never inside the totals column', () => {
  // "Less:" in the totals column would state an arithmetic that did not
  // happen - every row in that column adds up down it.
  assert.doesNotMatch(PDF, /totalsRows\.push\(\[\s*['"]Less:/);
  assert.doesNotMatch(PDF, /totalsRows\.push\(\[[^\]]*[Rr]eturn [Aa]djust/);
  assert.match(PDF, /NOT been/, 'the document must say the amount was not deducted');
});

// ── 9. Existing invoices unaffected ──────────────────────────────────

test('RA10 an invoice with no trade-in sends exactly what it always sent', () => {
  // undefined, so JSON.stringify drops the key entirely.
  assert.match(ENTRY, /if \(!returnAdjEnabled\(\) \|\| !returnAdjRows\.length\) return undefined;/);
  assert.match(ITEMS, /return_adjustments: typeof collectReturnAdjustments === 'function'/);
});

test('RA10b the save route computes no total from the trade-in', () => {
  // The call sits after every total is settled and its result goes only to
  // the response, never into the header or the lines.
  assert.match(ROUTE, /syncReturnAdjustmentsForInvoice\(/);
  // `exchange` joined the response when the old machine started being
  // recorded as part payment. It reports what the PAYMENTS ledger now says
  // — paid, balance, status — and like returnAdjustments it is response
  // only. The guarantee below is what matters and is unchanged: neither
  // result is ever written back into the header or the lines.
  assert.match(ROUTE,
    /res\.json\(\{ invoiceId, invoiceNumber, warranty, serials, returnAdjustments, exchange \}\)/);
  // The trade-in must not reach any tax or total column of the invoice.
  for (const forbidden of [
    /taxable_amount\s*=\s*[^;]*returnAdjustments/,
    /total_amount\s*=\s*[^;]*returnAdjustments/,
    /returnAdjustments[^;\n]*=>\s*header/
  ]) {
    assert.doesNotMatch(ROUTE, forbidden,
      'the trade-in result must never be written into the header');
  }
  const call = ROUTE.indexOf('syncReturnAdjustmentsForInvoice(\n');
  const commit = ROUTE.indexOf("await client.query('COMMIT')", call);
  assert.ok(call > 0 && commit > call, 'it must run inside the transaction, before COMMIT');
});

test('RA10c deleting an invoice takes its trade-ins with it', () => {
  assert.match(ROUTE, /DELETE FROM invoice_return_adjustments WHERE invoice_id = \$1/);
  // Before the lines: the link is SET NULL, so clearing lines first would
  // strand these rows with nothing to collect them.
  const del = ROUTE.indexOf('DELETE FROM invoice_return_adjustments');
  const delItems = ROUTE.indexOf('DELETE FROM invoice_items WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3', del);
  assert.ok(del > 0 && delItems > del);
});

// ── Deploy order: the code may land before the migration ─────────────
//
// The code reaches a server by a deploy and the table by someone running
// SQL. Nothing forces the order. These run against a REAL connection with
// the table genuinely absent, because the hazard is invisible to any test
// whose database already has it - which is every other test here.

const { Client } = require(path.join(ROOT, 'server', 'node_modules', 'pg'));
const DBURL = process.env.STOCK_TEST_DATABASE_URL;

test('RA17 an ordinary invoice still saves on a database without the table', { skip: !DBURL }, async () => {
  const svc = require(path.join(ROOT, 'server', 'src', 'services', 'return-adjustments.js'));
  const c = new Client({ connectionString: DBURL });
  await c.connect();
  try {
    assert.notEqual((await c.query('SELECT current_database() d')).rows[0].d, 'gst_invoicing',
      'refusing to run against the development database');
    await c.query('BEGIN');
    // Hide the table from this transaction only. ROLLBACK puts it back.
    await c.query('ALTER TABLE invoice_return_adjustments RENAME TO _ra_hidden_for_test');
    assert.equal(await svc.tableExists(c), false, 'precondition: the table must look absent');

    // No trade-in: the save path must not raise, and must not DELETE.
    const out = await svc.syncReturnAdjustmentsForInvoice(
      c, '00000000-0000-0000-0000-000000000001', 'b2b',
      '00000000-0000-0000-0000-000000000002', {}, [], {});
    assert.equal(out.count, 0);
    assert.equal(out.skipped, 'table_absent');

    // And reading is empty rather than an error.
    assert.deepEqual(await svc.readReturnAdjustmentsForInvoice(
      c, '00000000-0000-0000-0000-000000000001', 'b2b',
      '00000000-0000-0000-0000-000000000002'), []);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
});

test('RA18 but a real trade-in is refused loudly, never silently dropped', { skip: !DBURL }, async () => {
  const svc = require(path.join(ROOT, 'server', 'src', 'services', 'return-adjustments.js'));
  const c = new Client({ connectionString: DBURL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE invoice_return_adjustments RENAME TO _ra_hidden_for_test');
    const body = { return_adjustments: [
      { machine_name: 'Old Press', quantity: 1, condition: 'DEFECTIVE', return_value: 55000 }] };
    await assert.rejects(
      () => svc.syncReturnAdjustmentsForInvoice(
        c, '00000000-0000-0000-0000-000000000001', 'b2b',
        '00000000-0000-0000-0000-000000000002', body, [], {}),
      err => {
        assert.equal(err.code, 'return_adjustments_table_missing');
        assert.equal(err.status, 503);
        assert.match(err.message, /has not been migrated/);
        return true;
      },
      'a captured machine must never be dropped in silence'
    );
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
});

test('RA19 the guard exists on both paths, and matches the one in invoices.js', () => {
  assert.match(SERVICE, /async function tableExists/);
  assert.match(SERVICE, /to_regclass\(\$1\)/);
  // Both entry points check before touching the table.
  const sync = SERVICE.indexOf('async function syncReturnAdjustmentsForInvoice');
  const del = SERVICE.indexOf('DELETE FROM invoice_return_adjustments', sync);
  const guard = SERVICE.indexOf('await tableExists(client)', sync);
  assert.ok(guard > sync && guard < del,
    'the existence check must come BEFORE the unconditional delete');
  assert.match(SERVICE, /if \(!\(await tableExists\(client\)\)\) return \[\];/);
});

// ── Wiring ───────────────────────────────────────────────────────────

test('RA11 the migration is registered, and ordered by what it depends on', () => {
  const order = MANIFEST.order;
  assert.ok(order.includes('migration_invoice_return_adjustments.sql'),
    'an unregistered migration never runs');
  assert.equal(new Set(order).size, order.length, 'no duplicates');

  // NOT last, deliberately. This migration needs only users and
  // invoice_items, both of which long predate the Asset Register, so it is
  // registered before migration_asset_capitalisation.sql - which genuinely
  // does depend on the Phase 1 assets table and asserts its own last place.
  // Appending after it instead would have broken that, for no dependency
  // this table actually has.
  const mine = order.indexOf('migration_invoice_return_adjustments.sql');
  const items = order.indexOf('migration_purchases.sql');
  assert.ok(mine > items, 'it must follow the migrations that build what it references');
  const cap = order.indexOf('migration_asset_capitalisation.sql');
  if (cap !== -1) {
    assert.ok(mine < cap, 'it must not displace the Asset Register migration from last place');
  }
});

test('RA12 schema.sql declares the table after invoice_items, which it references', () => {
  const items = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS invoice_items (');
  const mine = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS invoice_return_adjustments (');
  assert.ok(items > 0 && mine > items, 'a forward reference would not build');
});

test('RA13 user_id is RESTRICT, never CASCADE', () => {
  // One user delete must not take a filed invoice's trade-in with it.
  assert.match(MIGRATION, /user_id UUID REFERENCES users\(id\) ON DELETE RESTRICT NOT NULL/);
  assert.match(SCHEMA, /user_id UUID REFERENCES users\(id\) ON DELETE RESTRICT NOT NULL,\s*\n\s*created_by UUID REFERENCES users\(id\) ON DELETE SET NULL,\s*\n\s*\n?\s*--[\s\S]{0,200}?invoice_id UUID NOT NULL,\s*\n\s*invoice_type TEXT NOT NULL CHECK \(invoice_type IN \('b2b','b2c'\)\)/);
});

test('RA14 the page loads the shared rules and offers the section', () => {
  assert.match(PAGE, /shared\/return-adjustment-rules\.js\?v=\d+/);
  assert.match(PAGE, /id="returnAdjToggle"/);
  assert.match(PAGE, /id="returnAdjRows"/);
  assert.match(PAGE, /Defective Machine Replacement \/ Old Machine Return/);
  // The screen must say what it is before anyone types a number into it.
  assert.match(PAGE, /does not reduce GST/i);
});

test('RA15 the rules module is the only place the treatment is DECIDED', () => {
  const RULES = rd('shared', 'return-adjustment-rules.js');
  assert.match(RULES, /Rule 27/, 'the reason must be written down where the switch is');

  // The decision is one function, reading an environment, in one file.
  // Other files may ASK it (auth.js discloses the answer to the browser,
  // invoice-items.js reads what was disclosed) but none may compute it.
  // What is forbidden is a second definition of when the deduction is on.
  const MAY_NOT_DECIDE = [
    ['invoice-entry.js', ENTRY], ['invoice-items.js', ITEMS],
    ['invoice-pdf.js', PDF], ['invoices.js', ROUTE]
  ];
  for (const [name, f] of MAY_NOT_DECIDE) {
    assert.doesNotMatch(f, /GST_RETURN_ADJUSTMENT_CA_APPROVED/,
      name + ' must not read the approval flag - only the rules module may');
    assert.doesNotMatch(f, /function\s+activeTreatment/,
      name + ' must not define its own activeTreatment');
  }

  // Exactly one definition of activeTreatment exists in the shared module.
  assert.equal((RULES.match(/function activeTreatment/g) || []).length, 1);

  // The service and auth.js both call it rather than reimplementing it.
  assert.match(SERVICE, /rules\.activeTreatment\(/);
  assert.match(rd('server', 'src', 'routes', 'auth.js'),
    /returnAdjustmentRules\.activeTreatment\(process\.env\)/,
    'auth.js must ASK the rules module, not decide for itself');
});

// ── 10. E-way bills untouched ────────────────────────────────────────

test('RA16 e-way bill behaviour is not changed and none is generated', () => {
  assert.doesNotMatch(SERVICE, /eway/i);
  assert.doesNotMatch(MIGRATION, /eway/i);
  assert.doesNotMatch(rd('shared', 'return-adjustment-rules.js'), /eway/i);
});
