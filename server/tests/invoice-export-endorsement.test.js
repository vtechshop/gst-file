// The export endorsement, end to end: from the stored row to the printed page.
//
// invoice-export-currency.test.js proves the renderers with hand-built
// invoice objects. That proves the drawing, not the wiring: View, Print, the
// downloaded PDF and the emailed one all print the object fetchInvoiceRecord()
// returns, and that object is built from a NAMED list of columns. A column
// left off the list never reaches the page, whatever the row holds - which is
// how export_type and lut_number went missing while EX9-EX12 stayed green.
//
// So every case here loads the invoice THROUGH fetchInvoiceRecord(), from a
// row shaped the way the database returns it, and only then renders it.
//
// A domestic invoice must come out exactly as before. Every invoice stores
// lut_number (invoice-entry.js copies the profile's LUT onto each one), so a
// domestic row carrying an LUT is the normal case, not an edge case.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PDF_SRC = rd('client', 'js', 'pages', 'invoice-pdf.js');
const API_SRC = rd('client', 'js', 'api', 'apiClient.js');

const findLib = (envVar, ...rel) => {
  const candidates = [process.env[envVar], path.join(__dirname, '..', 'node_modules', ...rel)].filter(Boolean);
  return candidates.find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
};
const JSPDF_FILE = findLib('JSPDF_PATH', 'jspdf', 'dist', 'jspdf.umd.min.js');
const AUTOTABLE_FILE = findLib('JSPDF_AUTOTABLE_PATH', 'jspdf-autotable', 'dist', 'jspdf.plugin.autotable.min.js')
  || (JSPDF_FILE ? path.join(path.dirname(JSPDF_FILE), 'jspdf.plugin.autotable.min.js') : null);
const HAVE_LIBS = !!(JSPDF_FILE && AUTOTABLE_FILE && fs.existsSync(AUTOTABLE_FILE));
const NO_LIBS = { skip: 'jsPDF / autoTable are not available - set JSPDF_PATH (and JSPDF_AUTOTABLE_PATH) to run the render cases' };
const renderTest = (name, fn) => (HAVE_LIBS ? test(name, fn) : test(name, NO_LIBS, () => {}));

const ENDORSE_WOPAY = 'SUPPLY MEANT FOR EXPORT UNDER BOND OR LETTER OF UNDERTAKING WITHOUT PAYMENT OF INTEGRATED TAX';
const ENDORSE_WPAY = 'SUPPLY MEANT FOR EXPORT ON PAYMENT OF INTEGRATED TAX';
const LUT = 'AD3303260012345';

// ── Rows as the database returns them (numeric columns come back as strings) ──
const exportRow = (extra = {}) => ({
  id: 'i1', user_id: 'u1', invoice_number: 'EXP-001', invoice_date: '2026-09-30',
  customer_name: 'Global Foods LLC', gst_number: '', phone: '', address: '1 Market St, San Francisco',
  state: 'Tamil Nadu', supply_type: 'interstate', gst_percentage: '0',
  taxable_amount: '233100.00', gst_amount: '0.00', igst: '0.00', cgst: '0.00', sgst: '0.00',
  total_amount: '233100.00', amount_paid: '0', payment_status: 'unpaid',
  gst_category: 'regular', invoice_source: 'offline', reverse_charge: false,
  transport_charge: null, transport_gst_amount: null,
  export_type: 'WOPAY', export_of: 'goods', port_code: 'INMAA1',
  shipping_bill_number: '9000001', shipping_bill_date: '2026-10-02',
  destination_country: 'United States', lut_number: LUT,
  currency_code: 'USD', exchange_rate: '83.250000',
  fx_taxable_amount: '2800.00', fx_gst_amount: '0.00', fx_total_amount: '2800.00',
  ...extra
});
const exportItems = () => [{
  invoice_id: 'i1', invoice_type: 'b2b', sort_order: 1,
  product_name: 'Idli Steamer 12 Tray', hsn_code: '84198190', unit: 'PCS', quantity: '2',
  rate: '116550.00', discount_percentage: '0', gst_percentage: '0', taxable_value: '233100.00',
  gst_amount: '0.00', igst: '0.00', cgst: '0.00', sgst: '0.00', cess_amount: '0.00', total_amount: '233100.00',
  fx_rate: '1400.00', fx_taxable_value: '2800.00', fx_total_amount: '2800.00'
}];
// A rupee export: raised before invoices could be billed in a foreign
// currency, or billed in rupees on purpose. No currency_code, no fx_*.
const rupeeExportRow = (extra = {}) => exportRow({
  currency_code: null, exchange_rate: null,
  fx_taxable_amount: null, fx_gst_amount: null, fx_total_amount: null, ...extra
});
const rupeeExportItems = () => exportItems().map(it => ({ ...it,
  fx_rate: null, fx_taxable_value: null, fx_total_amount: null }));
