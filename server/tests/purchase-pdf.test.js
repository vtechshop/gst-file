// Purchase PDF.
//
// A purchase sheet is this business's own record of a bill the VENDOR
// raised, and the figure that matters most on it is the one the ledger and
// the payment balance already use: the stored total_amount. So the rule
// these cases pin is that the renderer PRESENTS and never derives - the
// freight tax in particular is read off the row, never recomputed and
// never added to the total a second time.
//
// The render cases build a REAL PDF with jsPDF and read the text back out
// of it; the arithmetic cases call the renderer's own pure helpers, so the
// totals rule is covered even on a machine with no copy of jsPDF.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const SRC = rd('client', 'js', 'pages', 'purchase-pdf.js');
const LIST_JS = rd('client', 'js', 'pages', 'purchase-list.js');
const LIST_HTML = rd('purchase-list.html');

// ── A browser-shaped sandbox, with the real jsPDF in it when there is one ──
const noop = () => {};
const mkEl = () => ({ value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  appendChild: noop, removeChild: noop, remove: noop, addEventListener: noop,
  getContext: () => null, toDataURL: () => '' });

// jsPDF and its autoTable plugin are CDN scripts in the browser, not server
// dependencies, so the render cases need copies to exist somewhere. Same
// resolution order as purchase-order-pdf.test.js and scripts/test-full.js.
const findLib = (envVar, pkg, file) => {
  const candidates = [
    process.env[envVar],
    path.join(__dirname, '..', 'node_modules', pkg, 'dist', file),
    path.join(__dirname, 'vendor', file)
  ].filter(Boolean);
  return candidates.find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
};
const JSPDF_FILE = findLib('JSPDF_PATH', 'jspdf', 'jspdf.umd.min.js');
const AUTOTABLE_FILE = findLib('JSPDF_AUTOTABLE_PATH', 'jspdf-autotable', 'jspdf.plugin.autotable.min.js');
const HAVE_LIBS = !!(JSPDF_FILE && AUTOTABLE_FILE);
const NO_LIBS = { skip: 'jsPDF / autoTable are not available - set JSPDF_PATH (and JSPDF_AUTOTABLE_PATH) to run the render cases' };
const renderTest = (name, fn) => (HAVE_LIBS ? test(name, fn) : test(name, NO_LIBS, () => {}));

const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const PROFILE = {
  business_name: 'VTECH KITCHEN EQUIPMENTS',
  address: '9/83 E, 4th Street Extension, T Balan Nagar',
  district: 'Coimbatore', state: 'Tamil Nadu',
  gstin: '33AAAAA0000A1Z5', pan: 'AAAAA0000A',
  phone: '98400 00000', email: 'books@vtech.test', website: 'www.vtech.test',
  logo_base64: PNG_A
};

