// New Purchase — the freight the VENDOR billed, and the rate they billed it at.
//
// A purchase is a copy of the vendor's bill, so unlike a tax invoice (where
// this business sets the rate and the server derives it from the principal
// supply) the rate here is a stored fact the person picks from the app's own
// slab list. These pin: the opt-in, the rate list, that freight joins the
// purchase exactly once, the CGST/SGST vs IGST split, Round Off and Amount in
// Words, that product lines are untouched, old records opening unchanged, and
// that the server re-derives the tax instead of trusting the browser.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const GRID = rd('client', 'js', 'pages', 'purchase-items.js');
const ENTRY = rd('client', 'js', 'pages', 'purchase-entry.js');
const ROUTE = rd('server', 'src', 'routes', 'purchases.js');

const PRODUCTS = [
  { id: 'p1', name: 'Chapathi Press Machine', hsn_code: '84388090', unit: 'PCS', gst_percentage: 18, default_rate: 15000 },
  { id: 'p2', name: 'Dough Kneader', hsn_code: '84381010', unit: 'KGS', gst_percentage: 12, default_rate: 38000 }
];

// A browser-shaped sandbox holding the grid, with just enough DOM for the
// totals box to be written into and read back.
function load({ transport = true, supply = 'intrastate' } = {}) {
  const noop = () => {};
  const els = {};
  const focused = [];
  const mk = id => ({ id, value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, appendChild: noop, querySelector: () => null, querySelectorAll: () => [],
    focus: () => focused.push(id), select: noop });
  const el = id => els[id] || (els[id] = mk(id));
  const sent = [];
  const sb = {
    console, Math, Date, JSON, Number, String, Array, Object, RegExp, Intl, Promise, Error, Set, Map,
    parseInt, parseFloat, isNaN, isFinite, URLSearchParams,
    navigator: { userAgent: 'node' }, location: { href: '', search: '', hostname: 'x' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { addEventListener: noop, getElementById: el, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => mk('_new'), body: mk('_body'), head: mk('_head'), documentElement: mk('_doc') },
    showToast: noop, handleApiError: noop,
    apiFetch: async (url, opts) => { sent.push({ url, body: JSON.parse(opts.body) }); return { id: 'pur1' }; },
    loadProductsList: async () => PRODUCTS,
    findProductByName: () => null
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  // utils.js declares a REAL showToast, which replaces the stub above the
  // moment it is evaluated. Re-bind it afterwards, and keep what it was
  // asked to say so the refusals can be asserted rather than assumed.
  const toasts = [];
  sb.showToast = (text, kind) => { toasts.push({ text, kind }); };
  vm.runInContext(GRID, sb, { filename: 'purchase-items.js' });
  // The grid declares these with `let`, so they are lexical bindings inside
  // the script rather than properties of the sandbox object.
  vm.runInContext(`purchTransportOn = ${!!transport}; purchUnitSelect = true;`, sb);
  el('purchSupply').value = supply;
  // What the browser does when the shell renders: the <option selected> in
  // the markup becomes the select's value. There is no default rate, so
  // that is the placeholder: '' until someone chooses.
  if (transport) el('purchItemsTransportRate').value = '';
  const run = code => vm.runInContext(code, sb);
  const setCharge = v => { el('purchItemsTransportCharge').value = String(v); };
  const setRate = v => { el('purchItemsTransportRate').value = String(v); };
  // One product line, priced so the arithmetic is checkable by hand.
  const line = (gstPct = 18, taxable = 10000) => run(`
    purchItems = [{ rowId: 'prow1', product_id: 'p1', product_name: 'Chapathi Press Machine',
      hsn_code: '84388090', unit: 'PCS', quantity: 1, rate: ${taxable}, discount_percentage: 0,
      gst_percentage: ${gstPct}, taxable_value: ${taxable} }];
    recalcAllPurchRows();`);
  const rollups = () => JSON.parse(run('JSON.stringify(computePurchRollups())'));
  return { sb, run, els, sent, setCharge, setRate, line, rollups, toasts, focused };
}

const optionsOf = html => [...html.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)<\/option>/g)]
  .map(m => [m[1], m[3], !!m[2]]);