// A domestic invoice exactly as Invoice Entry saves one: no export_type, no
// currency - and the profile's LUT copied on, as it is onto every invoice.
const domesticRow = (extra = {}) => ({
  id: 'i2', user_id: 'u1', invoice_number: 'INV-001', invoice_date: '2026-09-30',
  customer_name: 'Anand Caterers', gst_number: '33AAACK1234C1Z9', phone: '', address: 'Coimbatore',
  state: 'Tamil Nadu', supply_type: 'intrastate', gst_percentage: '18',
  taxable_amount: '2000.00', gst_amount: '360.00', igst: '0.00', cgst: '180.00', sgst: '180.00',
  total_amount: '2360.00', amount_paid: '0', payment_status: 'unpaid',
  gst_category: 'regular', invoice_source: 'offline', reverse_charge: false,
  transport_charge: null, transport_gst_amount: null,
  export_type: null, export_of: null, port_code: null, lut_number: LUT,
  currency_code: null, exchange_rate: null,
  fx_taxable_amount: null, fx_gst_amount: null, fx_total_amount: null,
  ...extra
});
const domesticItems = () => [{
  invoice_id: 'i2', invoice_type: 'b2b', sort_order: 1,
  product_name: 'Idli Steamer 12 Tray', hsn_code: '84198190', unit: 'PCS', quantity: '2',
  rate: '1000.00', discount_percentage: '0', gst_percentage: '18', taxable_value: '2000.00',
  gst_amount: '360.00', igst: '0.00', cgst: '180.00', sgst: '180.00', cess_amount: '0.00', total_amount: '2360.00'
}];

