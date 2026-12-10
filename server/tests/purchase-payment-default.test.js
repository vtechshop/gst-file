// What a NEW purchase's Payment to Vendor section opens on, and what Save
// records from it.
//
// A purchase from a supplier is usually settled when it is entered, so the
// form opens with one payment row for the whole Grand Total rather than
// nothing. The point of these tests is that nothing was duplicated to make
// that work: that row's amount is DERIVED from the rollup total every time
// the preview renders, so it cannot fall out of step with it, and the
// payment status is derived from the rows rather than being a dropdown that
// can disagree with them. PP1-PP6 are the acceptance cases A-F from the
// brief, restated for the multi-entry form.
//
// The real functions run here: purchase-entry.js over the real payments.js
// derivation and the real utils.js formatting, against a DOM stub that
// holds values, children and classes the way elements do.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const ENTRY = rd('client', 'js', 'pages', 'purchase-entry.js');
const PAGE = rd('purchases.html');
const MIRROR = rd('server', 'public', 'purchases.html');

// ── A DOM stub with children ─────────────────────────────────────────
// The payment section builds its rows, so a stub that only holds values by
// id is no longer enough: it has to append, remove, match a class selector
// and walk back up with closest(). Small on purpose — it supports exactly
// the selector shapes purchase-entry.js uses, and nothing else.
function makeDom() {
  const byId = {};

  function matches(n, sel) {
    return String(sel).trim().split(',').some((one) => {
      const s = one.trim();
      const m = /^([a-zA-Z]*)((?:[.#][\w-]+)*)$/.exec(s);
      if (!m) return false;
      if (m[1] && n.tagName !== m[1].toUpperCase()) return false;
      const parts = m[2].match(/[.#][\w-]+/g) || [];
      return parts.every((p) => (p[0] === '#' ? n.id === p.slice(1) : n.classList.contains(p.slice(1))));
    });
  }

  function descendants(n, out = []) {
    n.children.forEach((c) => { out.push(c); descendants(c, out); });
    return out;
  }

  function node(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      children: [], parentNode: null, attrs: {}, dataset: {},
      value: '', textContent: '', disabled: false, title: '', type: '',
      focused: false, _cls: new Set(), _html: '', _id: '',
      get id() { return el._id; },
      set id(v) { el._id = v || ''; if (v) byId[v] = el; },
      get className() { return [...el._cls].join(' '); },
      set className(v) { el._cls = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
      classList: {
        add: (...c) => c.forEach((x) => el._cls.add(x)),
        remove: (...c) => c.forEach((x) => el._cls.delete(x)),
        contains: (c) => el._cls.has(c),
        toggle: (c, on) => {
          if (on === undefined) { if (el._cls.has(c)) el._cls.delete(c); else el._cls.add(c); }
          else if (on) el._cls.add(c); else el._cls.delete(c);
        }
      },
      get options() { return el.children.filter((c) => c.tagName === 'OPTION'); },
      get innerHTML() { return el._html; },
      // Only ever set to '' (to clear) or to a fixed icon here, so there is
      // no markup to parse: '' empties the children, anything else is kept
      // verbatim for a test to read back.
      set innerHTML(v) { el._html = String(v == null ? '' : v); if (!el._html) el.children = []; },
      setAttribute(k, v) { el.attrs[k] = v; if (k === 'id') el.id = v; },
      getAttribute(k) { return el.attrs[k]; },
      appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
      remove() {
        if (el.parentNode) el.parentNode.children = el.parentNode.children.filter((x) => x !== el);
        el.parentNode = null;
        if (el._id && byId[el._id] === el) delete byId[el._id];
      },
      focus() { el.focused = true; },
      scrollIntoView() {},
      closest(sel) { let n = el; while (n) { if (matches(n, sel)) return n; n = n.parentNode; } return null; },
      querySelector(sel) { return descendants(el).find((n) => matches(n, sel)) || null; },
      querySelectorAll(sel) { return descendants(el).filter((n) => matches(n, sel)); }
    };
    return el;
  }

  const document = {
    createElement: (tag) => node(tag),
    // Auto-created on first ask, the way the old harness did: the static
    // page ids exist in purchases.html, and a test should not have to list
    // them. A node the page later builds with the same id replaces it.
    getElementById: (id) => byId[id] || (() => { const n = node('div'); n.id = id; return n; })(),
    // The one shape purchase-entry.js asks for: "#id tag.class".
    querySelectorAll: (sel) => {
      const parts = String(sel).trim().split(/\s+/);
      if (parts.length === 2 && parts[0].startsWith('#')) {
        const root = byId[parts[0].slice(1)];
        return root ? root.querySelectorAll(parts[1]) : [];
      }
      return [];
    },
    querySelector: () => null,
    addEventListener() {},
    documentElement: { setAttribute() {}, removeAttribute() {} }
  };
  return { document, node, byId };
}

// The payment section, the preview boxes and Save's collaborators.
function page({ total = 0, accounts = [], accountsFail = false } = {}) {
  const { document, node } = makeDom();
  const log = { toasts: [], reads: [], loadedItems: [], saves: [], payments: [], many: [], errors: [] };
  let grandTotal = total;
  const chain = new Proxy({}, { get: (t, k) => (k === 'then' ? undefined : () => chain) });

  const sb = {
    console, JSON, Math, Date, Object, Array, String, Number, Boolean, Promise, Error,
    URLSearchParams, parseFloat, parseInt, isNaN, Number_isFinite: Number.isFinite,
    document,
    // new Option(text, value) — what the pickers are built from.
    Option: function Option(text, value) {
      const o = node('option');
      o.textContent = text == null ? '' : String(text);
      o.value = value == null ? '' : String(value);
      return o;
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { search: '' },
    setTimeout: (fn) => fn,
    showToast: (m, t = 'success') => log.toasts.push([t, m]),
    // The grid's total, which is the only thing the opening row depends on.
    computePurchRollups: () => ({ total_amount: grandTotal }),
    // Collaborators this file does not exercise.
    getCurrentUser: async () => ({ id: 'u1' }),
    requireAuth: async () => ({ id: 'u1' }),
    initNavUser() {}, setupLogoutBtn() {}, setupMobileMenu() {},
    loadUserProfile: async () => {}, populatePurchStateOptions() {},
    populateGstCategorySelect() {}, loadPurchVendorsList: async () => {},
    initPurchaseItems: async () => {}, resetPurchaseItems() {},
    restorePurchTransport() {},
    loadPurchItemsIntoTable: (rows) => log.loadedItems.push(rows),
    detectPurchSupplyType() {}, updatePurchGstinValidationStatus() {},
    renderGstinStatusInto() {}, updatePurchVendorPrompt() {},
    validateGstin: () => ({ valid: true }),
    readMaybeOne: async () => { log.reads.push('one'); return sb.__record ?? null; },
    readAll: async () => { log.reads.push('all'); return [sb.__items || []]; },
    sessionStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    _supabase: { from: () => chain },
    GST_CUSTOMER_CATEGORY_DEFAULT: 'regular',
    toISO: () => '2026-11-17',
    savePurchaseWithItems: async (...a) => { log.saves.push(JSON.parse(JSON.stringify(a))); return 'p-new'; },
    handleApiError: (e, m) => log.errors.push(m)
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  // The real helpers, not stand-ins: formatNum/round2 from utils.js and the
  // whole payment derivation from payments.js.
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  vm.runInContext(rd('client', 'js', 'pages', 'payments.js'), sb, { filename: 'payments.js' });
  vm.runInContext(ENTRY, sb, { filename: 'purchase-entry.js' });
  // Stubs that the scripts above replaced with their real declarations:
  // showToast (utils.js, which wants a live document.body), and the three
  // that would post to the server. Put the recorders back now that
  // everything is evaluated, or the save tests would measure the real ones.
  sb.showToast = (m, t = 'success') => log.toasts.push([t, m]);
  sb.recordPayment = async (...a) => { log.payments.push(JSON.parse(JSON.stringify(a))); return { ok: true }; };
  sb.recordManyPayments = async (...a) => { log.many.push(JSON.parse(JSON.stringify(a))); return { ok: true, entries_recorded: a[2].length }; };
  sb.loadActiveBankAccounts = async () => (accountsFail ? null : accounts);

  const api = {
    sb, log,
    get: (id) => document.getElementById(id),
    rows: () => document.getElementById('purchPayBody').querySelectorAll('tr.purch-pay-row'),
    // One row's controls, by what they are rather than by cell order.
    cells: (i) => {
      const tr = api.rows()[i];
      return {
        tr,
        date: tr.querySelector('.purch-pay-date'),
        method: tr.querySelector('.purch-pay-method'),
        bank: tr.querySelector('.purch-pay-bank'),
        reference: tr.querySelector('.purch-pay-reference'),
        amount: tr.querySelector('.purch-pay-amount'),
        remove: tr.querySelector('.btn-icon')
      };
    },
    preview: () => ({
      total: document.getElementById('purchPreviewTotal').value,
      paid: document.getElementById('purchPreviewReceived').value,
      balance: document.getElementById('purchPreviewBalance').value,
      status: document.getElementById('purchPreviewStatus').innerHTML,
      error: document.getElementById('purchPaymentAmountError')
    }),
    setTotal: (t) => { grandTotal = t; },
    run: (code) => vm.runInContext(code, sb)
  };
  return api;
}

// Values that come back out of the sandbox carry ITS Array/Object
// prototypes, which deepStrictEqual counts as a difference. Compared by
// content instead, which is what these cases are about.
const plain = (v) => JSON.parse(JSON.stringify(v));

// A new purchase, filled in and ready to save, with its opening row.
function readyToSave(p) {
  p.get('purchVendorName').value = 'Sri Lakshmi Traders';
  p.get('purchNum').value = 'PUR-050';
  p.get('purchDate').value = '2026-11-10';
  p.get('purchState').value = 'Tamil Nadu';
  p.get('purchSupply').value = 'intrastate';
  p.run('resetPurchPaymentRows()');
  return p;
}

// ══════════════════════════════════════════════════════════════════════
test('PP1 (A) a new purchase opens with one payment row that follows the Grand Total', () => {
  // The markup the browser parses, on the page and in the mirror it serves:
  // an entry table, and no status dropdown to disagree with it.
  for (const [where, html] of [['purchases.html', PAGE], ['server/public/purchases.html', MIRROR]]) {
    assert.match(html, /<tbody id="purchPayBody"><\/tbody>/, where + ' must have the entry table');
    assert.match(html, /onclick="addPurchPaymentRow\(\)"/, where + ' must offer another row');
    assert.match(html, /onclick="payPurchBalance\(\)"/, where + ' must offer Pay Full Balance');
    assert.strictEqual(/id="purchPaymentStatus"/.test(html), false,
      where + ': the status dropdown is gone — the status is derived from the rows');
    assert.strictEqual(/id="purchPaymentAmount"[^E]/.test(html), false,
      where + ': and so is the single amount field');
  }
  const p = page({ total: 10000 });
  p.run('resetPurchPaymentRows()');
  assert.strictEqual(p.rows().length, 1, 'exactly one row to start');
  const c = p.cells(0);
  assert.strictEqual(c.method.value, 'cash', 'cash by default');
  assert.strictEqual(c.amount.dataset.auto, '1', 'and its amount follows the total');
  assert.strictEqual(c.amount.value, '10000.00');
});

test('PP2 (B) the opening row pays the Grand Total and leaves no balance', () => {
  const p = page({ total: 10000 });
  p.run('resetPurchPaymentRows()');
  const v = p.preview();
  assert.strictEqual(v.total, '₹10,000.00');
  assert.strictEqual(v.paid, '₹10,000.00', 'Amount Paid is the Grand Total');
  assert.strictEqual(v.balance, '₹0.00', 'nothing remaining');
  assert.match(v.status, /badge-green/);
  assert.match(v.status, /Paid/);
});

test('PP3 (B) the opening amount follows the Grand Total as the items change', () => {
  // The requirement that the figure never goes stale. Nothing is stored:
  // the auto row is re-derived from the rollup on every render, so adding a
  // product or editing a quantity, rate, GST or transport charge moves it.
  const p = page({ total: 10000 });
  p.run('resetPurchPaymentRows()');
  for (const t of [10000, 11800, 23600, 24100.5, 0]) {
    p.setTotal(t);
    p.run('renderPurchPaymentPreview()');
    const v = p.preview();
    assert.strictEqual(v.paid, v.total, 'Amount Paid tracks the Grand Total at ' + t);
    assert.strictEqual(v.balance, '₹0.00', 'and the balance stays nil at ' + t);
  }
  // ...until it is typed in, which takes the box over for good.
  p.setTotal(5000);
  p.run('renderPurchPaymentPreview()');
  const amt = p.cells(0).amount;
  amt.value = '1234.50';
  p.run('onPurchPaymentAmountInput(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[0].querySelector(".purch-pay-amount"))');
  assert.strictEqual(amt.dataset.auto, undefined, 'it stops following the total');
  p.setTotal(8000);
  p.run('renderPurchPaymentPreview()');
  assert.strictEqual(amt.value, '1234.50', 'and keeps exactly what was entered');
  assert.strictEqual(p.preview().balance, '₹6,765.50');
});

test('PP4 (C) clearing the rows pays nothing and leaves the whole total outstanding', () => {
  const p = page({ total: 10000 });
  p.run('resetPurchPaymentRows()');
  p.run('clearPurchPaymentRows()');
  const v = p.preview();
  assert.strictEqual(v.paid, '₹0.00');
  assert.strictEqual(v.balance, '₹10,000.00');
  assert.match(v.status, /Unpaid/);
  assert.strictEqual(p.rows().length, 0, 'no rows left');
  // The table says what that means rather than sitting empty.
  assert.match(p.get('purchPayEmptyRow').querySelectorAll('td')[0].textContent, /saved as Unpaid/);
  // And Save records nothing at all from it.
  assert.deepStrictEqual(plain(p.run('collectPurchPaymentEntries()')), []);
});

test('PP5 (D) a part payment works out the balance, and an over-payment is refused', () => {
  const p = page({ total: 10000 });
  p.run('clearPurchPaymentRows()');
  p.run('addPurchPaymentRow()');
  const c = p.cells(0);
  assert.match(c.date.value, /^\d{4}-\d{2}-\d{2}$/, 'dated the purchase (or today) unless changed');
  c.amount.value = '4000';
  p.run('renderPurchPaymentPreview()');
  let v = p.preview();
  assert.strictEqual(v.paid, '₹4,000.00');
  assert.strictEqual(v.balance, '₹6,000.00');
  assert.match(v.status, /Partially Paid/);

  // The balance follows a changed total here too.
  p.setTotal(12000);
  p.run('renderPurchPaymentPreview()');
  assert.strictEqual(p.preview().balance, '₹8,000.00');

  // More than the total is refused by Save, with the figure left in place
  // to be corrected rather than silently rewritten.
  c.amount.value = '20000';
  p.run('renderPurchPaymentPreview()');
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), false, 'Save refuses an over-payment');
  assert.strictEqual(c.amount.value, '20000', 'and keeps what was typed');
  assert.strictEqual(p.preview().error.classList.contains('d-none'), false, 'with the inline error showing');
});

test('PP5b the sum of several rows is what is checked, not any single one', () => {
  const p = page({ total: 25000 });
  p.run('clearPurchPaymentRows()');
  // The brief's own example: cash 5,000 + SBI 10,000 + HDFC 5,000.
  [5000, 10000, 5000].forEach(() => p.run('addPurchPaymentRow()'));
  [5000, 10000, 5000].forEach((amt, i) => { p.cells(i).amount.value = String(amt); });
  p.run('renderPurchPaymentPreview()');
  let v = p.preview();
  assert.strictEqual(v.paid, '₹20,000.00', 'total paid');
  assert.strictEqual(v.balance, '₹5,000.00', 'remaining');
  assert.match(v.status, /Partially Paid/);
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), true);

  // One rupee more than the total, spread across rows, is still refused.
  p.cells(2).amount.value = '10001';
  p.run('renderPurchPaymentPreview()');
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), false);
});

test('PP6 (E) editing an existing purchase shows what it recorded, and changes nothing', async () => {
  const p = page({ total: 0 });
  p.sb.__record = {
    id: 'p-1', vendor_name: 'Sri Lakshmi Traders', purchase_number: 'PUR-014',
    purchase_date: '2026-10-02', supply_type: 'intrastate',
    payment_status: 'partial', amount_paid: 4000, total_amount: 10000
  };
  p.sb.__items = [{ id: 'i1', product_name: 'Mixer', quantity: 1, sort_order: 1 }];
  await p.run("loadPurchaseForEdit('p-1')");

  // The saved status, named in full - not the new-purchase default.
  assert.strictEqual(p.get('purchPaymentEditStatusText').textContent, 'Partially Paid');
  // ...with its own figures beside it.
  assert.strictEqual(p.get('purchPaymentEditAmounts').textContent,
    ' Amount Paid ₹4,000.00, Remaining Balance ₹6,000.00.');
  // The entry table is not on screen at all, so the opening row cannot be
  // applied to a historical purchase by any route.
  assert.strictEqual(p.get('purchPaymentEditableFields').classList.contains('d-none'), true);
  assert.strictEqual(p.get('purchPaymentPreview').classList.contains('d-none'), true);
  assert.strictEqual(p.get('purchPaymentEditNote').classList.contains('d-none'), false);
  assert.strictEqual(p.get('purchPageTitle').textContent, 'Edit Purchase');

  // And Save still leaves payment_status/amount_paid out of an update: the
  // ledger owns them, so editing a purchase cannot rewrite its history.
  const save = ENTRY.slice(ENTRY.indexOf('const headerBase = {'));
  assert.match(save, /if \(wasNew\) \{ headerBase\.payment_status = 'unpaid'; headerBase\.amount_paid = 0; \}/);
});

test('PP7 (E) a purchase saved as fully paid reads back as fully paid', async () => {
  const p = page({ total: 0 });
  p.sb.__record = { id: 'p-2', payment_status: 'paid', amount_paid: 7500, total_amount: 7500 };
  p.sb.__items = [];
  await p.run("loadPurchaseForEdit('p-2')");
  assert.strictEqual(p.get('purchPaymentEditStatusText').textContent, 'Paid in Full');
  assert.strictEqual(p.get('purchPaymentEditAmounts').textContent,
    ' Amount Paid ₹7,500.00, Remaining Balance ₹0.00.');
});

test('PP8 (F) Reset returns a new purchase to one row for the whole total', () => {
  const p = page({ total: 10000 });
  p.run('clearPurchPaymentRows()');
  p.run('addPurchPaymentRow()');
  p.cells(0).amount.value = '2500';
  p.cells(0).reference.value = 'UTR-9';
  p.run('addPurchPaymentRow()');
  p.run('clearPurchaseFormFields()');

  assert.strictEqual(p.rows().length, 1, 'back to the single opening row');
  const c = p.cells(0);
  assert.strictEqual(c.method.value, 'cash');
  assert.strictEqual(c.reference.value, '', 'the typed reference is gone');
  assert.strictEqual(c.amount.dataset.auto, '1', 'and the amount follows the total again');
  assert.strictEqual(p.get('purchPageTitle').textContent, 'New Purchase');
  // The fields are editable again, which is what a new purchase needs.
  assert.strictEqual(p.get('purchPaymentEditableFields').classList.contains('d-none'), false);
});

test('PP9 what Save records is one submission carrying every row', () => {
  // Pinned as it is: all the rows go through record-many under ONE token,
  // so the server writes every entry or none of them, and nothing reaches
  // the row itself — the ledger decides the status.
  const save = ENTRY.slice(ENTRY.indexOf('if (wasNew) {', ENTRY.indexOf('savePurchaseWithItems')));
  assert.match(save, /const entries = collectPurchPaymentEntries\(\);/);
  assert.match(save, /if \(entries\.length\) \{/, 'no rows records nothing at all');
  assert.match(save, /await recordManyPayments\('purchase', id, entries, purchPaymentToken\(\)\)/);
  assert.strictEqual(/recordPayment\('purchase', id/.test(save), false,
    'never one call per row — that could leave a purchase half paid');
});

test('PP10 the changed assets carry new cache keys', () => {
  for (const [where, html] of [['purchases.html', PAGE], ['the mirror', MIRROR]]) {
    assert.ok(html.includes('client/js/pages/purchase-entry.js?v=37'), where + ' must serve purchase-entry.js at v=37');
    assert.ok(html.includes('client/js/pages/payments.js?v=32'), where + ' must serve payments.js at v=32');
  }
});

// ══════════════════════════════════════════════════════════════════════
//  What reaches the vendor ledger
// ══════════════════════════════════════════════════════════════════════
//
// recordManyPayments() is the real ledger call (it posts to
// server/src/routes/payments.js, which writes every entry in one
// transaction and recomputes payment_status/amount_paid from the payments
// table), so "exactly once, right amounts, right dates" is a statement
// about the log of calls to it.

test('PP11 the opening row records the full payment exactly once, dated the purchase', async () => {
  const p = page({ total: 23600 });
  readyToSave(p);
  await p.run('savePurchase()');

  assert.strictEqual(p.log.many.length, 1, 'exactly one submission — not none, not two');
  const [kind, id, entries, token] = p.log.many[0];
  assert.strictEqual(kind, 'purchase');
  assert.strictEqual(id, 'p-new', 'against the purchase that was just written');
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].amount, 23600, 'the whole Grand Total');
  assert.strictEqual(entries[0].date, '2026-11-10', 'the PURCHASE date, not today');
  assert.strictEqual(entries[0].method, 'cash');
  assert.strictEqual(entries[0].bankAccountId, null, 'cash carries no bank account');
  assert.strictEqual(entries[0].note, 'Recorded at purchase creation');
  assert.match(token, /^[0-9a-f-]{36}$/, 'under one idempotency token');
  // One row write, one submission. The row itself is still written
  // unpaid/0: the ledger is what decides the status.
  assert.strictEqual(p.log.saves.length, 1);
  assert.strictEqual(p.log.saves[0][1].payment_status, 'unpaid');
  assert.strictEqual(p.log.saves[0][1].amount_paid, 0);
  assert.deepStrictEqual(p.log.toasts, [['success', 'Purchase saved successfully!']]);
});

test('PP12 no payment rows records nothing at all', async () => {
  const p = page({ total: 23600 });
  readyToSave(p);
  p.run('clearPurchPaymentRows()');
  await p.run('savePurchase()');
  assert.strictEqual(p.log.many.length, 0, 'nothing reaches the vendor ledger');
  assert.strictEqual(p.log.payments.length, 0);
  assert.strictEqual(p.log.saves.length, 1, 'the purchase itself is still saved');
});

test('PP13 a part payment records only the amount entered, on its own date', async () => {
  const p = page({ total: 23600 });
  readyToSave(p);
  const c = p.cells(0);
  c.amount.value = '10000';
  c.date.value = '2026-11-12';
  await p.run('savePurchase()');
  assert.strictEqual(p.log.many.length, 1);
  const entries = p.log.many[0][2];
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].amount, 10000, 'the entered amount, never the total');
  assert.strictEqual(entries[0].date, '2026-11-12', 'its own payment date');
});