// withLibs:false loads only utils.js and the renderer - enough for every
// pure helper, and it runs everywhere.
function load(profile, withLibs) {
  const el = mkEl();
  const sb = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Math, Date, JSON, Promise, Error, RegExp, Map, Set, Intl, ArrayBuffer,
    Uint8Array, Uint16Array, Uint32Array, Int32Array, Float64Array, DataView,
    Number, String, Array, Object, parseInt, parseFloat, isFinite, isNaN,
    Buffer, TextEncoder, TextDecoder, btoa, atob,
    navigator: { userAgent: 'node' },
    location: { href: '', search: '', hostname: 'x', origin: 'http://x' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { documentElement: el, body: el, head: el,
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: noop, createElement: () => mkEl() },
    alert: noop, fetch: () => Promise.reject(new Error('no net')),
    __docs: [], __images: [], __texts: [], __opened: []
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  if (withLibs) {
    vm.runInContext(fs.readFileSync(JSPDF_FILE, 'utf8'), sb, { filename: 'jspdf.umd.min.js' });
    vm.runInContext(fs.readFileSync(AUTOTABLE_FILE, 'utf8'), sb, { filename: 'jspdf.plugin.autotable.min.js' });
  }
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  vm.runInContext(SRC, sb, { filename: 'purchase-pdf.js' });
  vm.runInContext(`
    showToast = function () {};
    handleApiError = function () {};
    getCachedProfile = function () { return ${JSON.stringify(profile === undefined ? PROFILE : profile)}; };
  `, sb);
  if (withLibs) {
    vm.runInContext(`
      (function () {
        const Orig = window.jspdf.jsPDF;
        function Wrapped(o) {
          const d = new Orig(o);
          const ai = d.addImage;
          const tx = d.text;
          d.addImage = function (img, f, x, y, w, h) {
            __images.push({ x: x, y: y, w: w, h: h, page: d.internal.getCurrentPageInfo().pageNumber });
            return ai.apply(d, arguments);
          };
          d.text = function (s, x, y) {
            __texts.push({ s: Array.isArray(s) ? s.join(' ') : String(s), x: x, y: y,
              page: d.internal.getCurrentPageInfo().pageNumber });
            return tx.apply(d, arguments);
          };
          d.save = function () { return d; };
          d.autoPrint = function () { d.__printed = true; return d; };
          __docs.push(d);
          return d;
        }
        Wrapped.API = Orig.API;
        window.jspdf.jsPDF = Wrapped;
      })();
      window.open = function (u) { __opened.push(u); return null; };
    `, sb);
  }
  return sb;
}

// Pull the readable text out of a finished PDF. jsPDF compresses its
// content streams, so each one is inflated before being searched.
function pdfText(buf) {
  const raw = buf.toString('latin1');
  const shown = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const chunk = Buffer.from(m[1], 'latin1');
    let s;
    try { s = zlib.inflateSync(chunk).toString('latin1'); }
    catch { try { s = zlib.inflateRawSync(chunk).toString('latin1'); } catch { s = chunk.toString('latin1'); } }
    const tr = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
    let t;
    while ((t = tr.exec(s)) !== null) shown.push(t[1].replace(/\\([()\\])/g, '$1'));
  }
  return shown.join('\n');
}

function render(purchase, items, mode, profile) {
  const sb = load(profile, true);
  sb.__docs.length = 0; sb.__images.length = 0; sb.__texts.length = 0;
  vm.runInContext('generatePurchasePDF(' + JSON.stringify(purchase) + ','
    + JSON.stringify(items) + ',' + JSON.stringify(mode || 'save') + ')', sb);
  const doc = sb.__docs[sb.__docs.length - 1];
  const buf = Buffer.from(doc.output('arraybuffer'));
  return { sb, doc, text: pdfText(buf), pages: doc.internal.getNumberOfPages(),
           images: sb.__images.slice(), texts: sb.__texts.slice(), buf };
}

// Every totals row is drawn as a label on the left of the box and its value
// hard against the right edge at the same y, so a row is read back by
// pairing them. Returns null when the label was never drawn at all.
function rowOf(texts, label) {
  const lab = texts.find(t => t.s === label);
  if (!lab) return null;
  const val = texts.find(t => t !== lab && t.page === lab.page
    && Math.abs(t.y - lab.y) < 0.01 && t.x > lab.x);
  return val ? val.s : null;
}

// ── the records, exactly as the API returns them (NUMERIC as strings) ──
const r2 = n => Number(Math.round(Number(n + 'e2')) + 'e-2');
const line = (n, name, hsn, qty, rate, pct, unit) => {
  const taxable = r2(qty * rate);
  const tax = r2(taxable * pct / 100);
  return { id: 'i' + n, product_name: name, hsn_code: hsn, unit: unit || 'PCS',
    quantity: qty + '.000', rate: rate + '.00', gst_percentage: pct + '.00',
    discount_percentage: '0.00', taxable_value: taxable.toFixed(2),
    gst_amount: tax.toFixed(2), total_amount: r2(taxable + tax).toFixed(2),
    sort_order: n };
};