// ── Opt-in ────────────────────────────────────────────────────────────

test('PT1 New Purchase opts in; Purchase Order entry and Purchase Returns do not', () => {
  assert.match(rd('client', 'js', 'pages', 'purchase-entry.js'),
    /await initPurchaseItems\(user\.id, 'purchase', \{ unitSelect: true, transport: true \}\);/);
  assert.match(rd('client', 'js', 'pages', 'purchase-order-entry.js'),
    /await initPurchaseItems\(poUser\.id, 'purchase'\);/);
  assert.match(rd('client', 'js', 'pages', 'purchase-returns.js'),
    /await initPurchaseItems\(user\.id, 'return'\);/);
  assert.match(GRID, /purchTransportOn = !!\(options && options\.transport\);/);
});

test('PT2 the field renders only for the form that opted in', () => {
  const on = load({ transport: true });
  on.run("renderPurchItemsSectionShell('purchItemsSection');");
  const shellOn = on.els['purchItemsSection'].innerHTML;
  assert.ok(shellOn.includes('id="purchItemsTransportCharge"'), 'New Purchase shows the charge box');
  assert.ok(shellOn.includes('id="purchItemsTransportRate"'), 'New Purchase shows the rate select');

  const off = load({ transport: false });
  off.run("renderPurchItemsSectionShell('purchItemsSection');");
  const shellOff = off.els['purchItemsSection'].innerHTML;
  assert.ok(!shellOff.includes('purchItemsTransportCharge'), 'the shared grid shows nothing');
  assert.ok(!shellOff.includes('purchItemsTransportRate'), 'the shared grid shows nothing');
  // Everything else about the box is untouched by the opt-out.
  for (const id of ['purchItemsSubtotal', 'purchItemsGstAmt', 'purchItemsRoundOff',
    'purchItemsGrandTotal', 'purchItemsAmountWords']) {
    assert.ok(shellOff.includes(id), 'the totals box still has ' + id);
  }
});

test('PT3 the rate select opens on "Select GST Rate" — no rate is ever defaulted', () => {
  const g = load();
  const slabs = JSON.parse(g.run('JSON.stringify(GST_RATE_SLABS)'));
  const opts = optionsOf(g.run('purchTransportRateOptionsHtml(null)'));

  assert.strictEqual(opts[0][0], '', 'the first option carries no value');
  assert.strictEqual(opts[0][1], 'Select GST Rate');
  assert.strictEqual(opts[0][2], true, 'and it is the one selected');
  assert.deepStrictEqual(opts.slice(1).map(o => Number(o[0])), slabs, 'then every slab, in order');
  assert.deepStrictEqual(opts.slice(1).map(o => o[1]), slabs.map(r => r + '%'));
  assert.deepStrictEqual(opts.filter(o => o[2]).map(o => o[0]), [''], 'exactly one selected, and it is the placeholder');
  assert.ok(slabs.includes(0), '0% is offered like any other rate — freight is not always taxed');

  // The shell itself opens on the placeholder, not on a number.
  g.run("renderPurchItemsSectionShell('purchItemsSection');");
  const shell = g.els['purchItemsSection'].innerHTML;
  assert.ok(shell.includes('<option value="" selected>Select GST Rate</option>'),
    'the rendered page opens unchosen');
  assert.ok(!/PURCH_TRANSPORT_DEFAULT_RATE/.test(GRID), 'the 18% default is gone from the source');

  // Choosing a rate marks that one, and only that one.
  const chosen = optionsOf(g.run('purchTransportRateOptionsHtml(5)'));
  assert.deepStrictEqual(chosen.filter(o => o[2]).map(o => o[0]), ['5']);
});

// ── Calculation ───────────────────────────────────────────────────────