test('PP13b cash and two bank accounts go out as ONE submission', async () => {
  const p = page({
    total: 25000,
    accounts: [
      { id: 'b-sbi', nickname: 'SBI Current', account_number: '123456789012', is_active: true },
      { id: 'b-hdfc', nickname: 'HDFC OD', account_number: '998877665544', is_active: true }
    ]
  });
  readyToSave(p);
  await p.run('loadPurchBankAccounts()');
  p.run('clearPurchPaymentRows()');
  [0, 1, 2].forEach(() => p.run('addPurchPaymentRow()'));

  p.cells(0).amount.value = '5000';                                   // cash
  p.cells(1).method.value = 'bank_transfer';
  p.run('onPurchPaymentMethodChange(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[1].querySelector(".purch-pay-method"))');
  p.cells(1).bank.value = 'b-sbi';
  p.cells(1).amount.value = '10000';
  p.cells(2).method.value = 'bank_transfer';
  p.run('onPurchPaymentMethodChange(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[2].querySelector(".purch-pay-method"))');
  p.cells(2).bank.value = 'b-hdfc';
  p.cells(2).amount.value = '5000';
  p.run('renderPurchPaymentPreview()');

  // The brief's example, before Save: 20,000 paid, 5,000 remaining.
  assert.strictEqual(p.preview().paid, '₹20,000.00');
  assert.strictEqual(p.preview().balance, '₹5,000.00');
  assert.match(p.preview().status, /Partially Paid/);

  await p.run('savePurchase()');
  assert.strictEqual(p.log.many.length, 1, 'ONE submission, so it cannot be half filed');
  const entries = p.log.many[0][2];
  assert.deepStrictEqual(plain(entries).map((e) => [e.amount, e.method, e.bankAccountId]), [
    [5000, 'cash', null],
    [10000, 'bank_transfer', 'b-sbi'],
    [5000, 'bank_transfer', 'b-hdfc']
  ]);
});