// A purchase built the way purchase-items.js computes it: the header
// taxable_amount and gst_amount INCLUDE the freight and its tax, and
// total_amount is the rounded grand total.
function mkPurchase(items, freight, interstate) {
  const goodsTaxable = r2(items.reduce((s, i) => s + Number(i.taxable_value), 0));
  const goodsTax = r2(items.reduce((s, i) => s + Number(i.gst_amount), 0));
  const hasFreight = freight && freight.charge !== null && freight.charge !== undefined;
  const charge = hasFreight ? r2(freight.charge) : null;
  const fRate = hasFreight ? freight.rate : null;
  const fGst = (hasFreight && fRate !== null && fRate !== undefined) ? r2(charge * fRate / 100) : (hasFreight ? 0 : 0);
  const taxable = r2(goodsTaxable + (charge || 0));
  const tax = r2(goodsTax + fGst);
  const raw = r2(taxable + tax);
  return {
    id: 'p1', purchase_number: 'VB/2026/0041', purchase_date: '2026-10-01',
    vendor_name: 'Kookmate India', vendor_gstin: interstate ? '29AAACK1234C1Z9' : '33AAACK1234C1Z9',
    phone: '99990 00011', address: '12 Industrial Estate, Peelamedu',
    state: interstate ? 'Karnataka' : 'Tamil Nadu', district: 'Coimbatore',
    gst_category: 'regular',
    supply_type: interstate ? 'interstate' : 'intrastate',
    taxable_amount: taxable.toFixed(2), gst_percentage: '18.00', gst_amount: tax.toFixed(2),
    igst: interstate ? tax.toFixed(2) : '0.00',
    cgst: interstate ? '0.00' : r2(tax / 2).toFixed(2),
    sgst: interstate ? '0.00' : r2(tax / 2).toFixed(2),
    total_amount: Math.round(raw).toFixed(2),
    payment_status: 'partial', amount_paid: '5000.00',
    transport_charge: hasFreight ? charge.toFixed(2) : null,
    transport_gst_rate: (hasFreight && fRate !== null && fRate !== undefined) ? Number(fRate).toFixed(2) : null,
    transport_gst_amount: hasFreight ? fGst.toFixed(2) : null
  };
}

const ITEMS = [
  line(1, 'Steamer 12 tray with timer - Electrical', '84198190', 2, 62500, 18),
  line(2, 'Dough Kneader 20 litre', '84381010', 1, 38000, 18)
];
const ONE = [line(1, 'Steamer 12 tray with timer - Electrical', '84198190', 1, 10000, 18)];

// Calls one of the renderer's pure helpers without needing jsPDF.
const pure = (expr, arg) => {
  const sb = load(PROFILE, false);
  return vm.runInContext(expr + '(' + JSON.stringify(arg) + ')', sb);
};

// ───────────────────────── the arithmetic ─────────────────────────────

test('PD1 the goods side is recovered by taking the STORED freight off, never by recomputing', () => {
  // 1000 of freight at 18% on an intra-state purchase of 163000.
  const p = mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false);
  const t = pure('purchPdfTransportParts', p);
  assert.strictEqual(t.has, true);
  assert.strictEqual(t.charge, 1000);
  assert.strictEqual(t.rate, 18);
  assert.strictEqual(t.gst, 180, 'read off transport_gst_amount, not recomputed');
  assert.deepStrictEqual([t.igst, t.cgst, t.sgst], [0, 90, 90], 'intra-state: half CGST, half SGST');
  // 163000 + 1000 freight was stored as the taxable amount; the goods side
  // is the stored figure minus the stored charge, to the paisa.
  assert.strictEqual(t.goodsTaxable, 163000);
  assert.strictEqual(t.goodsCgst, r2(163000 * 0.18 / 2));
  assert.strictEqual(t.goodsSgst, r2(163000 * 0.18 / 2));
  assert.strictEqual(t.goodsIgst, 0);
});

test('PD2 inter-state freight is all IGST, and comes off the IGST column', () => {
  const p = mkPurchase(ITEMS, { charge: 2000, rate: 5 }, true);
  const t = pure('purchPdfTransportParts', p);
  assert.deepStrictEqual([t.igst, t.cgst, t.sgst], [100, 0, 0]);
  assert.strictEqual(t.goodsIgst, r2(163000 * 0.18), 'the freight tax is off the IGST column, not CGST/SGST');
  assert.strictEqual(t.goodsCgst, 0);
  assert.strictEqual(t.goodsSgst, 0);
  assert.strictEqual(t.goodsTaxable, 163000);
});