test('PT4 no freight: every figure is the one the purchase has always produced', () => {
  const withField = load({ transport: true });
  withField.line(18, 10000);
  const a = withField.rollups();

  const without = load({ transport: false });
  without.line(18, 10000);
  const b = without.rollups();

  assert.strictEqual(a.taxable_amount, 10000);
  assert.strictEqual(a.gst_amount, 1800);
  assert.strictEqual(a.total_amount, 11800);
  // Bit for bit the same totals as the grid that has no field at all.
  for (const k of ['taxable_amount', 'gst_percentage', 'gst_amount', 'igst', 'cgst', 'sgst', 'total_amount', 'round_off']) {
    assert.strictEqual(a[k], b[k], k + ' is unchanged by the field existing');
  }
  // Nothing billed stores NULL, never 0 — they are different facts.
  assert.strictEqual(a.transport_charge, null);
  assert.strictEqual(a.transport_gst_rate, null);
  assert.strictEqual(a.transport_gst_amount, null);
});

test('PT5 intrastate: freight GST splits CGST/SGST and joins the totals once', () => {
  const g = load({ supply: 'intrastate' });
  g.line(18, 10000);
  g.setCharge(1000);
  g.setRate(18);
  const r = g.rollups();

  assert.strictEqual(r.transport_charge, 1000);
  assert.strictEqual(r.transport_gst_rate, 18);
  assert.strictEqual(r.transport_gst_amount, 180, '1000 at 18%');
  // Taxable base: products 10000 + freight 1000.
  assert.strictEqual(r.taxable_amount, 11000);
  // Tax: product 1800 (900+900) + freight 180 (90+90).
  assert.strictEqual(r.cgst, 990);
  assert.strictEqual(r.sgst, 990);
  assert.strictEqual(r.igst, 0);
  assert.strictEqual(r.gst_amount, 1980);
  assert.strictEqual(r.total_amount, 12980);
  // Counted once, not twice: base + tax must equal the total exactly.
  assert.strictEqual(round2(r.taxable_amount + r.gst_amount), 12980);
});

test('PT6 interstate: freight GST is all IGST, following the purchase supply type', () => {
  const g = load({ supply: 'interstate' });
  g.line(18, 10000);
  g.setCharge(1000);
  g.setRate(18);
  const r = g.rollups();

  assert.strictEqual(r.igst, 1980, 'product 1800 + freight 180');
  assert.strictEqual(r.cgst, 0);
  assert.strictEqual(r.sgst, 0);
  assert.strictEqual(r.transport_gst_amount, 180);
  assert.strictEqual(r.total_amount, 12980);
});

test('PT7 the vendor\'s own rate is used, not the products\' rate', () => {
  // Products at 12%, freight the vendor billed at 5% — a real bill, and the
  // credit claimed has to match it.
  const g = load({ supply: 'intrastate' });
  g.line(12, 10000);
  g.setCharge(2000);
  g.setRate(5);
  const r = g.rollups();

  assert.strictEqual(r.transport_gst_rate, 5);
  assert.strictEqual(r.transport_gst_amount, 100, '2000 at 5%, not at the products\' 12%');
  assert.strictEqual(r.taxable_amount, 12000);
  assert.strictEqual(r.gst_amount, 1300, 'product 1200 + freight 100');
  assert.strictEqual(r.total_amount, 13300);
});

test('PT8 product lines are not touched by freight — no double counting', () => {
  const g = load();
  g.line(18, 10000);
  const before = JSON.parse(g.run('JSON.stringify(purchItems)'));
  g.setCharge(1000);
  g.setRate(18);
  g.rollups();
  const after = JSON.parse(g.run('JSON.stringify(purchItems)'));
  assert.deepStrictEqual(after, before,
    'no line\'s Qty, Rate, Discount, GST%, Taxable Value or Total changes because freight was billed');

  // And the line total still sums to the product half of the header.
  const lineTotal = after.reduce((s, r) => s + r.total_amount, 0);
  assert.strictEqual(round2(lineTotal), 11800);
});

test('PT9 Round Off and Amount in Words follow the freight', () => {
  const g = load({ supply: 'intrastate' });
  // 10000 at 18% + freight 99.90 at 18% -> raw 13.00... pick figures that
  // do not land on a whole rupee, so Round Off has to move.
  g.line(18, 10000);
  g.setCharge(99.9);
  g.setRate(18);
  const r = g.rollups();

  const raw = round2(r.taxable_amount + r.gst_amount);
  assert.strictEqual(r.total_amount, Math.round(raw), 'Grand Total is the rounded raw total');
  assert.strictEqual(r.round_off, round2(r.total_amount - raw), 'Round Off is the difference it rounded by');
  assert.notStrictEqual(r.round_off, 0, 'these figures genuinely need rounding');
  // Words are written from the Grand Total that includes freight.
  assert.strictEqual(g.els['purchItemsAmountWords'].textContent,
    vmWords(g, r.total_amount));
  // And the on-screen freight GST line shows the figure.
  assert.strictEqual(g.els['purchItemsTransportGst'].textContent, formatNumIn(g, r.transport_gst_amount));
});