test('PP14 updating an existing purchase records no payment, so none can double up', async () => {
  const p = page({ total: 23600 });
  p.sb.__record = { id: 'p-9', payment_status: 'paid', amount_paid: 23600, total_amount: 23600 };
  p.sb.__items = [];
  await p.run("loadPurchaseForEdit('p-9')");
  p.get('purchNum').value = 'PUR-009';
  p.get('purchDate').value = '2026-11-10';
  p.get('purchVendorName').value = 'Sri Lakshmi Traders';
  await p.run('savePurchase()');

  assert.strictEqual(p.log.many.length, 0,
    'an update never records a payment — that is why editing cannot duplicate one');
  assert.strictEqual(p.log.saves.length, 1, 'the update itself went through');
  const header = p.log.saves[0][1];
  assert.strictEqual('payment_status' in header, false, 'and leaves the saved status alone');
  assert.strictEqual('amount_paid' in header, false, 'and the saved amount alone');
  assert.deepStrictEqual(p.log.toasts, [['success', 'Purchase updated successfully!']]);
});

// ══════════════════════════════════════════════════════════════════════
//  Which account the money left
// ══════════════════════════════════════════════════════════════════════

test('PP15 a bank transfer must name an account, and Save says which row', async () => {
  const p = page({ total: 10000, accounts: [{ id: 'b-sbi', nickname: 'SBI Current', account_number: '123456789012', is_active: true }] });
  readyToSave(p);
  await p.run('loadPurchBankAccounts()');
  const c = p.cells(0);
  c.method.value = 'bank_transfer';
  p.run('onPurchPaymentMethodChange(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[0].querySelector(".purch-pay-method"))');
  assert.strictEqual(c.bank.disabled, false, 'the picker opens for a transfer');

  assert.strictEqual(p.run('validatePurchPaymentAmount()'), false, 'and Save refuses it empty');
  assert.match(p.get('purchPaymentAmountError').textContent, /Payment 1: a bank transfer must name/);

  c.bank.value = 'b-sbi';
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), true, 'named, it goes through');
  await p.run('savePurchase()');
  assert.strictEqual(p.log.many[0][2][0].bankAccountId, 'b-sbi');
});