test('PD3 the printed column adds up to the STORED total - freight tax counted once', () => {
  for (const freight of [{ charge: 1000, rate: 18 }, { charge: 2000, rate: 5 },
                         { charge: 750.5, rate: 12 }, { charge: 100, rate: 0 }]) {
    for (const interstate of [false, true]) {
      const p = mkPurchase(ITEMS, freight, interstate);
      const t = pure('purchPdfTransportParts', p);
      const goods = pure('purchPdfGoodsTotal', t);
      const roundOff = pure('purchPdfRoundOff', p);
      const column = r2(goods + t.charge + t.gst + roundOff);
      assert.strictEqual(column, Number(p.total_amount),
        'goods total + charge + its tax + rounding must be the stored total, for '
        + JSON.stringify(freight) + (interstate ? ' inter-state' : ' intra-state'));
    }
  }
});

test('PD4 a purchase recorded without freight reports has:false and the stored columns untouched', () => {
  const p = mkPurchase(ITEMS, null, false);
  assert.strictEqual(p.transport_charge, null);
  const t = pure('purchPdfTransportParts', p);
  assert.strictEqual(t.has, false);
  assert.strictEqual(t.charge, 0);
  assert.strictEqual(t.rate, null);
  assert.strictEqual(t.gst, 0);
  assert.strictEqual(t.goodsTaxable, Number(p.taxable_amount), 'the stored taxable amount, unchanged');
  assert.strictEqual(t.goodsCgst, Number(p.cgst));
  assert.strictEqual(t.goodsSgst, Number(p.sgst));
  // and the column still adds up
  assert.strictEqual(r2(pure('purchPdfGoodsTotal', t) + pure('purchPdfRoundOff', p)),
    Number(p.total_amount));
});

test('PD5 a pre-migration row - every freight column absent - behaves as no freight', () => {
  // Exactly the shape a row read back before migration_purchase_transport_charge.sql
  // has: the three keys are simply not there.
  const p = mkPurchase(ITEMS, null, false);
  delete p.transport_charge; delete p.transport_gst_rate; delete p.transport_gst_amount;
  const t = pure('purchPdfTransportParts', p);
  assert.strictEqual(t.has, false);
  assert.strictEqual(t.goodsTaxable, Number(p.taxable_amount));
});

test('PD6 a stored 0% is a decision and prints as 0%; a missing rate prints a dash', () => {
  const zero = pure('purchPdfTransportParts', mkPurchase(ITEMS, { charge: 1000, rate: 0 }, false));
  assert.strictEqual(zero.has, true);
  assert.strictEqual(zero.rate, 0, 'a stored 0 must not read back as "no rate chosen"');
  assert.strictEqual(zero.gst, 0);

  // A charge stored before the rate column existed - the amount is known,
  // the rate is not, and the renderer must not invent a slab.
  const noRate = pure('purchPdfTransportParts', Object.assign(
    mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false), { transport_gst_rate: null }));
  assert.strictEqual(noRate.rate, null);
  assert.strictEqual(noRate.gst, 180, 'the stored tax still prints');
});

test('PD7 a charge of 0 is "billed, and free" - not the same fact as no freight', () => {
  const t = pure('purchPdfTransportParts', mkPurchase(ITEMS, { charge: 0, rate: 0 }, false));
  assert.strictEqual(t.has, true, 'an entered zero is still a freight line on the sheet');
  assert.strictEqual(t.charge, 0);
  assert.strictEqual(t.gst, 0);
});

