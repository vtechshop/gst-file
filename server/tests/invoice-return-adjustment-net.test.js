// =============================================
// The net-of-exchange treatment: the path that actually deducts.
//
// IT IS NOT ON. The production default is record_only and these tests do
// not change that - they pass a treatment or a fake environment directly
// to the pure functions. NX1-NX3 are the tests that would fail if anyone
// ever made it the default by accident.
//
// THE CALCULATION BASIS. The owner's example says the new machine is
// "Rs 75,000 including 18% GST" and then does arithmetic that only works
// if 75,000 is the taxable value. Both readings are computed here, and
// NX6 states the difference in rupees, because that difference is
// Rs 13,500 of tax on one machine and is a question for the CA, not for
// a programmer. The implemented basis is EXCLUSIVE.
//
// The GST engine is the application's own calcGST, loaded out of
// client/js/utilities/utils.js in a sandbox rather than copied: a copy
// would be the second splitter the invoice code says must not exist.
// =============================================

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const rules = require(path.join(ROOT, 'shared', 'return-adjustment-rules.js'));

const SERVICE = rd('server', 'src', 'services', 'return-adjustments.js');
const ROUTE = rd('server', 'src', 'routes', 'invoices.js');
const AUTH = rd('server', 'src', 'routes', 'auth.js');
const ITEMS = rd('client', 'js', 'pages', 'invoice-items.js');
const APICLIENT = rd('client', 'js', 'api', 'apiClient.js');
const MIGRATION = rd('server', 'db', 'migrations', 'migration_invoice_return_adjustments.sql');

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
const r2 = n => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const NEW_MACHINE = 75000;
const RETURN_VALUE = 55000;
const RATE = 18;
const NET = rules.TREATMENTS.NET_OF_EXCHANGE;
const REC = rules.TREATMENTS.RECORD_ONLY;

// ── 1. It is off, and stays off ──────────────────────────────────────

test('NX1 the default treatment is record_only', () => {
  assert.strictEqual(rules.DEFAULT_TREATMENT, REC);
  assert.strictEqual(rules.activeTreatment({}), REC);
  assert.strictEqual(rules.activeTreatment(undefined), REC);
});