test('PT10 changing the charge or the rate recalculates immediately', () => {
  const g = load();
  g.line(18, 10000);
  g.setCharge(1000);
  g.setRate(18);
  g.run('onPurchTransportInput()');
  assert.strictEqual(g.rollups().total_amount, 12980);

  g.setRate(5);
  g.run('onPurchTransportInput()');
  const atFive = g.rollups();
  assert.strictEqual(atFive.transport_gst_amount, 50);
  assert.strictEqual(atFive.total_amount, 12850, '10000+1000 base, 1800+50 tax');

  g.setCharge(2000);
  g.run('onPurchTransportInput()');
  const bigger = g.rollups();
  assert.strictEqual(bigger.transport_charge, 2000);
  assert.strictEqual(bigger.transport_gst_amount, 100);
  assert.strictEqual(bigger.total_amount, 13900);
});

test('PT11 blank is not zero: a typed 0 is a real decision and is stored', () => {
  const g = load();
  g.line(18, 10000);

  g.setCharge('');
  assert.strictEqual(g.rollups().transport_charge, null, 'blank stores NULL — no freight was billed');

  g.setCharge(0);
  const zero = g.rollups();
  assert.strictEqual(zero.transport_charge, 0, 'a typed 0 stores 0 — freight was billed and was free');
  assert.strictEqual(zero.transport_gst_amount, 0);
  assert.strictEqual(zero.total_amount, 11800, 'a free delivery moves no total');
  // A zero charge needs no rate, so none is required and none is invented.
  assert.strictEqual(zero.transport_gst_rate, null);
  assert.strictEqual(g.run('validatePurchaseItems()'), true, 'and it saves');

  // A rate picked alongside a zero charge is kept as the decision it was.
  g.setRate(0);
  assert.strictEqual(g.rollups().transport_gst_rate, 0);
  assert.strictEqual(g.rollups().transport_gst_amount, 0);
});

test('PT11b a billed charge cannot be saved until a rate is chosen', () => {
  const g = load();
  g.line(18, 10000);
  g.setCharge(1000);          // rate still on the placeholder
  assert.strictEqual(g.run('purchTransportRate()'), null, 'nothing chosen yet');
  assert.strictEqual(g.run('validatePurchaseItems()'), false, 'the save is blocked');
  assert.deepStrictEqual(g.toasts.at(-1),
    { text: 'Choose the GST rate the vendor charged on transport.', kind: 'error' },
    'and the person is told which field to fix — the same words the server uses');
  assert.strictEqual(g.focused.at(-1), 'purchItemsTransportRate', 'and taken to it');

  // Blocked, and nothing silently taxed in the meantime.
  const blocked = g.rollups();
  assert.strictEqual(blocked.transport_gst_amount, 0, 'no rate means no tax is guessed');
  assert.strictEqual(blocked.transport_gst_rate, null);

  g.setRate(5);
  assert.strictEqual(g.run('validatePurchaseItems()'), true, 'choosing a rate unblocks it');
  assert.strictEqual(g.rollups().transport_gst_amount, 50);
});

test('PT11c 0% is a real choice: a taxed-at-nothing charge saves and adds no tax', () => {
  const g = load();
  g.line(18, 10000);
  g.setCharge(1000);
  g.setRate(0);
  assert.strictEqual(g.run('validatePurchaseItems()'), true, '0% satisfies the rule');
  const r = g.rollups();
  assert.strictEqual(r.transport_gst_rate, 0, 'stored as the decision it is, not as "unchosen"');
  assert.strictEqual(r.transport_gst_amount, 0);
  assert.strictEqual(r.taxable_amount, 11000, 'the charge still joins the base');
  assert.strictEqual(r.gst_amount, 1800, 'and adds nothing to the tax');
  assert.strictEqual(r.total_amount, 12800);
});