test('PD8 round off is the difference between the stored total and the stored parts', () => {
  // 10000 at 18% plus 55.40 of freight at 12%: 10055.40 + 1806.65 = 11862.05,
  // stored rounded to 11862, so the sheet owes -0.05.
  const p = mkPurchase(ONE, { charge: 55.4, rate: 12 }, false);
  assert.strictEqual(Number(p.taxable_amount), 10055.4);
  assert.strictEqual(pure('purchPdfRoundOff', p), r2(Number(p.total_amount) - 10055.4 - Number(p.gst_amount)));
  // and it is never a fresh rounding: a total stored as something else is
  // reported as that, which is what the payment balance already uses.
  const odd = Object.assign({}, p, { total_amount: '11870.00' });
  assert.strictEqual(pure('purchPdfRoundOff', odd), r2(11870 - Number(odd.taxable_amount) - Number(odd.gst_amount)));
});

test('PD9 the renderer derives no tax at all', () => {
  const body = SRC.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(body, /transport_gst_rate\s*(\/|\*)/,
    'the rate is printed, never multiplied by anything');
  assert.doesNotMatch(body, /\*\s*18\b|\bgst_percentage\s*\//,
    'no percentage is applied to anything in the renderer');
  assert.ok(body.includes('p.transport_gst_amount'), 'the freight tax comes off the row');
  assert.ok(/doc\.text\('GRAND TOTAL'[^\n]*\n[\s\S]{0,200}?purchPdfMoney\(p\.total_amount\)/.test(body),
    'the grand total is the stored total_amount, printed as-is');
});

// ───────────────────────── the document ───────────────────────────────

renderTest('PD10 the three freight lines print the saved figures, under the goods total', async () => {
  const p = mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false);
  const r = render(p, ITEMS);
  assert.strictEqual(rowOf(r.texts, 'Transport Charge'), '1,000.00');
  assert.strictEqual(rowOf(r.texts, 'Transport GST Rate'), '18%');
  assert.strictEqual(rowOf(r.texts, 'Transport GST Amount'), '180.00');
  assert.strictEqual(rowOf(r.texts, 'Goods Total'), '1,92,340.00');
  assert.strictEqual(rowOf(r.texts, 'Taxable Value'), '1,63,000.00');
  assert.strictEqual(rowOf(r.texts, 'CGST'), '14,670.00');
  assert.strictEqual(rowOf(r.texts, 'SGST'), '14,670.00');
  // in this order down the column
  const yOf = s => r.texts.find(t => t.s === s).y;
  const order = ['Taxable Value', 'CGST', 'SGST', 'Goods Total',
    'Transport Charge', 'Transport GST Rate', 'Transport GST Amount', 'GRAND TOTAL'];
  for (let i = 1; i < order.length; i++) {
    assert.ok(yOf(order[i]) > yOf(order[i - 1]), order[i] + ' sits below ' + order[i - 1]);
  }
});

renderTest('PD11 the GRAND TOTAL is the stored total - the freight tax is not added twice', () => {
  const p = mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false);
  const r = render(p, ITEMS);
  assert.strictEqual(rowOf(r.texts, 'GRAND TOTAL'), '1,93,520.00');
  assert.strictEqual(Number(p.total_amount), 193520, 'which is the row, to the rupee');
  // The arithmetic a reader does down the column lands on the same figure.
  const money = s => Number(String(rowOf(r.texts, s)).replace(/,/g, ''));
  assert.strictEqual(r2(money('Goods Total') + money('Transport Charge') + money('Transport GST Amount')),
    money('GRAND TOTAL'), '192340 + 1000 + 180 = 193520 - once, not 193700');
});

renderTest('PD12 a purchase with no freight prints no freight lines at all', () => {
  const p = mkPurchase(ITEMS, null, false);
  const r = render(p, ITEMS);
  for (const label of ['Transport Charge', 'Transport GST Rate', 'Transport GST Amount', 'Goods Total']) {
    assert.strictEqual(rowOf(r.texts, label), null, label + ' must not appear on a purchase without freight');
  }
  assert.strictEqual(rowOf(r.texts, 'Taxable Value'), '1,63,000.00');
  assert.strictEqual(rowOf(r.texts, 'GRAND TOTAL'), '1,92,340.00');
  assert.strictEqual(Number(p.total_amount), 192340);
});