test('PP16 cash never carries a bank account, even if one was picked first', async () => {
  const p = page({ total: 10000, accounts: [{ id: 'b-sbi', nickname: 'SBI Current', account_number: '123456789012', is_active: true }] });
  readyToSave(p);
  await p.run('loadPurchBankAccounts()');
  const c = p.cells(0);
  c.method.value = 'upi';
  p.run('onPurchPaymentMethodChange(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[0].querySelector(".purch-pay-method"))');
  c.bank.value = 'b-sbi';
  // ...and then changed back to cash.
  c.method.value = 'cash';
  p.run('onPurchPaymentMethodChange(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[0].querySelector(".purch-pay-method"))');
  assert.strictEqual(c.bank.disabled, true, 'the picker is put away');
  assert.strictEqual(c.bank.value, '', 'and emptied');
  await p.run('savePurchase()');
  assert.strictEqual(p.log.many[0][2][0].bankAccountId, null);
});

test('PP17 only ACTIVE accounts are offered, and a failed read says so', async () => {
  const p = page({
    total: 1000,
    accounts: [{ id: 'b-1', nickname: 'SBI Current', account_number: '123456789012', is_active: true }]
  });
  await p.run('loadPurchBankAccounts()');
  p.run('resetPurchPaymentRows()');
  const opts = plain(p.cells(0).bank.options.map((o) => [o.value, o.textContent]));
  assert.deepStrictEqual(opts, [['', '— None —'], ['b-1', 'SBI Current (••9012)']],
    'the account is named by its nickname and the LAST FOUR digits only');
  assert.strictEqual(opts.some(([, label]) => label.includes('123456789012')), false,
    'the full account number is never in a picker');

  // loadActiveBankAccounts() itself failing is not "you have no accounts".
  const q = page({ total: 1000, accountsFail: true });
  await q.run('loadPurchBankAccounts()');
  q.run('resetPurchPaymentRows()');
  assert.deepStrictEqual(plain(q.cells(0).bank.options.map((o) => o.textContent)), ['Accounts unavailable']);
});