test('PT11d blank and zero charges never block the save', () => {
  const g = load();
  g.line(18, 10000);
  for (const charge of ['', '0', '-5', 'abc']) {
    g.setCharge(charge);
    assert.strictEqual(g.run('validatePurchaseItems()'), true,
      JSON.stringify(charge) + ' needs no rate');
  }
  // And the rule is inert on the forms that have no field at all.
  const off = load({ transport: false });
  off.line(18, 10000);
  assert.strictEqual(off.run('validatePurchaseItems()'), true);
});

test('PT12 a negative or unreadable charge is ignored rather than subtracted', () => {
  const g = load();
  g.line(18, 10000);
  for (const bad of ['-500', 'abc', '  ']) {
    g.setCharge(bad);
    const r = g.rollups();
    assert.strictEqual(r.transport_charge, null, JSON.stringify(bad) + ' reads as no freight');
    assert.strictEqual(r.total_amount, 11800, JSON.stringify(bad) + ' never reduces the total');
  }
});

// ── Old records, edit and reset ───────────────────────────────────────

test('PT13 a purchase saved before this field existed opens blank and totals unchanged', () => {
  const g = load();
  g.line(18, 10000);
  // Exactly what the three columns read as on a pre-migration row.
  g.run('restorePurchTransport({ id: "old1", total_amount: 11800 })');
  assert.strictEqual(g.els['purchItemsTransportCharge'].value, '', 'the box opens empty');
  const r = g.rollups();
  assert.strictEqual(r.transport_charge, null);
  assert.strictEqual(r.transport_gst_amount, null);
  assert.strictEqual(r.taxable_amount, 10000);
  assert.strictEqual(r.gst_amount, 1800);
  assert.strictEqual(r.total_amount, 11800, 'the stored total is reproduced exactly — re-saving changes nothing');

  // The rate stays unchosen too — none is invented for an old record.
  assert.deepStrictEqual(
    optionsOf(g.els['purchItemsTransportRate'].innerHTML).filter(o => o[2]).map(o => o[0]), [''],
    'the placeholder is what an old purchase opens on');
  assert.strictEqual(g.run('validatePurchaseItems()'), true,
    'and it saves without being made to pick a rate for freight it never had');

  // The same for an explicit NULL, which is what the API actually sends.
  g.run('restorePurchTransport({ transport_charge: null, transport_gst_rate: null, transport_gst_amount: null })');
  assert.strictEqual(g.els['purchItemsTransportCharge'].value, '');
  assert.strictEqual(g.rollups().total_amount, 11800);
  assert.strictEqual(g.run('validatePurchaseItems()'), true);
});

test('PT14 reopening a purchase that DID carry freight restores both figures', () => {
  const g = load({ supply: 'intrastate' });
  g.line(18, 10000);
  g.run('restorePurchTransport({ transport_charge: 1500, transport_gst_rate: 5, transport_gst_amount: 75 })');
  assert.strictEqual(g.els['purchItemsTransportCharge'].value, '1500', 'the raw number, never grouped');
  // The browser applies the <option selected> the restore wrote; model that.
  const rateHtml = g.els['purchItemsTransportRate'].innerHTML;
  assert.deepStrictEqual(optionsOf(rateHtml).filter(o => o[2]).map(o => Number(o[0])), [5],
    'the rate it was billed at is the one selected');
  g.setRate(5);
  const r = g.rollups();
  assert.strictEqual(r.transport_charge, 1500);
  assert.strictEqual(r.transport_gst_rate, 5);
  assert.strictEqual(r.transport_gst_amount, 75);
  assert.strictEqual(r.total_amount, 13375, '11500 base + 1875 tax');
});

test('PT15 a rate no longer on the slab list is kept, not snapped to a neighbour', () => {
  const g = load();
  g.line(18, 10000);
  g.run('restorePurchTransport({ transport_charge: 1000, transport_gst_rate: 7, transport_gst_amount: 70 })');
  const opts = optionsOf(g.els['purchItemsTransportRate'].innerHTML);
  assert.deepStrictEqual(opts.filter(o => o[2]).map(o => Number(o[0])), [7],
    'the vendor\'s rate survives — changing it would change the credit claimed');
});