renderTest('PD13 inter-state freight prints as IGST and the goods IGST has it taken off', () => {
  const p = mkPurchase(ITEMS, { charge: 2000, rate: 5 }, true);
  const r = render(p, ITEMS);
  assert.strictEqual(rowOf(r.texts, 'IGST'), '29,340.00', 'the goods IGST alone');
  assert.strictEqual(rowOf(r.texts, 'CGST'), null, 'no CGST on an inter-state purchase');
  assert.strictEqual(rowOf(r.texts, 'SGST'), null);
  assert.strictEqual(rowOf(r.texts, 'Transport Charge'), '2,000.00');
  assert.strictEqual(rowOf(r.texts, 'Transport GST Rate'), '5%');
  assert.strictEqual(rowOf(r.texts, 'Transport GST Amount'), '100.00');
  assert.strictEqual(rowOf(r.texts, 'GRAND TOTAL'), '1,94,440.00');
});

renderTest('PD14 a freight charge whose rate was never stored prints a dash, not a slab', () => {
  const p = Object.assign(mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false),
    { transport_gst_rate: null });
  const r = render(p, ITEMS);
  assert.strictEqual(rowOf(r.texts, 'Transport GST Rate'), '-');
  assert.strictEqual(rowOf(r.texts, 'Transport GST Amount'), '180.00');
  assert.ok(!/Transport GST Rate[\s\S]{0,40}18%/.test(r.text), 'no rate is invented');
});

renderTest('PD15 rounding prints with its sign, and only when there is any', () => {
  const rounded = render(mkPurchase(ONE, { charge: 55.4, rate: 12 }, false), ONE);
  const off = rowOf(rounded.texts, 'Round Off');
  assert.ok(off && /^[+-]/.test(off), 'signed: ' + off);
  const exact = render(mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false), ITEMS);
  assert.strictEqual(rowOf(exact.texts, 'Round Off'), null, 'no row when nothing was rounded');
});

renderTest('PD15b the printed column adds up even when the freight tax has a half paisa in it', () => {
  // 55.40 of freight at 12% intra-state. The tax charged is CGST 3.32 +
  // SGST 3.32 = 6.64, which is what routes/purchases.js stores; rounding
  // the combined 6.648 in one step would store 6.65 and leave this column
  // a paisa out of step with the grand total. Both splits and both ends
  // are checked here because that is where the paisa went missing.
  const p = mkPurchase(ONE, { charge: 55.4, rate: 12 }, false);
  // the row as the fixed server writes it
  p.transport_gst_amount = '6.64';
  p.gst_amount = '1806.64';
  p.cgst = '903.32'; p.sgst = '903.32';
  p.total_amount = String(Math.round(10055.4 + 1806.64));
  const r = render(p, ONE);
  const money = s => (s === null ? null : Number(String(s).replace(/,/g, '')));
  const got = {
    taxable: money(rowOf(r.texts, 'Taxable Value')),
    cgst: money(rowOf(r.texts, 'CGST')),
    sgst: money(rowOf(r.texts, 'SGST')),
    goods: money(rowOf(r.texts, 'Goods Total')),
    charge: money(rowOf(r.texts, 'Transport Charge')),
    tgst: money(rowOf(r.texts, 'Transport GST Amount')),
    roundOff: Number(String(rowOf(r.texts, 'Round Off')).replace(/,/g, '')),
    grand: money(rowOf(r.texts, 'GRAND TOTAL'))
  };
  // The goods side comes back whole - no paisa shaved off it.
  assert.deepStrictEqual([got.taxable, got.cgst, got.sgst, got.goods], [10000, 900, 900, 11800]);
  assert.strictEqual(got.tgst, 6.64, 'the stored freight tax, printed as stored');
  assert.strictEqual(r2(got.goods + got.charge + got.tgst + got.roundOff), got.grand,
    'the column adds to the printed grand total');
  assert.strictEqual(got.grand, Number(p.total_amount), 'which is the stored total');
});