// ── The sandbox: the real invoice-pdf.js, the real read helpers, jsPDF ──
function sandbox(row, items) {
  const noop = () => {};
  const mkEl = () => ({ value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild: noop, removeChild: noop, remove: noop, addEventListener: noop,
    getContext: () => null, toDataURL: () => '' });
  // A query builder that answers the way the app's client does: awaitable,
  // chainable, and .single() for the one-row read.
  const query = result => {
    const b = { select: () => b, eq: () => b, order: () => b,
      single: async () => result, then: (ok, ko) => Promise.resolve(result).then(ok, ko) };
    return b;
  };
  const sb = { console: { log: noop, warn: noop, error: noop },
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Math, Date, JSON, Promise, Error, RegExp, Map, Set, Intl, ArrayBuffer,
    Uint8Array, Uint16Array, Uint32Array, Int32Array, Float64Array, DataView,
    Number, String, Array, Object, parseInt, parseFloat, isFinite, isNaN,
    Buffer, TextEncoder, TextDecoder, btoa, atob, navigator: { userAgent: 'node' },
    location: { href: '', search: '', hostname: 'x', origin: 'http://x' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { documentElement: mkEl(), body: mkEl(), head: mkEl(),
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: noop, createElement: () => mkEl() },
    alert: noop, fetch: () => Promise.reject(new Error('no net')), __docs: [], __texts: [], __toasts: [],
    _supabase: { from: table => {
      if (table === 'b2b_invoices' || table === 'b2c_invoices') return query({ data: row });
      if (table === 'invoice_items') return query({ data: items });
      return query({ data: [] });                     // customers, trade-ins
    } } };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  if (HAVE_LIBS) {
    vm.runInContext(fs.readFileSync(JSPDF_FILE, 'utf8'), sb, { filename: 'jspdf.js' });
    vm.runInContext(fs.readFileSync(AUTOTABLE_FILE, 'utf8'), sb, { filename: 'autotable.js' });
  }
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  // Only the read helpers: the rest of apiClient.js wants a live session.
  vm.runInContext(API_SRC.slice(API_SRC.indexOf('async function readAll('),
    API_SRC.indexOf('function installGlobalErrorHandlers')), sb, { filename: 'apiClient-reads.js' });
  vm.runInContext(PDF_SRC, sb, { filename: 'invoice-pdf.js' });
  vm.runInContext(`
    handleApiError = function () {};
    showToast = function (m, t) { __toasts.push({ message: m, type: t }); };
    getCachedProfile = function () { return { business_name: 'VTECH KITCHEN EQUIPMENTS',
      address: '9/83 E, Ganapathy Pudur', state: 'Tamil Nadu', gstin: '33AAAAA0000A1Z5',
      phone: '98400 00000', email: 'x@y.test', lut_number: 'PROFILE-LUT-NOT-THIS-ONE' }; };
    imageUrlToDataUrl = async function () { return null; };
    generateQRDataUrl = async function () { return null; };
    invoiceVerifyUrl = function () { return 'https://verify.test/i/1'; };
  `, sb);
  if (HAVE_LIBS) {
    vm.runInContext(`(function () {
      const Orig = window.jspdf.jsPDF;
      function Wrapped(o) {
        const d = new Orig(o); const tx = d.text;
        d.text = function (s, x, y) { __texts.push(Array.isArray(s) ? s.join(' ') : String(s)); return tx.apply(d, arguments); };
        d.save = function () { return d; };
        __docs.push(d); return d;
      }
      Wrapped.API = Orig.API; window.jspdf.jsPDF = Wrapped;
    })();`, sb);
  }
  return sb;
}

// Load through fetchInvoiceRecord(), as View / Print / PDF / Email all do.
async function loadRecord(row, items) {
  const sb = sandbox(row, items);
  const json = await vm.runInContext("fetchInvoiceRecord('b2b', 'any').then(r => JSON.stringify(r))", sb);
  return { sb, rec: JSON.parse(json) };
}
async function pdfTexts(row, items) {
  const { sb, rec } = await loadRecord(row, items);
  await vm.runInContext('buildInvoicePDFDoc(' + JSON.stringify(rec) + ')', sb);
  return sb.__texts;
}
async function printHtml(row, items) {
  const { sb, rec } = await loadRecord(row, items);
  return vm.runInContext('buildInvoiceHTML(' + JSON.stringify(rec) + ', {})', sb);
}

// ══════════════════════════════════════════════════════════════════════
//  The record
// ══════════════════════════════════════════════════════════════════════

test('EE1 fetchInvoiceRecord carries export_type and lut_number exactly as stored', async () => {
  const { rec } = await loadRecord(exportRow(), exportItems());
  assert.strictEqual(rec.export_type, 'WOPAY', 'the export type reaches the document');
  assert.strictEqual(rec.lut_number, LUT, 'the LUT stored ON the invoice, not the profile\'s current one');
});

test('EE2 the currency columns reach the record too, unconverted', async () => {
  const { rec } = await loadRecord(exportRow(), exportItems());
  assert.strictEqual(rec.currency_code, 'USD');
  assert.strictEqual(rec.exchange_rate, 83.25);
  assert.strictEqual(rec.fx_total_amount, 2800);
  assert.strictEqual(rec.total_amount, 233100, 'the rupee total is left as stored');
  assert.strictEqual(rec.gst_amount, 0);
});

test('EE3 a domestic row gives a record with no export and no currency in it', async () => {
  const { rec } = await loadRecord(domesticRow(), domesticItems());
  assert.ok(!rec.export_type, 'no export type');
  assert.ok(!rec.currency_code, 'no currency');
  assert.strictEqual(rec.total_amount, 2360);
  assert.strictEqual(rec.cgst, 180);
  assert.strictEqual(rec.sgst, 180);
});

test('EE4 no figure is recomputed on the way through', async () => {
  const { rec } = await loadRecord(exportRow(), exportItems());
  for (const k of ['taxable_amount', 'gst_amount', 'igst', 'cgst', 'sgst', 'total_amount']) {
    assert.strictEqual(rec[k], +exportRow()[k], k + ' is the stored figure');
  }
  assert.strictEqual(rec.items[0].taxable_value, '233100.00', 'line rows are passed through as read');
});

// ══════════════════════════════════════════════════════════════════════
//  The page
// ══════════════════════════════════════════════════════════════════════

renderTest('EE5 a WOPAY export in USD is endorsed with its own LUT, in the buyer\'s currency', async () => {
  const texts = await pdfTexts(exportRow(), exportItems());
  const has = s => texts.some(t => t.includes(s));
  assert.ok(has(ENDORSE_WOPAY + ' (LUT: ' + LUT + ')'), 'the endorsement, with the LUT stored on the invoice');
  assert.ok(!has('PROFILE-LUT-NOT-THIS-ONE'), 'never the profile\'s current LUT');
  assert.ok(has('$2,800.00'), 'the buyer is billed the dollar total');
  assert.ok(has('Billed in USD. Exchange rate: 1 USD = Rs.83.25'));
  assert.ok(has('INR equivalent of the invoice total: Rs.2,33,100.00'));
  assert.ok(!texts.some(t => t.includes('1,16,550.00')), 'the rupee line rate is not the printed rate');
});

renderTest('EE6 a WPAY export carries the payment-of-IGST endorsement and no LUT', async () => {
  const texts = await pdfTexts(exportRow({ export_type: 'WPAY', gst_amount: '41958.00', igst: '41958.00',
    total_amount: '275058.00', fx_gst_amount: '504.00', fx_total_amount: '3304.00' }), exportItems());
  assert.ok(texts.some(t => t.includes(ENDORSE_WPAY)));
  assert.ok(!texts.some(t => t.includes('UNDER BOND OR LETTER OF UNDERTAKING')));
  assert.ok(!texts.some(t => t.includes('LUT:')), 'an LUT is irrelevant to an export on payment');
});

renderTest('EE7 a WOPAY export stored without an LUT is still endorsed, without inventing one', async () => {
  const texts = await pdfTexts(exportRow({ lut_number: null }), exportItems());
  assert.ok(texts.some(t => t.includes(ENDORSE_WOPAY)));
  assert.ok(!texts.some(t => t.includes('LUT:')), 'no LUT is printed that the invoice does not hold');
  assert.ok(!texts.some(t => t.includes('PROFILE-LUT-NOT-THIS-ONE')));
});

renderTest('EE8 a rupee export (no currency stored) is endorsed and prints in rupees, as before', async () => {
  const texts = await pdfTexts(rupeeExportRow(), rupeeExportItems());
  const has = s => texts.some(t => t.includes(s));
  assert.ok(has(ENDORSE_WOPAY + ' (LUT: ' + LUT + ')'));
  assert.ok(has('Rs.2,33,100.00'), 'the rupee total');
  assert.ok(!texts.some(t => /Exchange rate|INR equivalent|\$/.test(t)), 'no currency notes for a rupee invoice');
});

renderTest('EE9 the print view (View / Print / Email body) says the same', async () => {
  const html = await printHtml(exportRow(), exportItems());
  assert.ok(html.includes(ENDORSE_WOPAY + ' (LUT: ' + LUT + ')'));
  assert.ok(html.includes('$2,800.00'));
  assert.ok(html.includes('Exchange rate: 1 USD = Rs.83.25'));
});

// ══════════════════════════════════════════════════════════════════════
//  Domestic invoices
// ══════════════════════════════════════════════════════════════════════

renderTest('EE10 a domestic invoice carrying the profile\'s LUT prints no export note at all', async () => {
  const texts = await pdfTexts(domesticRow(), domesticItems());
  assert.ok(texts.some(t => t.includes('Rs.2,360.00')), 'rupees, with the Rs. prefix');
  assert.ok(!texts.some(t => /SUPPLY MEANT FOR EXPORT|LUT:|Exchange rate|INR equivalent|\$/.test(t)),
    'no endorsement, no LUT, no currency');
  const html = await printHtml(domesticRow(), domesticItems());
  assert.ok(html.includes('Rs.2,360.00'));
  assert.ok(!/SUPPLY MEANT FOR EXPORT|LUT:|Exchange rate|INR equivalent/.test(html));
});

renderTest('EE11 an SEZ supply is not an export: no export endorsement', async () => {
  const texts = await pdfTexts(domesticRow({ gst_category: 'sez', supply_type: 'interstate',
    cgst: '0.00', sgst: '0.00', igst: '360.00' }), domesticItems());
  assert.ok(!texts.some(t => /SUPPLY MEANT FOR EXPORT|LUT:/.test(t)));
});