test('PT16 Reset clears the freight back to blank and an unchosen rate', () => {
  const g = load();
  g.line(18, 10000);
  g.setCharge(1000);
  g.setRate(5);
  assert.strictEqual(g.rollups().transport_charge, 1000);

  g.run('resetPurchaseItems()');
  assert.strictEqual(g.els['purchItemsTransportCharge'].value, '', 'charge cleared');
  assert.deepStrictEqual(
    optionsOf(g.els['purchItemsTransportRate'].innerHTML).filter(o => o[2]).map(o => o[0]), [''],
    'rate back to "Select GST Rate", not to a number nobody chose');
  assert.match(ENTRY, /restorePurchTransport\(rec\);/, 'edit restores it');
  assert.match(GRID, /resetPurchTransport\(\);/, 'reset clears it');
});

test('PT17 the shared grid never names columns the other tables do not have', () => {
  const off = load({ transport: false });
  off.line(18, 10000);
  const r = off.rollups();
  for (const k of ['transport_charge', 'transport_gst_rate', 'transport_gst_amount']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(r, k),
      'Purchase Returns / Purchase Order entry send no ' + k);
  }
});

// ── Server ────────────────────────────────────────────────────────────

test('PT18 the server re-derives the tax instead of trusting the browser', () => {
  const { validateTransportCharge, validateTransportGstRate, transportGstAmount } =
    require('../src/utils/validation');

  // A client claiming 5000 of tax on a 1000 charge at 18% stores 180.
  const charge = validateTransportCharge(1000);
  const rate = validateTransportGstRate(18);
  assert.strictEqual(charge.valid && rate.valid, true);
  assert.strictEqual(transportGstAmount(charge.value, rate.value), 180);

  // The route derives rather than copies, and refuses a charge with no rate.
  assert.match(ROUTE, /header\.transport_gst_amount = charge\.value === null\s*\n?\s*\?\s*null\s*:\s*transportGstAmount\(charge\.value, rate\.value, header\.supply_type\);/);
  assert.match(ROUTE, /transport_rate_missing/);
  // Absent means "not touching freight", not "clear it".
  assert.match(ROUTE, /delete header\.transport_gst_rate;\s*\n\s*delete header\.transport_gst_amount;/);
});

test('PT19 the server refuses a rate that is not a GST slab, and a negative charge', () => {
  const { validateTransportCharge, validateTransportGstRate } = require('../src/utils/validation');

  assert.strictEqual(validateTransportGstRate(7).valid, false, '7% is not a slab');
  assert.strictEqual(validateTransportGstRate('abc').valid, false);
  assert.strictEqual(validateTransportGstRate([]).valid, false, 'Number([]) is 0 — the type is checked');
  assert.strictEqual(validateTransportGstRate(true).valid, false);
  assert.strictEqual(validateTransportCharge(-1).valid, false);

  // Blank is allowed and means "none", for both.
  assert.deepStrictEqual(validateTransportGstRate('').value, null);
  assert.deepStrictEqual(validateTransportCharge('').value, null);
  for (const slab of [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 12, 18, 28]) {
    assert.strictEqual(validateTransportGstRate(slab).valid, true, slab + '% is a slab');
  }
});