renderTest('PD16 the sheet carries the vendor, the business, the amount in words and the details', () => {
  const p = mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false);
  const r = render(p, ITEMS);
  assert.match(r.text, /PURCHASE/);
  assert.match(r.text, /VENDOR DETAILS/);
  assert.match(r.text, /PURCHASED BY/);
  assert.match(r.text, /Kookmate India/);
  assert.match(r.text, /33AAACK1234C1Z9/, "the vendor's GSTIN");
  assert.match(r.text, /VTECH KITCHEN EQUIPMENTS/);
  assert.match(r.text, /Purchase No: VB\/2026\/0041/);
  assert.match(r.text, /Purchase Date: 01-10-2026/);
  assert.match(r.text, /AMOUNT IN WORDS/);
  // the words are the shared helper's, over the stored total
  const sb = load(PROFILE, false);
  const words = vm.runInContext('numberToWordsINR(193520)', sb);
  assert.ok(r.texts.some(t => words.startsWith(t.s.trim()) || t.s.includes('Lakh')),
    'the amount in words is printed: ' + words);
  // the item lines, as stored
  assert.match(r.text, /Steamer 12 tray with timer - Electrical/);
  assert.match(r.text, /84198190/);
  assert.match(r.text, /1,25,000\.00/, "line 1's taxable value");
  // and the details grid
  // The grid draws its label above its value rather than beside it, so
  // these read in the order the page shows them.
  assert.match(r.text, /PAYMENT STATUS\nPartial/);
  assert.match(r.text, /AMOUNT PAID\n5,000\.00/, 'what has been paid, as stored');
  assert.match(r.text, /BALANCE DUE\n1,88,520\.00/, 'the stored total less what was paid');
  assert.match(r.text, /PLACE OF SUPPLY\nTamil Nadu/);
  assert.match(r.text, /SUPPLY TYPE\nIntrastate/);
});

renderTest('PD17 it says what it is: a record, not a tax invoice, and not signed as one', () => {
  const r = render(mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false), ITEMS);
  assert.match(r.text, /not a tax invoice/i);
  assert.match(r.text, /Kookmate India is the document of record/);
  assert.doesNotMatch(r.text, /Authorized Signatory/i,
    "a vendor's bill must not be printed under this business's signature");
  assert.match(r.text, /Purchase No\. VB\/2026\/0041/, 'the footer names the purchase');
  assert.match(r.text, /Page 1 of 1/);
});

renderTest('PD18 many lines flow onto more pages with the head repeated, and every page is footed', () => {
  const many = [];
  for (let i = 1; i <= 40; i++) many.push(line(i, 'Line item number ' + i + ' - stainless steel fabrication', '73239990', 2, 4500, 18));
  const r = render(mkPurchase(many, { charge: 1000, rate: 18 }, false), many);
  assert.ok(r.pages >= 2, 'ran onto ' + r.pages + ' pages');
  const heads = r.texts.filter(t => t.s === 'DESCRIPTION').map(t => t.page);
  assert.ok(new Set(heads).size >= 2, 'the table head repeats');
  for (let i = 1; i <= r.pages; i++) {
    assert.ok(r.texts.some(t => t.page === i && t.s === 'Page ' + i + ' of ' + r.pages),
      'page ' + i + ' is footed');
  }
  // the totals are not left sitting on top of the rows
  const totalY = r.texts.find(t => t.s === 'GRAND TOTAL');
  assert.ok(totalY.y <= 297 - 16, 'the grand total is above the footer reserve');
});

renderTest('PD19 print opens the document and save does not', () => {
  const p = mkPurchase(ITEMS, { charge: 1000, rate: 18 }, false);
  const printed = render(p, ITEMS, 'print');
  assert.strictEqual(printed.doc.__printed, true);
  assert.strictEqual(printed.sb.__opened.length, 1, 'the print path opens the document');
  const saved = render(p, ITEMS, 'save');
  assert.notStrictEqual(saved.doc.__printed, true);
  assert.strictEqual(saved.sb.__opened.length, 0, 'saving opens nothing');
});