test('NX2 net_of_exchange needs BOTH flags, exactly', () => {
  const on = { GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange', GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes' };
  assert.strictEqual(rules.activeTreatment(on), NET, 'both flags set must enable it');

  // Every near miss stays off.
  const misses = [
    { GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange' },
    { GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes' },
    { GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange', GST_RETURN_ADJUSTMENT_CA_APPROVED: 'true' },
    { GST_RETURN_ADJUSTMENT_TREATMENT: 'net_of_exchange', GST_RETURN_ADJUSTMENT_CA_APPROVED: '1' },
    { GST_RETURN_ADJUSTMENT_TREATMENT: 'net', GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes' },
    { GST_RETURN_ADJUSTMENT_TREATMENT: 'record_only', GST_RETURN_ADJUSTMENT_CA_APPROVED: 'yes' }
  ];
  for (const env of misses) {
    assert.strictEqual(rules.activeTreatment(env), REC,
      'must stay record_only for ' + JSON.stringify(env));
  }
});

test('NX3 the treatment can never be chosen by the browser', () => {
  // activeTreatment reads an environment and nothing else. If a request
  // field could reach it, a client could choose its own tax.
  const src = rd('shared', 'return-adjustment-rules.js');
  const fn = src.slice(src.indexOf('function activeTreatment'));
  const body = fn.slice(0, fn.indexOf('\n  }') + 4);
  for (const bad of ['req', 'body', 'query', 'headers', 'payload']) {
    assert.ok(!new RegExp('\\b' + bad + '\\b').test(body),
      'activeTreatment must not read ' + bad);
  }
  // And the server never takes it from the payload.
  assert.ok(/activeTreatment\(\s*env\s*\|\|\s*process\.env\s*\)/.test(SERVICE),
    'the service must resolve the treatment from the environment');
  assert.ok(!/body\.(tax_)?treatment/.test(SERVICE),
    'the service must never read a treatment from the request body');
});

// ── 2. Allocation: per line, never the header ────────────────────────

test('NX4 under record_only nothing is allocated, everything is recorded', () => {
  const lines = [{ key: '0', taxableAmount: NEW_MACHINE }];
  const adj = [{ offsetKey: '0', return_value: RETURN_VALUE }];
  const a = rules.allocateAdjustments(lines, adj, REC);
  assert.strictEqual(a.appliedTotal, 0);
  assert.strictEqual(a.recordedTotal, RETURN_VALUE);
  assert.strictEqual(a.unapplied, RETURN_VALUE);
  assert.deepStrictEqual(a.byKey, {});
});

test('NX5 under net_of_exchange the credit lands on the nominated line', () => {
  const lines = [{ key: '0', taxableAmount: NEW_MACHINE }];
  const adj = [{ offsetKey: '0', return_value: RETURN_VALUE }];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.appliedTotal, RETURN_VALUE);
  assert.strictEqual(a.byKey['0'], RETURN_VALUE);
  assert.strictEqual(a.unapplied, 0);
});

test('NX6 THE WORKED EXAMPLE, on both calculation bases', () => {
  // ── EXCLUSIVE: what is implemented, and what the owner's arithmetic does.
  const taxableEx = r2(NEW_MACHINE - RETURN_VALUE);
  const splitEx = calcGST(taxableEx, RATE, 'intra');
  const gstEx = r2(splitEx.igst + splitEx.cgst + splitEx.sgst);
  assert.strictEqual(taxableEx, 20000, 'taxable value');
  assert.strictEqual(gstEx, 3600, 'GST at 18%');
  assert.strictEqual(r2(taxableEx + gstEx), 23600, 'payable');

  // ── INCLUSIVE: what "including 18% GST" would literally mean.
  const grossTaxable = rules.taxableFromInclusive(NEW_MACHINE, RATE);
  assert.strictEqual(grossTaxable, 63559.32, '75,000 inclusive of 18% is 63,559.32 taxable');
  const taxableIn = r2(grossTaxable - RETURN_VALUE);
  const splitIn = calcGST(taxableIn, RATE, 'intra');
  const gstIn = r2(splitIn.igst + splitIn.cgst + splitIn.sgst);
  assert.strictEqual(taxableIn, 8559.32, 'taxable value, inclusive reading');
  assert.strictEqual(gstIn, 1540.68, 'GST, inclusive reading');
  assert.strictEqual(r2(taxableIn + gstIn), 10100, 'payable, inclusive reading');

  // ── The difference, which is the question for the CA.
  assert.strictEqual(r2(gstEx - gstIn), 2059.32,
    'the two bases differ by Rs 2,059.32 of GST on this one machine');
  assert.strictEqual(r2(r2(taxableEx + gstEx) - r2(taxableIn + gstIn)), 13500,
    'and by Rs 13,500 of what the customer pays');

  // The implemented basis is recorded in the module, not assumed here.
  assert.strictEqual(rules.DEFAULT_BASIS, rules.BASIS.EXCLUSIVE);
});

test('NX7 mixed GST rates: a credit relieves only its own line', () => {
  // 18% machine with a 55,000 trade-in, and a 28% machine with none.
  const lines = [{ key: '0', taxableAmount: 75000 }, { key: '1', taxableAmount: 40000 }];
  const adj = [{ offsetKey: '0', return_value: 55000 }];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.byKey['0'], 55000);
  assert.strictEqual(a.byKey['1'], undefined, 'the 28% line must be untouched');

  const t0 = r2(75000 - 55000), t1 = 40000;
  const s0 = calcGST(t0, 18, 'intra'), s1 = calcGST(t1, 28, 'intra');
  const g0 = r2(s0.igst + s0.cgst + s0.sgst), g1 = r2(s1.igst + s1.cgst + s1.sgst);
  assert.strictEqual(g0, 3600, '18% on 20,000');
  assert.strictEqual(g1, 11200, '28% on 40,000 - unrelieved');
  // The relief must be at 18%, never at 28%.
  assert.strictEqual(r2(calcGST(75000, 18, 'intra').gstAmount - g0), 9900,
    'tax relieved is 18% of 55,000, not 28%');
});

test('NX8 a credit is capped at the line it is offset against', () => {
  const lines = [{ key: '0', taxableAmount: 30000 }];
  const adj = [{ offsetKey: '0', return_value: 55000 }];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.appliedTotal, 30000, 'never more than the machine is worth');
  assert.strictEqual(a.unapplied, 25000, 'the rest is recorded, not deducted');
  assert.ok(a.appliedTotal <= a.recordedTotal, 'applied can never exceed recorded');
});

test('NX9 several returns against one machine cannot together exceed it', () => {
  const lines = [{ key: '0', taxableAmount: 75000 }];
  const adj = [
    { offsetKey: '0', return_value: 50000 },
    { offsetKey: '0', return_value: 40000 }
  ];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.appliedTotal, 75000, 'capped at the line total');
  assert.strictEqual(a.recordedTotal, 90000);
  assert.strictEqual(a.unapplied, 15000);
});

test('NX10 a return offset against no line is recorded, never deducted', () => {
  const lines = [{ key: '0', taxableAmount: 75000 }];
  const adj = [{ offsetKey: '', return_value: 10000 }];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.appliedTotal, 0);
  assert.strictEqual(a.unapplied, 10000);
});