test('PT20 the three columns are registered, migrated, rolled back and in schema.sql', () => {
  const generic = rd('server', 'src', 'routes', 'generic.js');
  assert.match(generic, /'transport_charge','transport_gst_rate','transport_gst_amount',/,
    'the purchases registry carries them — the route writes only registered columns');

  const mig = rd('server', 'db', 'migrations', 'migration_purchase_transport_charge.sql');
  assert.match(mig, /ALTER TABLE purchases\s*\n\s*ADD COLUMN IF NOT EXISTS transport_charge NUMERIC\(14,2\),/);
  assert.match(mig, /ADD COLUMN IF NOT EXISTS transport_gst_rate NUMERIC\(5,2\),/);
  assert.match(mig, /ADD COLUMN IF NOT EXISTS transport_gst_amount NUMERIC\(14,2\);/);
  // The statements only: the prose above them explains why neither a
  // backfill nor a default is there, and says both words while doing it.
  const statements = mig.split(/\r?\n/).filter(l => !l.trim().startsWith('--')).join('\n');
  assert.ok(!/\bUPDATE\s+purchases\b/i.test(statements), 'no backfill — existing rows are never read or written');
  assert.ok(!/DEFAULT\s+0/i.test(statements), 'no DEFAULT 0 — NULL and 0 are different facts');

  const manifest = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));
  assert.ok(manifest.order.includes('migration_purchase_transport_charge.sql'),
    'the migrator refuses to run with a migration that is not in the manifest');

  assert.ok(fs.existsSync(path.join(ROOT, 'server', 'db', 'migrations', 'rollback',
    'migration_purchase_transport_charge_rollback.sql')), 'a rollback exists');

  // A brand-new database is built from schema.sql, never from the migrations,
  // so the same three columns have to be declared in both.
  const schema = rd('server', 'db', 'schema', 'schema.sql');
  const purchases = /CREATE TABLE IF NOT EXISTS purchases \(([\s\S]*?)\n\);/.exec(schema);
  assert.ok(purchases, 'purchases is in schema.sql');
  for (const col of ['transport_charge NUMERIC(14,2)', 'transport_gst_rate NUMERIC(5,2)',
    'transport_gst_amount NUMERIC(14,2)']) {
    assert.ok(purchases[1].includes(col), 'schema.sql declares ' + col);
  }
  for (const c of ['purchases_transport_charge_nonneg', 'purchases_transport_gst_rate_range',
    'purchases_transport_gst_nonneg']) {
    assert.ok(purchases[1].includes(c), 'schema.sql carries ' + c);
    assert.ok(mig.includes(c), 'the migration carries ' + c);
  }
});

// An asset's cache key is pinned as a FLOOR, not an exact number: the key
// has to move when the file changes, and a later feature changing the same
// file moves it again. What must never happen is a page serving it at a key
// from before this feature landed.
function loadsAtLeast(html, asset, floor, where) {
  const at = html.indexOf(asset + '?v=');
  if (at < 0) throw new Error(where + ' does not load ' + asset);
  const v = parseInt(html.slice(at + asset.length + 3), 10);
  if (!(v >= floor)) {
    throw new Error(where + ' serves ' + asset + ' at v=' + v + ', older than v=' + floor);
  }
  return true;
}

test('PT21 every page that loads the changed grid carries a fresh cache key', () => {
  const pages = {
    'purchases.html': [['client/js/pages/purchase-items.js', 34], ['client/js/pages/purchase-entry.js', 34]],
    'purchase-order.html': [['client/js/pages/purchase-items.js', 32]],
    'purchase-returns.html': [['client/js/pages/purchase-items.js', 32]],
    'purchase-list.html': [['client/js/pages/purchase-items.js', 32]],
    'purchase-orders.html': [['client/js/pages/purchase-items.js', 32]]
  };
  for (const [page, assets] of Object.entries(pages)) {
    const html = rd(page);
    for (const [asset, floor] of assets) assert.ok(loadsAtLeast(html, asset, floor, page));
  }
});