renderTest('PD20 a purchase with no profile saved still prints', () => {
  const r = render(mkPurchase(ONE, { charge: 100, rate: 18 }, false), ONE, 'save', {});
  assert.match(r.text, /Your Business/);
  assert.strictEqual(rowOf(r.texts, 'Transport Charge'), '100.00');
});

// ───────────────────────── the wiring ─────────────────────────────────

test('PD21 Purchase List offers PDF and Print, and prints from the stored record', () => {
  assert.match(LIST_JS, /onclick="downloadPurchasePDF\('\$\{r\.id\}'\)" title="Download PDF"/);
  assert.match(LIST_JS, /onclick="printPurchase\('\$\{r\.id\}'\)" title="Print"/);
  // Both read the row and its lines back from the database rather than
  // using the copy this page is holding.
  assert.match(LIST_JS, /async function purchListFullRecord\(id\)/);
  assert.match(LIST_JS, /_supabase\.from\('purchases'\)\.select\('\*'\)\.eq\('id', id\)\.single\(\)/);
  assert.match(LIST_JS, /_supabase\.from\('purchase_items'\)\.select\('\*'\)\.eq\('purchase_id', id\)/);
  assert.match(LIST_JS, /generatePurchasePDF\(rec\.purchase, rec\.items, 'save'\)/);
  assert.match(LIST_JS, /generatePurchasePDF\(rec\.purchase, rec\.items, 'print'\)/);
  // a failed read abandons the document instead of printing a short one
  assert.match(LIST_JS, /if \(!itemRead\) return null;/);
  assert.match(LIST_JS, /sort_order \|\| 0\) - \(b\.sort_order \|\| 0\)/, 'lines print in their saved order');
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

test('PD22 purchase-list.html loads jsPDF, autoTable and the renderer at its cache keys', () => {
  for (const key of ['jspdf.umd.min.js', 'jspdf.plugin.autotable.min.js']) {
    assert.ok(LIST_HTML.includes(key), 'purchase-list.html loads ' + key);
  }
  assert.ok(loadsAtLeast(LIST_HTML, 'client/js/pages/purchase-pdf.js', 1, 'purchase-list.html'));
  assert.ok(loadsAtLeast(LIST_HTML, 'client/js/pages/purchase-list.js', 31, 'purchase-list.html'));
  // The renderer has to be parsed before the list that calls it.
  assert.ok(LIST_HTML.indexOf('purchase-pdf.js') < LIST_HTML.indexOf('purchase-list.js'));
  assert.ok(LIST_HTML.indexOf('jspdf.umd.min.js') < LIST_HTML.indexOf('purchase-pdf.js'));
  // profile.js is what getCachedProfile() comes from.
  assert.ok(LIST_HTML.includes('client/js/pages/profile.js'));
});

test('PD23 the renderer is its own file and touches no other document', () => {
  // purchase-order-pdf.js keeps the same rule: a separate renderer.
  for (const other of ['generateInvoicePDF', 'generateProformaPDF', 'generatePurchaseOrderPDF',
                       'poPdf', 'invoicePdf', 'proformaPdf']) {
    assert.ok(!SRC.includes(other), 'purchase-pdf.js does not reach into ' + other);
  }
  // and nothing else was taught to call it
  const callers = ['client/js/pages/purchase-list.js'];
  for (const f of ['client/js/pages/invoice-pdf.js', 'client/js/pages/purchase-order-pdf.js',
                   'client/js/pages/purchase-entry.js', 'client/js/pages/purchase-items.js']) {
    assert.ok(!rd(...f.split('/')).includes('generatePurchasePDF'), f + ' does not call it');
  }
  assert.ok(callers.every(f => rd(...f.split('/')).includes('generatePurchasePDF')));
});

test('PD24 server/public carries the same bytes', () => {
  for (const f of ['client/js/pages/purchase-pdf.js', 'client/js/pages/purchase-list.js']) {
    assert.strictEqual(rd('server', 'public', ...f.split('/')), rd(...f.split('/')),
      f + ' is mirrored into server/public - run npm run build:public');
  }
  assert.strictEqual(rd('server', 'public', 'purchase-list.html'), rd('purchase-list.html'));
});