test('NX11 multiple machines, multiple returns, mixed rates', () => {
  const lines = [
    { key: '0', taxableAmount: 75000 },   // 18%
    { key: '1', taxableAmount: 40000 },   // 28%
    { key: '2', taxableAmount: 12000 }    //  5%
  ];
  const adj = [
    { offsetKey: '0', return_value: 55000 },
    { offsetKey: '1', return_value: 15000 },
    { offsetKey: '2', return_value: 20000 }   // exceeds its line
  ];
  const a = rules.allocateAdjustments(lines, adj, NET);
  assert.strictEqual(a.byKey['0'], 55000);
  assert.strictEqual(a.byKey['1'], 15000);
  assert.strictEqual(a.byKey['2'], 12000, 'capped at 12,000');
  assert.strictEqual(a.appliedTotal, 82000);
  assert.strictEqual(a.recordedTotal, 90000);

  const t = [r2(75000 - 55000), r2(40000 - 15000), 0];
  const rates = [18, 28, 5];
  let gst = 0;
  t.forEach((v, i) => { const s = calcGST(v, rates[i], 'intra'); gst = r2(gst + r2(s.igst + s.cgst + s.sgst)); });
  assert.strictEqual(r2(t[0] + t[1] + t[2]), 45000, 'taxable after credits');
  assert.strictEqual(gst, r2(3600 + 7000 + 0), 'GST at each line own rate');
});

// ── 3. Rounding ──────────────────────────────────────────────────────

test('NX12 the tax charged is the SUM OF THE SPLIT, not the one-step figure', () => {
  // 55.40 at 12% intra: 3.32 + 3.32 = 6.64, while one-step rounds 6.648
  // to 6.65. Only the split reaches the IGST/CGST/SGST columns.
  const f = rules.figuresFor({
    calcGST, treatment: NET, taxableAmount: 110.80, adjustmentTotal: 55.40,
    gstRate: 12, supplyType: 'intra'
  });
  assert.strictEqual(f.taxableAmount, 55.40);
  assert.strictEqual(r2(f.cgst + f.sgst), f.gstAmount, 'gstAmount must equal the split');
  assert.strictEqual(f.gstAmount, 6.64, 'the split sums to 6.64, not 6.65');
  assert.strictEqual(f.totalAmount, 62.04);
});

test('NX13 a credit that empties a line leaves zero tax, not negative', () => {
  const lines = [{ key: '0', taxableAmount: 1000 }];
  const a = rules.allocateAdjustments(lines, [{ offsetKey: '0', return_value: 1000 }], NET);
  assert.strictEqual(a.appliedTotal, 1000);
  const s = calcGST(0, 18, 'intra');
  assert.strictEqual(r2(s.igst + s.cgst + s.sgst), 0);
});

test('NX14 inter-state (supplyType "interstate") puts the whole relief in IGST', () => {
  const f = rules.figuresFor({
    calcGST, treatment: NET, taxableAmount: 75000, adjustmentTotal: 55000,
    gstRate: 18, supplyType: 'interstate'
  });
  assert.strictEqual(f.taxableAmount, 20000);
  assert.strictEqual(f.igst, 3600);
  assert.strictEqual(f.cgst, 0);
  assert.strictEqual(f.sgst, 0);
  assert.strictEqual(f.totalAmount, 23600);
});

// ── 4. The server is the authority ───────────────────────────────────

test('NX15 the server derives applied_adjustment itself', () => {
  assert.ok(/const\s+allocation\s*=\s*rules\.allocateAdjustments/.test(SERVICE),
    'the service must allocate from the rows it stored');
  assert.ok(/line\.taxable_value/.test(SERVICE),
    'the cap must come from the stored line, not the payload');
  assert.ok(!/a\.applied_adjustment/.test(SERVICE),
    'applied_adjustment must never be read from the request');
});

test('NX16 the treatment is stamped per row from the server decision', () => {
  // Not hard-coded to record_only any more, and not taken from the body.
  const insert = SERVICE.slice(SERVICE.indexOf('INSERT INTO invoice_return_adjustments'));
  const params = insert.slice(0, insert.indexOf(']\n    );'));
  assert.ok(/\n\s*treatment,/.test(params),
    'the row must carry the treatment the server resolved');
});

test('NX17 the route refuses a header that does not follow from the lines', () => {
  assert.ok(/return_adjustment_total_mismatch/.test(ROUTE),
    'the save route must verify the header against the stored lines');
  assert.ok(/appliedTotal\s*>\s*0/.test(ROUTE),
    'the check must run whenever a deduction was applied');
  assert.ok(/savedItems[\s\S]{0,120}taxable_value/.test(ROUTE),
    'it must total the lines that were actually stored');
});