test('PP18 a row started and left blank is refused rather than silently dropped', () => {
  const p = page({ total: 10000 });
  p.run('clearPurchPaymentRows()');
  p.run('addPurchPaymentRow()');
  // Nothing typed anywhere: that is "I do not want this row", and it is
  // ignored without complaint.
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), true);
  assert.deepStrictEqual(plain(p.run('collectPurchPaymentEntries()')), []);

  // A reference with no amount is a row somebody started and left.
  p.cells(0).reference.value = 'UTR-123';
  assert.strictEqual(p.run('validatePurchPaymentAmount()'), false);
  assert.match(p.get('purchPaymentAmountError').textContent, /Payment 1: enter an amount/);
});

test('PP19 Pay Full Balance fills what is left, once', () => {
  const p = page({ total: 25000 });
  p.run('clearPurchPaymentRows()');
  p.run('addPurchPaymentRow()');
  p.cells(0).amount.value = '5000';
  p.run('renderPurchPaymentPreview()');

  p.run('payPurchBalance()');
  assert.strictEqual(p.rows().length, 2, 'a new row for the remainder');
  assert.strictEqual(p.cells(1).amount.value, '20000.00');
  assert.strictEqual(p.preview().balance, '₹0.00');
  assert.match(p.preview().status, /Paid/);

  // Nothing left to pay, so it says so rather than adding a zero row.
  p.run('payPurchBalance()');
  assert.strictEqual(p.rows().length, 2);
  assert.deepStrictEqual(p.log.toasts.slice(-1), [['warning', 'The payments entered already cover the Grand Total.']]);
});