// The freight's quoted tax is the tax that is actually charged.
//
// An intra-state charge is taxed twice at half the rate - CGST at 6% and
// SGST at 6% - so 55.40 at 12% is 3.32 and 3.32: the tax charged is 6.64.
// Rounding the combined 6.648 in one step says 6.65, and only the split
// ever reaches the cgst/sgst columns. Quoting the one-step figure on the
// screen, and storing it in transport_gst_amount, left the column a paisa
// out of step with the tax the purchase actually carried - and made the
// printed sheet fail to add up. Both ends now take the sum of the split.
test('PT22 the quoted freight tax is the tax actually added, to the paisa', () => {
  const { transportGstAmount } = require('../src/utils/validation');

  // Charges whose combined tax lands on a half paisa.
  const awkward = [[55.4, 12], [0.9, 5], [16.75, 18], [8.25, 12], [33.25, 18]];

  for (const [charge, rate] of awkward) {
    const intra = load({ supply: 'intrastate' });
    const t = JSON.parse(intra.run(`JSON.stringify(purchTransportTax(${charge}, ${rate}))`));
    assert.strictEqual(t.gstAmount, round2(t.cgst + t.sgst + t.igst),
      charge + ' at ' + rate + '%: the quoted tax is the sum of its own split');
    assert.strictEqual(transportGstAmount(charge, rate, 'intrastate'), t.gstAmount,
      charge + ' at ' + rate + '%: the server stores the same figure the screen showed');

    // Inter-state has no halves, so nothing about it changes.
    const inter = load({ supply: 'interstate' });
    const ti = JSON.parse(inter.run(`JSON.stringify(purchTransportTax(${charge}, ${rate}))`));
    assert.strictEqual(ti.gstAmount, ti.igst);
    assert.strictEqual(transportGstAmount(charge, rate, 'interstate'), ti.gstAmount);
  }

  // The one that showed it: 6.64, not 6.65.
  assert.strictEqual(transportGstAmount(55.4, 12, 'intrastate'), 6.64);
  assert.strictEqual(transportGstAmount(55.4, 12, 'interstate'), 6.65);

  // Whole-paisa cases are untouched, inter-state and intra-state alike.
  for (const [charge, rate, tax] of [[1000, 18, 180], [2000, 5, 100], [1000, 12, 120], [1000, 0, 0]]) {
    assert.strictEqual(transportGstAmount(charge, rate, 'intrastate'), tax);
    assert.strictEqual(transportGstAmount(charge, rate, 'interstate'), tax);
  }

  // Called with no supply type at all - a payload that names none - it
  // falls back to the single-step rounding it has always used, because
  // there is nothing to halve by.
  assert.strictEqual(transportGstAmount(55.4, 12), 6.65);
  assert.strictEqual(transportGstAmount(55.4, 12, undefined), 6.65);
  assert.strictEqual(transportGstAmount(55.4, 12, null), 6.65);
  assert.strictEqual(transportGstAmount(1000, 18), 180);
  assert.strictEqual(transportGstAmount(1000.55, 18), 180.1);
  assert.strictEqual(transportGstAmount(null, 18), null);
  assert.strictEqual(transportGstAmount(1000, null), null);
  assert.strictEqual(transportGstAmount(0, null), 0);

  // The tax invoice and the proforma carry the same rule for the same
  // reason, and their own tests own their own call sites:
  // transport-principal-rate.test.js P14 and
  // proforma-transport-charge.test.js PT24 pin those.
});

test('PT23 an intra-state freight charge leaves the totals internally consistent', () => {
  // The whole rollup, not just the freight: the taxable base, the tax and
  // the grand total all have to agree with each other and with the
  // freight figure quoted beside them.
  for (const [charge, rate] of [[55.4, 12], [16.75, 18], [1000, 18], [0.9, 5]]) {
    const g = load({ supply: 'intrastate' });
    g.line(18, 10000);
    g.setCharge(charge);
    g.setRate(rate);
    const r = g.rollups();
    const t = JSON.parse(g.run(`JSON.stringify(purchTransportTax(${charge}, ${rate}))`));
    assert.strictEqual(r.transport_gst_amount, t.gstAmount);
    assert.strictEqual(r.taxable_amount, round2(10000 + charge), 'the charge joins the base once');
    assert.strictEqual(r.gst_amount, round2(1800 + r.transport_gst_amount),
      charge + ' at ' + rate + '%: the GST total grew by exactly the quoted freight tax');
    assert.strictEqual(r.cgst, round2(900 + t.cgst));
    assert.strictEqual(r.sgst, round2(900 + t.sgst));
    assert.strictEqual(r.total_amount,
      Math.round(r.taxable_amount + r.gst_amount), 'and the grand total follows from those');
    assert.strictEqual(r.round_off,
      round2(r.total_amount - (r.taxable_amount + r.gst_amount)));
  }
});

// ── helpers that have to run inside the sandbox ───────────────────────
function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
function vmWords(g, n) { return g.run(`numberToWordsINR(${n})`); }
function formatNumIn(g, n) { return g.run(`formatNum(${n})`); }