test('NX18 the browser is told the treatment, never asked for it', () => {
  assert.ok(/return_adjustment_treatment/.test(AUTH),
    '/auth/me must disclose the active treatment');
  assert.ok(/activeTreatment\(process\.env\)/.test(AUTH),
    'and must resolve it from the server environment');
  // The client only reads it.
  assert.ok(/GST_RETURN_ADJUSTMENT_TREATMENT\s*=/.test(APICLIENT),
    'apiClient caches what the server said');
  assert.ok(/net_of_exchange'\s*\?\s*'net_of_exchange'\s*:\s*'record_only'/.test(APICLIENT),
    'anything but the exact value must fall back to record_only');
});

test('NX19 the deduction is applied to the LINE, not the header', () => {
  assert.ok(/function applyLineTaxWithAdjustment/.test(ITEMS),
    'there must be a line-level application');
  assert.ok(/row\.taxable_value\s*=\s*round2\(Math\.max\(0,\s*row\.taxable_value\s*-\s*credit\)\)/.test(ITEMS),
    'the credit must come off the line taxable value, floored at zero');
  // GSTR-1 re-derives taxable_value and HSN aggregates it, so a
  // header-only deduction would be discarded by one and invisible to the
  // other. Guard the reason, not just the code.
  assert.ok(/GSTR-1/.test(ITEMS) && /HSN/.test(ITEMS),
    'the reason must stay written down next to the code');
});

test('NX20 the database still forbids a deduction under record_only', () => {
  assert.ok(/invoice_return_adjustments_record_only_deducts_nothing/.test(MIGRATION));
  assert.ok(/tax_treatment <> 'record_only' OR applied_adjustment = 0/.test(MIGRATION),
    'the CHECK must be unchanged');
  assert.ok(/applied_adjustment <= return_value/.test(MIGRATION),
    'the ceiling CHECK must be unchanged');
  assert.ok(/DEFAULT 'record_only'/.test(MIGRATION),
    'the column default must still be record_only');
});

test('NX21 a returned machine never becomes sellable stock', () => {
  // Requirement 6/8: no write path from this feature into products or
  // stock_serials, and its vocabulary is deliberately not theirs.
  assert.ok(!/stock_serials|INSERT INTO products/i.test(SERVICE),
    'the service must not touch stock');
  assert.deepStrictEqual(rules.CONDITIONS, ['DEFECTIVE', 'DAMAGED', 'REPAIR_PENDING']);
  assert.ok(!rules.CONDITIONS.includes('AVAILABLE'));
});

test('NX22 the route proves the credit really came off the line', () => {
  // The gap this closes: if the browser sent full-price lines while the
  // server wrote applied_adjustment > 0, header and lines would agree
  // with each other at the undeducted figure and a header-only check
  // would pass. The invoice would claim a deduction it never made.
  assert.ok(/return_adjustment_line_mismatch/.test(ROUTE),
    'the route must check each credited line individually');
  assert.ok(/discount_percentage/.test(ROUTE) && /it\.quantity/.test(ROUTE) && /it\.rate/.test(ROUTE),
    'it must re-derive the base from the line own quantity, rate and discount');
  // Both checks must exist: the per-line one AND the header one.
  assert.ok(/return_adjustment_total_mismatch/.test(ROUTE));
});

test('NX23 a browser with a stale apiClient fails SAFE, never wrong', () => {
  // apiClient.js is loaded by 45 pages and its key is now bumped on all
  // of them, so a browser that has visited since will hold the new file.
  // That does not make this test moot: a browser can still be holding the
  // old file from before the bump, or serving it from a proxy, and the
  // consequence is checked here rather than assumed.
  //
  // A stale apiClient never sets the global, so the invoice screen reads
  // undefined -> record_only -> deducts nothing. Under the production
  // default that is the correct behaviour and nothing differs. If
  // net_of_exchange were ever enabled, such a browser would send
  // undeducted lines, and the route's per-line check would REFUSE the
  // save. Wrong invoices are impossible; a refused save is the worst case.
  assert.ok(/GST_RETURN_ADJUSTMENT_TREATMENT\s*===\s*'net_of_exchange'\s*\n?\s*\?\s*'net_of_exchange'\s*:\s*'record_only'/.test(ITEMS)
    || /globalThis\.GST_RETURN_ADJUSTMENT_TREATMENT === 'net_of_exchange'/.test(ITEMS),
    'the page must treat anything but the exact value as record_only');
  assert.ok(/if \(treatment !== 'net_of_exchange'\) return \{\};/.test(ITEMS),
    'record_only must allocate nothing at all');
  // The bump above is what shortens that window, not what closes it. The
  // refusal below is what makes a stale client safe, and it is the part
  // that must never be removed.
  assert.ok(/return_adjustment_line_mismatch/.test(ROUTE),
    'the refusal that makes a stale client safe must exist');
});