test('PP20 one token per submission, and the next purchase gets its own', async () => {
  const p = page({ total: 10000 });
  readyToSave(p);
  const first = p.run('purchPaymentToken()');
  assert.strictEqual(p.run('purchPaymentToken()'), first, 'one submission, one token');
  assert.match(first, /^[0-9a-f-]{36}$/);

  await p.run('savePurchase()');
  assert.strictEqual(p.log.many[0][3], first, 'filed under the token the form was holding');
  // The form cleared itself for the next purchase, which is a different act
  // of paying and must never be filed under the token that covered this one.
  assert.notStrictEqual(p.run('purchPaymentToken()'), first);
});

test('PP20b a submission that fails still saved the purchase, and says the payment did not land', async () => {
  const p = page({ total: 10000 });
  readyToSave(p);
  p.sb.recordManyPayments = async () => ({ ok: false, error: { message: 'timeout' } });
  await p.run('savePurchase()');
  assert.strictEqual(p.log.saves.length, 1, 'the purchase itself is saved');
  assert.deepStrictEqual(plain(p.log.errors), ['Purchase saved, but the payment could not be recorded'],
    'and the failure is reported rather than passing as a success');
});

test('PP21 a row removed with its own button leaves the rest alone', () => {
  const p = page({ total: 30000 });
  p.run('clearPurchPaymentRows()');
  [0, 1, 2].forEach(() => p.run('addPurchPaymentRow()'));
  [1000, 2000, 3000].forEach((a, i) => { p.cells(i).amount.value = String(a); });
  p.run('renderPurchPaymentPreview()');
  assert.strictEqual(p.preview().paid, '₹6,000.00');

  p.run('removePurchPaymentRow(document.getElementById("purchPayBody").querySelectorAll("tr.purch-pay-row")[1].querySelector(".btn-icon"))');
  assert.strictEqual(p.rows().length, 2);
  assert.deepStrictEqual(plain(p.run('collectPurchPaymentEntries()')).map((e) => e.amount), [1000, 3000]);
  assert.strictEqual(p.preview().paid, '₹4,000.00');
});
