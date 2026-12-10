// =============================================
// Purchase Entry (purchases.html) — mirrors js/invoice-entry.js's
// structure (vendor autocomplete, GST Verification, supply-type
// auto-detect, save orchestration) with the differences called out in
// the approved plan: no B2B/B2C split (a purchase always has exactly
// one vendor), Purchase Number is manual-only (no dual Auto Generate
// system), no Transport section (that's an outbound-dispatch concept),
// and no PDF/Print/WhatsApp/Email share panel (not requested — that
// stays a Sales-invoice-only feature).
// =============================================

let purchEditId = null;
let purchVendorsList = [];

async function initPurchaseEntry() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);
  populatePurchStateOptions();
  populateGstCategorySelect('purchGstCategory');   // same list as Invoice Entry
  await loadPurchVendorsList(user.id);
  await initPurchaseItems(user.id, 'purchase', { unitSelect: true, transport: true });
  setPurchValue('purchDate', toISO(new Date()));

  const params = new URLSearchParams(window.location.search);
  const editId = params.get('id');

  if (editId) {
    await loadPurchaseForEdit(editId);
  } else {
    const pf = sessionStorage.getItem('prefill_vendor');
    if (pf) {
      try {
        const v = JSON.parse(pf);
        if (v.id) purchSelectedVendorId = v.id;
        if (v.name) setPurchValue('purchVendorName', v.name);
        if (v.gstin) setPurchValue('purchGstin', v.gstin);
        if (v.phone) setPurchValue('purchPhone', v.phone);
        if (v.address) setPurchValue('purchAddress', v.address);
        if (v.state) setPurchValue('purchState', v.state);
      } catch {}
      sessionStorage.removeItem('prefill_vendor');
    }
    // The opening payment row, and the preview (Amount Paid, Remaining
    // Balance, status badge) drawn straight away rather than left blank
    // until the first item is added. Doing it here as well as in
    // clearPurchaseFormFields() means the page cannot open on one thing
    // and Reset return to another.
    //
    // Accounts first: a row drawn before them has an empty picker, and
    // loadPurchBankAccounts() would have to refill it. Only a new purchase
    // needs them — editing one shows what it recorded and offers no picker.
    await loadPurchBankAccounts();
    resetPurchPaymentRows();
    initPurchManageBankLink();
    document.getElementById('purchVendorName')?.focus();
  }

  detectPurchSupplyType();
  updatePurchGstinValidationStatus();
}

function getPurchText(id) { return document.getElementById(id)?.value?.trim() || ''; }
function setPurchValue(id, v) { const el = document.getElementById(id); if (el) el.value = v ?? ''; }

function updatePurchGstinValidationStatus() {
  renderGstinStatusInto('purchGstinStatus', getPurchText('purchGstin'));
}

function onPurchGstinInput(el) {
  el.value = el.value.toUpperCase();
  detectPurchSupplyType();
  updatePurchGstinValidationStatus();
}

// Same math as Invoice Entry's detectSupplyType() — Intrastate/
// Interstate only ever depends on comparing two state codes/names, it
// doesn't matter which side is "the business" vs "the other party".
function detectPurchSupplyType() {
  const profile = (typeof getCachedProfile === 'function') ? getCachedProfile() : null;
  const businessGstin = (profile?.gstin || '').toUpperCase();
  const businessState = profile?.state || '';
  const vendorGstin = getPurchText('purchGstin').toUpperCase();
  const vendorState = document.getElementById('purchState')?.value || '';

  // State (the actual "place of supply" field) takes priority whenever
  // it's filled in — see Invoice Entry's detectSupplyType() for why: a
  // vendor GSTIN left over from before the State dropdown was changed
  // can't be allowed to silently outrank the state just explicitly
  // picked. Same fix applied here and to Purchase Return's
  // detectRetSupplyType() during the release audit.
  let supply = 'intrastate';
  if (businessState && vendorState) {
    supply = businessState === vendorState ? 'intrastate' : 'interstate';
  } else if (businessGstin.length >= 2 && vendorGstin.length >= 2) {
    supply = businessGstin.slice(0, 2) === vendorGstin.slice(0, 2) ? 'intrastate' : 'interstate';
  }

  const hidden = document.getElementById('purchSupply');
  if (hidden) {
    const changed = hidden.value !== supply;
    hidden.value = supply;
    if (changed) hidden.dispatchEvent(new Event('change'));
  }
  const badge = document.getElementById('purchSupplyBadge');
  if (badge) {
    badge.textContent = supply === 'interstate' ? 'Interstate' : 'Intrastate';
    badge.className = 'badge ' + (supply === 'interstate' ? 'badge-blue' : 'badge-green');
  }
}

function populatePurchStateOptions() {
  const sel = document.getElementById('purchState');
  if (!sel) return;
  sel.innerHTML = '<option value="">Select State</option>' + INDIAN_STATES.map(s => `<option value="${s}">${s}</option>`).join('');
}

// ── Vendor Master helpers ────────────────────────────
let purchSelectedVendorId = null;

async function loadPurchVendorsList(userId) {
  const { data, error } = await _supabase.from('vendors').select('*').eq('user_id', userId);
  // Reported and abandoned rather than rendered as an empty list — an
  // empty table is indistinguishable from having no records at all.
  if (error) { handleApiError(error, 'Could not load Vendor Master'); return; }
  purchVendorsList = (data || []);
  const dl = document.getElementById('purchVendorDatalist');
  if (dl) {
    dl.innerHTML = purchVendorsList.map(v =>
      `<option value="${escItemHtml(v.name)}">${v.gstin ? '(' + v.gstin + ')' : ''}</option>`
    ).join('');
  }
}

// Which vendor fields this page auto-filled, and the exact value written to
// each. Kept so that switching to a vendor who isn't in Vendor Master can
// undo precisely those fields — and nothing the user typed themselves.
let purchAutoFilled = {};

// Fills a field only when it's empty (the long-standing rule: never clobber
// something already entered) and records what was written.
function autoFillVendorField(id, value) {
  const el = document.getElementById(id);
  if (!el || el.value || !value) return;
  el.value = value;
  purchAutoFilled[id] = value;
}

// GST Category needs its own version of the above. A <select> always holds
// a value, so "don't overwrite what is already there" would never fill it.
// The rule that actually matters is the same one though: replace it while it
// still holds whatever was put there automatically (or the untouched
// default), and leave it alone once the user has chosen something himself.
function autoFillVendorGstCategory(value) {
  const el = document.getElementById('purchGstCategory');
  if (!el) return;
  const auto = purchAutoFilled.purchGstCategory;
  const untouched = auto === undefined
    ? el.value === GST_CUSTOMER_CATEGORY_DEFAULT
    : el.value === auto;
  if (!untouched) return;
  el.value = gstCustomerCategory({ gst_category: value });
  purchAutoFilled.purchGstCategory = el.value;
}

// Undoes the auto-fill when the vendor name stops matching Vendor Master.
// A field is only cleared if it still holds exactly what was auto-filled —
// if the user edited it afterwards, that edit is theirs and is left alone.
// Fields they filled in before picking a vendor were never auto-filled, so
// they aren't in the record and are never touched.
function clearAutoFilledVendorFields() {
  Object.entries(purchAutoFilled).forEach(([id, filled]) => {
    const el = document.getElementById(id);
    if (!el || el.value !== filled) return;
    // A select has no blank state to go back to, so the category returns to
    // the default rather than being emptied into nothing.
    el.value = (id === 'purchGstCategory') ? GST_CUSTOMER_CATEGORY_DEFAULT : '';
  });
  purchAutoFilled = {};
}

function onPurchVendorInput() {
  const name = getPurchText('purchVendorName');
  const vendor = purchVendorsList.find(v => v.name.toLowerCase() === name.toLowerCase());
  purchSelectedVendorId = vendor ? vendor.id : null;
  // Known -> unknown: drop the previous vendor's details so a new vendor is
  // never saved carrying them, and so a stale GSTIN can't fail validation on
  // a name it has nothing to do with. A no-op when nothing was auto-filled.
  if (!vendor) clearAutoFilledVendorFields();
  updatePurchVendorPrompt();
  if (!vendor) { detectPurchSupplyType(); updatePurchGstinValidationStatus(); return; }
  autoFillVendorField('purchGstin',   vendor.gstin ? vendor.gstin.toUpperCase() : '');
  autoFillVendorField('purchPhone',   vendor.phone);
  autoFillVendorField('purchAddress', vendor.address);
  autoFillVendorField('purchState',   vendor.state);

  // The vendor's usual GST status, prefilled the same only-fill-what-is-empty
  // way as the fields above. Changing it here changes THIS purchase only —
  // the vendor master is written by Vendor Master, never from this form.
  autoFillVendorGstCategory(vendor.gst_category);
  detectPurchSupplyType();
  updatePurchGstinValidationStatus();
}

function onPurchGstinBlur() {
  const value = getPurchText('purchGstin').toUpperCase();
  if (!value || !isValidGstinFormat(value)) return;
  const match = purchVendorsList.find(v => (v.gstin || '').toUpperCase() === value);
  if (!match) return;
  purchSelectedVendorId = match.id;
  if (!getPurchText('purchVendorName')) setPurchValue('purchVendorName', match.name);
  // Recorded the same way as the name-driven auto-fill, so these are undone
  // too if the vendor name is later changed to one not in Vendor Master.
  autoFillVendorField('purchPhone',   match.phone);
  autoFillVendorField('purchAddress', match.address);
  autoFillVendorField('purchState',   match.state);
  detectPurchSupplyType();
  updatePurchVendorPrompt();   // name just resolved to a known vendor — nothing to offer
}

// ── "New vendor?" inline prompt ──────────────────────
// Offers to add an unrecognised vendor to Vendor Master, inline under the
// Vendor Details fields — never a popup, so it can't interrupt data entry.
// Purely additive: whichever button is pressed (or neither), the purchase
// saves exactly as it did before.

// Remembers the name the user last chose to Skip, so the panel stays hidden
// for that vendor but comes back if they type a different new one.
let purchVendorPromptSkippedFor = null;

function updatePurchVendorPrompt() {
  const panel = document.getElementById('purchNewVendorPanel');
  if (!panel) return;
  const name = getPurchText('purchVendorName');
  const known = !!purchVendorsList.find(v => v.name.toLowerCase() === name.toLowerCase());
  const skipped = purchVendorPromptSkippedFor === name.toLowerCase();
  // Nothing typed, already in Vendor Master, or dismissed for this name.
  panel.classList.toggle('d-none', !name || known || skipped);
}

function skipNewVendorPrompt() {
  purchVendorPromptSkippedFor = getPurchText('purchVendorName').toLowerCase();
  updatePurchVendorPrompt();
}

// Reuses saveVendorFromPurchaseForm() rather than repeating the insert and
// its GSTIN check. On success the vendor list is already refreshed, so
// re-running the lookup both hides the panel and links this purchase to the
// newly created vendor exactly as picking an existing one would.
async function saveNewVendorFromPrompt() {
  const btn = document.getElementById('purchSaveVendorBtn');
  if (btn) btn.disabled = true;                    // no double-insert on a double click
  try {
    if (await saveVendorFromPurchaseForm()) onPurchVendorInput();
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Returns true only when a vendor row was actually created. The existing
// header button ignores the value, so its behaviour is unchanged.
async function saveVendorFromPurchaseForm() {
  const user = await getCurrentUser();
  if (!user) return false;
  const name = getPurchText('purchVendorName');
  if (!name) { showToast('Enter vendor name first.', 'error'); return false; }
  const exists = purchVendorsList.find(v => v.name.toLowerCase() === name.toLowerCase());
  if (exists) { showToast('Vendor already saved!', 'warning'); return false; }
  const gstin = getPurchText('purchGstin');
  if (gstin && !validateGstin(gstin).valid) { showToast('GSTIN is invalid — correct it (or clear it) before saving to Vendor Master.', 'error'); return false; }
  const { error } = await _supabase.from('vendors').insert({
    user_id: user.id, name, gstin, phone: getPurchText('purchPhone'),
    address: getPurchText('purchAddress'), state: document.getElementById('purchState')?.value || ''
  });
  if (error) { handleApiError(error, 'Could not save the vendor'); return false; }
  showToast('Vendor saved to master!', 'success');
  await loadPurchVendorsList(user.id);
  return true;
}

// ── Payment (to vendor) section — new-purchase only ────────────────
//
// One purchase, as many payment entries as it actually took: cash out of
// the drawer, a transfer from one account, the rest from a second. That is
// ONE act of paying, so the rows below are posted together through
// record-many and the server writes every one of them or none — see
// savePurchase() and server/src/routes/payments.js.
//
// There is deliberately no Payment Status dropdown any more. The status is
// DERIVED from the rows: nothing entered is Unpaid, part of the Grand Total
// is Partially Paid, the whole Grand Total is Paid in Full. A dropdown that
// can disagree with the payments beneath it is a second source of truth,
// and the one that disagrees is the one that gets filed.
//
// A new purchase still opens Paid in Full, which is how a supplier bill is
// usually settled — that is what the first row's amount following the
// Grand Total means (see syncPurchAutoPaymentRows()). It follows the total
// rather than storing a copy of it, so adding a product or editing a
// quantity, rate, GST % or transport charge moves the amount with it and
// the Remaining Balance stays 0.00. Typing in that box takes it over; from
// then on it is a figure the person entered and nothing rewrites it.
//
// This applies to a new purchase ONLY. An existing purchase hides these
// fields entirely and shows what it was saved with — see
// loadPurchaseForEdit() and setPurchPaymentSectionMode(false, ...).
// Further payments on a saved purchase are recorded from Purchase List,
// which has the real ledger behind it.

// Matches MAX_ENTRIES in server/src/routes/payments.js. The server refuses
// more; saying so here means the refusal is not a surprise at Save.
const PURCH_PAYMENT_MAX_ROWS = 50;

// The accounts the business pays FROM, read once per page. `null` means the
// read FAILED, which is not the same as "you have no accounts": an empty
// picker reads as "set one up" and invites someone to re-enter accounts
// they already have, so the pickers say "Accounts unavailable" instead.
let purchBankAccounts = null;
let purchBankAccountsFailed = false;
let purchPayRowSeq = 0;

// One token for one submission, kept until that purchase is filed. A retry
// after a timeout carries the SAME token, which is how the server knows it
// is the same payment and files nothing twice — see newPaymentToken() and
// resolveIdempotency() in server/src/routes/payments.js.
let purchPaymentSubmissionToken = null;
function purchPaymentToken() {
  if (!purchPaymentSubmissionToken) purchPaymentSubmissionToken = newPaymentToken();
  return purchPaymentSubmissionToken;
}

async function loadPurchBankAccounts() {
  const list = await loadActiveBankAccounts();
  purchBankAccountsFailed = (list === null);
  purchBankAccounts = list || [];
  // Rows already drawn get the accounts they were drawn without, keeping
  // whatever each one had selected.
  purchPaymentRows().forEach((tr) => {
    const sel = tr.querySelector('.purch-pay-bank');
    if (sel) fillPurchBankSelect(sel, sel.value);
  });
  renderPurchPaymentPreview();
}

function purchPaymentRows() {
  return Array.from(document.querySelectorAll('#purchPayBody tr.purch-pay-row'));
}

// Options are built as DOM nodes rather than markup: a nickname is free
// text, and a quote or a < in one would otherwise break the row it is in.
function fillPurchBankSelect(sel, selectedId) {
  sel.innerHTML = '';
  sel.appendChild(new Option(purchBankAccountsFailed ? 'Accounts unavailable' : '— None —', ''));
  (purchBankAccounts || []).forEach((a) => { sel.appendChild(new Option(bankAccountLabel(a), a.id)); });
  const keep = selectedId && Array.from(sel.options).some((o) => o.value === selectedId);
  sel.value = keep ? selectedId : '';
}

// The same six methods the server accepts (METHODS in routes/payments.js),
// named from the one place every list already names them.
function fillPurchMethodSelect(sel, selectedMethod) {
  sel.innerHTML = '';
  Object.keys(PAYMENT_METHOD_LABELS).forEach((key) => {
    sel.appendChild(new Option(PAYMENT_METHOD_LABELS[key], key));
  });
  sel.value = PAYMENT_METHOD_LABELS[selectedMethod] ? selectedMethod : 'cash';
}

// Cash is never paid from a bank account and the server refuses one on it.
// A bank transfer must name the account it left, and so must a cheque — a
// cheque is drawn ON an account, and one that cannot say which cannot be
// reconciled when it clears. UPI, card and other may name one or not.
//
// The cheque number and date cells follow the same rule: required for a
// cheque, disabled and cleared for everything else, so a method changed
// after typing cannot leave a stray cheque number on a cash row (which the
// server refuses, and the database refuses behind it).
function applyPurchPaymentRowMethod(tr) {
  const method = tr.querySelector('.purch-pay-method')?.value || 'cash';
  const bank = tr.querySelector('.purch-pay-bank');
  const isCheque = method === 'cheque';

  const chequeNo = tr.querySelector('.purch-pay-cheque-no');
  const chequeDate = tr.querySelector('.purch-pay-cheque-date');
  [chequeNo, chequeDate].forEach((el) => {
    if (!el) return;
    el.disabled = !isCheque;
    if (!isCheque) el.value = '';
    el.title = isCheque ? 'Required for a cheque.' : 'Only used for a cheque payment.';
  });

  if (!bank) return;
  const forbidden = method === 'cash';
  bank.disabled = forbidden;
  if (forbidden) bank.value = '';
  bank.title = forbidden
    ? 'Cash is not paid from a bank account.'
    : method === 'bank_transfer'
      ? 'A bank transfer must name the account it was paid from.'
      : isCheque
        ? 'A cheque must name the account it is drawn on.'
        : 'Optional for this method.';
}

// One cell, holding one control.
function purchPayCell(tr, child, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  if (child) td.appendChild(child);
  tr.appendChild(td);
  return td;
}

// Built as DOM nodes with their handlers assigned directly, rather than as
// a string of markup: nothing in a row is interpolated into HTML, so a
// nickname or a reference carrying a quote cannot break the row it is in.
function purchPayControl(tag, className, props) {
  const el = document.createElement(tag);
  el.className = className;
  Object.keys(props || {}).forEach((k) => {
    if (k === 'aria') el.setAttribute('aria-label', props[k]);
    else el[k] = props[k];
  });
  return el;
}

// `prefill` is { date, method, bankAccountId, reference, amount, auto }.
// `auto` marks the amount as following the Grand Total — only the opening
// row sets it, and typing in the box clears it.
function addPurchPaymentRow(prefill) {
  const body = document.getElementById('purchPayBody');
  if (!body) return null;
  if (purchPaymentRows().length >= PURCH_PAYMENT_MAX_ROWS) {
    showToast('One purchase can record up to ' + PURCH_PAYMENT_MAX_ROWS + ' payments.', 'warning');
    return null;
  }
  const p = prefill || {};
  document.getElementById('purchPayEmptyRow')?.remove();

  const tr = document.createElement('tr');
  tr.className = 'purch-pay-row';
  tr.dataset.payRow = String(++purchPayRowSeq);

  const dateEl = purchPayControl('input', 'form-control purch-pay-date',
    { type: 'date', aria: 'Payment date', onchange: () => renderPurchPaymentPreview() });
  const methodEl = purchPayControl('select', 'form-control purch-pay-method',
    { aria: 'Payment method', onchange: (e) => onPurchPaymentMethodChange(e?.target || methodEl) });
  const bankEl = purchPayControl('select', 'form-control purch-pay-bank',
    { aria: 'Bank account paid from', onchange: () => renderPurchPaymentPreview() });
  const chequeNoEl = purchPayControl('input', 'form-control purch-pay-cheque-no',
    { type: 'text', maxLength: 50, placeholder: 'Cheque no.', aria: 'Cheque number',
      onchange: () => renderPurchPaymentPreview() });
  const chequeDateEl = purchPayControl('input', 'form-control purch-pay-cheque-date',
    { type: 'date', aria: 'Cheque date', onchange: () => renderPurchPaymentPreview() });
  const refEl = purchPayControl('input', 'form-control purch-pay-reference',
    { type: 'text', maxLength: 60, placeholder: 'UTR / cheque no.', aria: 'Payment reference',
      onchange: () => renderPurchPaymentPreview() });
  const amtEl = purchPayControl('input', 'form-control text-right purch-pay-amount',
    { type: 'number', step: '0.01', min: '0', aria: 'Payment amount',
      oninput: (e) => onPurchPaymentAmountInput(e?.target || amtEl) });
  const delEl = purchPayControl('button', 'btn-icon',
    { type: 'button', title: 'Remove this payment', aria: 'Remove this payment',
      innerHTML: '<i class="fas fa-trash"></i>', onclick: (e) => removePurchPaymentRow(e?.target || delEl) });

  purchPayCell(tr, dateEl);
  purchPayCell(tr, methodEl);
  purchPayCell(tr, bankEl);
  // Two controls in one cell rather than two columns: they are one fact
  // about one cheque, and the grid is already wide.
  const chequeTd = purchPayCell(tr, chequeNoEl);
  chequeTd.appendChild(chequeDateEl);
  purchPayCell(tr, refEl);
  purchPayCell(tr, amtEl);
  purchPayCell(tr, delEl, 'text-right');
  body.appendChild(tr);

  fillPurchMethodSelect(methodEl, p.method || 'cash');
  fillPurchBankSelect(bankEl, p.bankAccountId || '');
  // Dated the purchase itself by default, not today: a bill entered a few
  // days late was paid on its own date, and the ledger should say so.
  dateEl.value = p.date || getPurchText('purchDate') || toISO(new Date());
  refEl.value = p.reference || '';
  chequeNoEl.value = p.chequeNumber || '';
  chequeDateEl.value = p.chequeDate || '';
  if (p.auto) amtEl.dataset.auto = '1';
  if (p.amount > 0) amtEl.value = round2(p.amount).toFixed(2);
  applyPurchPaymentRowMethod(tr);
  renderPurchPaymentPreview();
  return tr;
}

function removePurchPaymentRow(btn) {
  btn?.closest('tr.purch-pay-row')?.remove();
  renderPurchPaymentPlaceholder();
  renderPurchPaymentPreview();
}

function onPurchPaymentMethodChange(sel) {
  const tr = sel?.closest('tr.purch-pay-row');
  if (tr) applyPurchPaymentRowMethod(tr);
  renderPurchPaymentPreview();
}

// Typing takes the box over: it stops following the Grand Total from here
// on, so the figure stays exactly what was entered.
function onPurchPaymentAmountInput(el) {
  if (el?.dataset) delete el.dataset.auto;
  renderPurchPaymentPreview();
}

// Every row is removed, including the opening one. The table says what that
// means rather than sitting empty, because "no rows" and "I have not
// entered them yet" look identical otherwise.
function clearPurchPaymentRows() {
  const body = document.getElementById('purchPayBody');
  if (body) body.innerHTML = '';
  renderPurchPaymentPlaceholder();
  renderPurchPaymentPreview();
}

function renderPurchPaymentPlaceholder() {
  const body = document.getElementById('purchPayBody');
  if (!body || purchPaymentRows().length) return;
  document.getElementById('purchPayEmptyRow')?.remove();
  const tr = document.createElement('tr');
  tr.id = 'purchPayEmptyRow';
  const td = document.createElement('td');
  td.colSpan = 6;
  td.className = 'text-muted-sm fs-12';
  td.textContent = 'No payments entered — this purchase will be saved as Unpaid.';
  tr.appendChild(td);
  body.appendChild(tr);
}

// What a new purchase opens with: one row for the whole Grand Total, paid
// in cash, dated the purchase. A fresh submission token goes with it, so
// the payments filed for the last purchase can never be mistaken for a
// retry of this one.
function resetPurchPaymentRows() {
  purchPaymentSubmissionToken = null;
  const body = document.getElementById('purchPayBody');
  if (body) body.innerHTML = '';
  addPurchPaymentRow({ method: 'cash', auto: true });
  renderPurchPaymentPlaceholder();
  renderPurchPaymentPreview();
}

// Fills the remaining balance into a row, so settling a bill is one click
// rather than reading the balance off the box above and typing it back in.
// An empty last row is the one the person is standing on, so it is filled
// instead of being left blank above a new one.
function payPurchBalance() {
  const total = +computePurchRollups().total_amount || 0;
  if (!(total > 0)) { showToast('Add the products first — there is no balance to pay yet.', 'warning'); return; }
  const remaining = round2(total - purchPaymentsEntered());
  if (!(remaining > 0)) { showToast('The payments entered already cover the Grand Total.', 'warning'); return; }
  const rows = purchPaymentRows();
  const last = rows[rows.length - 1];
  const lastAmt = last?.querySelector('.purch-pay-amount');
  if (lastAmt && !(parseFloat(lastAmt.value) > 0)) {
    delete lastAmt.dataset.auto;
    lastAmt.value = remaining.toFixed(2);
    renderPurchPaymentPreview();
  } else {
    addPurchPaymentRow({ amount: remaining });
  }
}

// The sum of every row, in rupees. Rounded once at the end: adding paise
// figures and rounding each one first is how a 20,000.00 total becomes
// 19,999.99 and reads as Partially Paid.
function purchPaymentsEntered() {
  let sum = 0;
  purchPaymentRows().forEach((tr) => { sum += parseFloat(tr.querySelector('.purch-pay-amount')?.value) || 0; });
  return round2(sum);
}

// The opening row's amount follows the Grand Total: it holds what is left
// after the rows that carry a figure someone actually typed. This is the
// only place an amount box is written to on the page's behalf, and it stops
// the moment the box is typed in (see onPurchPaymentAmountInput()).
function syncPurchAutoPaymentRows(total) {
  const rows = purchPaymentRows();
  const autoInputs = [];
  let typed = 0;
  rows.forEach((tr) => {
    const inp = tr.querySelector('.purch-pay-amount');
    if (!inp) return;
    if (inp.dataset.auto === '1') autoInputs.push(inp);
    else typed += parseFloat(inp.value) || 0;
  });
  if (!autoInputs.length) return;
  let remaining = round2(Math.max(0, (+total || 0) - typed));
  autoInputs.forEach((inp) => {
    inp.value = remaining > 0 ? remaining.toFixed(2) : '';
    remaining = 0;     // one row carries the balance; any other reads empty
  });
}

// ── Live payment preview (display only) ─────────────
// Element map + thin wrappers over the shared helpers in js/payments.js —
// the same ones Invoice Entry uses, so both pages behave identically by
// construction rather than by two copies being kept in step by hand.
//
// getEntered() is what replaces Invoice Entry's status dropdown and single
// amount field: this page has neither, and hands the shared helper the sum
// of its rows instead. See paymentPreviewValues() in js/payments.js.
const PURCHASE_PAYMENT_PREVIEW = {
  box: 'purchPaymentPreview',
  total: 'purchPreviewTotal',
  received: 'purchPreviewReceived',
  balance: 'purchPreviewBalance',
  status: 'purchPreviewStatus',
  error: 'purchPaymentAmountError',
  amountLabel: 'Total payments',
  getTotal: () => +computePurchRollups().total_amount || 0,
  getEntered: () => purchPaymentsEntered()
};

function renderPurchPaymentPreview(grandTotal) {
  const total = typeof grandTotal === 'number' ? grandTotal : PURCHASE_PAYMENT_PREVIEW.getTotal();
  syncPurchAutoPaymentRows(total);
  renderPaymentPreview(PURCHASE_PAYMENT_PREVIEW, total);
}

// One message at a time, in the same place the live over-payment error
// appears, so a refused Save points at the row rather than only saying no.
function showPurchPaymentError(message) {
  const el = document.getElementById('purchPaymentAmountError');
  if (el) { el.textContent = message; el.classList.remove('d-none'); }
  showToast(message, 'error');
}

// A row with no amount and nothing else filled in is ignored — that is how
// "I do not want this row" is said without having to remove it. A row with
// a reference or an account but no amount was started and left, and is
// refused rather than silently dropped.
function purchPaymentRowIssue(tr, index) {
  const amountRaw = (tr.querySelector('.purch-pay-amount')?.value || '').trim();
  const amount = parseFloat(amountRaw);
  const method = tr.querySelector('.purch-pay-method')?.value || 'cash';
  const bank = tr.querySelector('.purch-pay-bank')?.value || '';
  const ref = (tr.querySelector('.purch-pay-reference')?.value || '').trim();
  const date = tr.querySelector('.purch-pay-date')?.value || '';
  const label = 'Payment ' + (index + 1);
  if (!(amount > 0)) {
    if (!amountRaw && !bank && !ref) return null;
    return label + ': enter an amount greater than ₹0.00, or remove the row.';
  }
  if (!date) return label + ': choose the date it was paid.';
  if (method === 'bank_transfer' && !bank) {
    return label + ': a bank transfer must name the bank account it was paid from.';
  }
  if (method === 'cash' && bank) return label + ': cash is not paid from a bank account.';
  if (method === 'cheque') {
    // All three are mandatory. Checked here so Save names the row, and
    // again by the server and by the database behind it.
    if (!bank) return label + ': a cheque must name the bank account it is drawn on.';
    if (!(tr.querySelector('.purch-pay-cheque-no')?.value || '').trim()) {
      return label + ': enter the cheque number.';
    }
    if (!(tr.querySelector('.purch-pay-cheque-date')?.value || '')) {
      return label + ': enter the date written on the cheque.';
    }
  }
  return null;
}

// Blocking check for Save, kept under the name savePurchase() already
// calls. Row-level problems first (they name the row), then the sum
// against the Grand Total through the same shared helper Invoice Entry
// uses. The server enforces both again — this only avoids saving the
// purchase and then failing its payments.
function validatePurchPaymentAmount() {
  const rows = purchPaymentRows();
  for (let i = 0; i < rows.length; i++) {
    const issue = purchPaymentRowIssue(rows[i], i);
    if (issue) {
      showPurchPaymentError(issue);
      rows[i].querySelector('.purch-pay-amount')?.focus();
      return false;
    }
  }
  return validatePaymentPreviewAmount(PURCHASE_PAYMENT_PREVIEW);
}

// Every row that carries an amount, in the shape recordManyPayments()
// posts. Rows left blank are not entries and are not sent.
function collectPurchPaymentEntries() {
  const fallbackDate = getPurchText('purchDate') || toISO(new Date());
  const entries = [];
  purchPaymentRows().forEach((tr) => {
    const amount = parseFloat(tr.querySelector('.purch-pay-amount')?.value);
    if (!(amount > 0)) return;
    const method = tr.querySelector('.purch-pay-method')?.value || 'cash';
    const bankAccountId = method === 'cash' ? '' : (tr.querySelector('.purch-pay-bank')?.value || '');
    // Only ever sent for a cheque. recordManyPayments() omits an empty one
    // entirely, and the server refuses cheque detail on any other method.
    const chequeNumber = method === 'cheque'
      ? (tr.querySelector('.purch-pay-cheque-no')?.value || '').trim() : '';
    const chequeDate = method === 'cheque'
      ? (tr.querySelector('.purch-pay-cheque-date')?.value || '') : '';
    entries.push({
      chequeNumber,
      chequeDate,
      amount: round2(amount),
      method,
      date: tr.querySelector('.purch-pay-date')?.value || fallbackDate,
      bankAccountId: bankAccountId || null,
      referenceNumber: (tr.querySelector('.purch-pay-reference')?.value || '').trim(),
      note: 'Recorded at purchase creation'
    });
  });
  return entries;
}

// `saved` is the purchase being edited, when there is one: its own payment
// figures, so the note states what this purchase actually recorded rather
// than only naming its status. Read from the record, never recomputed.
function setPurchPaymentSectionMode(editable, statusLabel, saved) {
  // One wrapper now — the entry table, its buttons and the bank hint all
  // live inside #purchPaymentEditableFields, so there is no second group
  // to hide alongside it.
  document.getElementById('purchPaymentEditableFields')?.classList.toggle('d-none', !editable);
  // Same reasoning as Invoice Entry's: the preview is a before-Save aid, and
  // editing an existing purchase manages payments from Purchase List (which
  // has the real ledger), so it hides alongside the editable fields.
  document.getElementById('purchPaymentPreview')?.classList.toggle('d-none', !editable);
  document.getElementById('purchPaymentEditNote')?.classList.toggle('d-none', editable);
  if (editable) renderPurchPaymentPreview();
  if (!editable) {
    const label = { unpaid: 'Unpaid', partial: 'Partially Paid', paid: 'Paid in Full' }[statusLabel] || 'Unpaid';
    const el = document.getElementById('purchPaymentEditStatusText');
    if (el) el.textContent = label;
    // What this purchase recorded: its stored amount_paid, and the balance
    // that follows from its stored total. The new-purchase default never
    // reaches an existing purchase - these fields are hidden here and
    // savePurchase() leaves payment_status/amount_paid out of the update
    // altogether, so editing one cannot rewrite its payment history.
    const amtEl = document.getElementById('purchPaymentEditAmounts');
    if (amtEl) {
      if (saved) {
        const paid = +saved.amount_paid || 0;
        const total = +saved.total_amount || 0;
        amtEl.textContent = ' Amount Paid \u20B9' + formatNum(paid)
          + ', Remaining Balance \u20B9' + formatNum(round2(Math.max(0, total - paid))) + '.';
      } else {
        amtEl.textContent = '';
      }
    }
  }
}

// ── Edit mode ────────────────────────────────────────
async function loadPurchaseForEdit(id) {
  // Header and line items are both read before the form is touched, and a
  // failed read stops the edit rather than opening a form that looks like
  // the record has fewer lines than it has — saving that back would
  // overwrite the real ones. Same reasoning as loadInvoiceForEdit() in
  // js/invoice-entry.js.
  const rec = await readMaybeOne(
    _supabase.from('purchases').select('*').eq('id', id).single(),
    'Could not open the purchase'
  );
  if (rec === undefined) return;
  if (!rec) { showToast('That purchase no longer exists.', 'warning'); return; }

  const itemRead = await readAll([
    _supabase.from('purchase_items').select('*').eq('purchase_id', id)
  ], 'Could not open the purchase');
  if (!itemRead) return;
  const items = itemRead[0];

  purchEditId = id;
  purchSelectedVendorId = rec.vendor_id || null;
  // What this purchase recorded, not what the vendor says today. A purchase
  // saved before this column existed has none and reads as Regular.
  populateGstCategorySelect('purchGstCategory', rec.gst_category);

  setPurchValue('purchVendorName', rec.vendor_name || '');
  setPurchValue('purchGstin', rec.vendor_gstin || '');
  setPurchValue('purchPhone', rec.phone || '');
  setPurchValue('purchAddress', rec.address || '');
  setPurchValue('purchState', rec.state || '');
  setPurchValue('purchNum', rec.purchase_number || '');
  setPurchValue('purchDate', rec.purchase_date || '');
  setPurchValue('purchSupply', rec.supply_type || 'intrastate');
  setPurchPaymentSectionMode(false, rec.payment_status, rec);
  // Freight as this purchase recorded it. A purchase saved before the
  // column existed has none: the box opens empty, the rate select opens on
  // "Select GST Rate" rather than inventing a slab the vendor never
  // charged, and every total stays exactly what was stored.
  restorePurchTransport(rec);

  // Read at the top of this function — see the note there.
  const activeItems = items.slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  if (activeItems.length) loadPurchItemsIntoTable(activeItems);

  document.getElementById('purchPageTitle').textContent = 'Edit Purchase';
  document.getElementById('purchSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Purchase';
  detectPurchSupplyType();
  updatePurchGstinValidationStatus();
}

// ── Save ─────────────────────────────────────────────
async function savePurchase() {
  const user = await getCurrentUser();
  if (!user) return;

  const vendorName = getPurchText('purchVendorName');
  const gstin      = getPurchText('purchGstin').toUpperCase();
  const phone      = getPurchText('purchPhone');
  const address    = getPurchText('purchAddress');
  const state      = document.getElementById('purchState')?.value || '';
  const purchNum   = getPurchText('purchNum');
  const purchDate  = getPurchText('purchDate');
  const supply     = document.getElementById('purchSupply')?.value || 'intrastate';
  const wasNew     = !purchEditId;

  if (!vendorName) { showToast('Please enter the vendor name.', 'error'); return; }
  if (!purchNum)   { showToast('Please enter a purchase number.', 'error'); return; }
  if (!purchDate)  { showToast('Please enter the purchase date.', 'error'); return; }
  if (gstin && !validateGstin(gstin).valid) {
    showToast('Vendor GSTIN is invalid — correct it (or clear it) before saving.', 'error');
    return;
  }
  // The payment rows: each one complete, and the total of them no more
  // than the Grand Total. The inline error under the table is the live
  // version of this same check. Only a brand-new purchase's form records
  // payments (see the wasNew block below), so that's the only case to
  // gate — same as Invoice Entry.
  if (wasNew && !validatePurchPaymentAmount()) return;

  if (!purchEditId) {
    // readMaybeOne(), not a bare destructure of `.data`. A `.single()`
    // that finds nothing and a `.single()` whose REQUEST failed both
    // arrive with no data, and reading them the same way meant a failed
    // duplicate check was taken as "no duplicate" and the save went
    // ahead — putting two documents on one number into a filing, which
    // the Portal rejects and which has to be unpicked by hand. undefined
    // means the check itself failed, so nothing is saved.
    const dup = await readMaybeOne(
      _supabase.from('purchases').select('id').eq('user_id', user.id).eq('purchase_number', purchNum).single(),
      'Could not check whether that purchase number is already used'
    );
    if (dup === undefined) return;
    if (dup?.id) { showToast('Purchase number already exists!', 'warning'); return; }
  }

  const headerBase = {
    user_id: user.id,
    vendor_id: purchSelectedVendorId,
    vendor_name: vendorName, vendor_gstin: gstin || null, phone, address, state,
    gst_category: document.getElementById('purchGstCategory')?.value || GST_CUSTOMER_CATEGORY_DEFAULT,
    purchase_number: purchNum, purchase_date: purchDate, supply_type: supply
  };
  // payment_status/amount_paid are ledger-derived (server/routes/payments.js
  // recomputes them from the `payments` table) — never written here directly.
  // On a brand-new purchase they start at unpaid/0; any initial payment goes
  // through recordPayment() below, same as Invoice Entry. On edit, they're
  // simply left out of headerBase so save-with-items doesn't touch them —
  // editing an existing purchase's payments happens on Purchase List instead.
  if (wasNew) { headerBase.payment_status = 'unpaid'; headerBase.amount_paid = 0; }

  const id = await savePurchaseWithItems('purchase', headerBase, purchEditId, user.id);
  if (!id) return;

  // The payments entered on the creation form — all of them, as ONE
  // submission through the real payments ledger (same as Invoice Entry) so
  // they show up in Payment History rather than being a number with no
  // record behind it. record-many writes every entry or none, so a split
  // across cash and two accounts cannot end up half filed; the token is
  // the one generated for this form, so a retry after a timeout is
  // recognised as the same payment and not filed twice.
  //
  // Only for a brand-new purchase; editing manages payments from Purchase
  // List instead (see loadPurchaseForEdit()).
  if (wasNew) {
    const entries = collectPurchPaymentEntries();
    if (entries.length) {
      const payResult = await recordManyPayments('purchase', id, entries, purchPaymentToken());
      if (!payResult.ok) {
        handleApiError(payResult.error, entries.length === 1
          ? 'Purchase saved, but the payment could not be recorded'
          : 'Purchase saved, but the payments could not be recorded');
      }
    }
  }

  showToast(wasNew ? 'Purchase saved successfully!' : 'Purchase updated successfully!');

  if (wasNew) {
    clearPurchaseFormFields();
    document.getElementById('purchVendorName')?.focus();
  } else {
    purchEditId = id;
    document.getElementById('purchSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Purchase';
    document.getElementById('purchPageTitle').textContent = 'Edit Purchase';
    returnToPurchaseListAfterUpdate();
  }
}

// An update is finished with, so go back to Purchase List - the page whose
// Edit link opened this one. Only reached after the save succeeded: every
// failure above returns first and leaves the person here with their edits.
// A moment first so the success toast is actually seen (it cannot survive
// the page change), with Save disabled so the same update cannot be sent
// twice meanwhile; replace() rather than a new history entry, so Back does
// not reopen an editor for a purchase that is already saved - the same way
// Invoice Entry returns to Invoice List after an update.
const PURCHASE_LIST_PAGE = 'purchase-list.html';
const PURCHASE_UPDATE_RETURN_DELAY_MS = 1000;
function returnToPurchaseListAfterUpdate() {
  const saveBtn = document.getElementById('purchSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  setTimeout(() => location.replace(PURCHASE_LIST_PAGE), PURCHASE_UPDATE_RETURN_DELAY_MS);
}

function clearPurchaseFormFields() {
  ['purchGstin','purchPhone','purchAddress','purchNum'].forEach(id => setPurchValue(id, ''));
  setPurchValue('purchVendorName', '');
  setPurchValue('purchState', '');
  populateGstCategorySelect('purchGstCategory');   // back to the default
  setPurchValue('purchDate', toISO(new Date()));
  setPurchValue('purchSupply', 'intrastate');
  // Back to one row for the whole Grand Total, with a NEW submission
  // token: the payments just filed must never be mistaken for a retry of
  // the next purchase's.
  resetPurchPaymentRows();
  setPurchPaymentSectionMode(true);
  purchSelectedVendorId = null;
  purchEditId = null;
  purchVendorPromptSkippedFor = null;   // a blank form should offer again
  purchAutoFilled = {};
  updatePurchVendorPrompt();
  updatePurchGstinValidationStatus();
  resetPurchaseItems();
  document.getElementById('purchPageTitle').textContent = 'New Purchase';
  document.getElementById('purchSaveBtn').innerHTML = '<i class="fas fa-save"></i> Save Purchase';
  detectPurchSupplyType();
}

function resetPurchaseForm() {
  clearPurchaseFormFields();
  document.getElementById('purchVendorName')?.focus();
}

// ── Address District ────────────────────────────────
// Changing the State refills the district list and drops a district that
// belonged to the previous state. The State handler these are chained
// after (supply-type detection) is untouched — District never feeds the
// GST place-of-supply decision.
function onPurchStateChange() {
  syncDistrictField('purchState', 'purchDistrict', 'purchDistrictList', 'purchDistrictError');
}
function onPurchDistrictChange() {
  syncDistrictField('purchState', 'purchDistrict', 'purchDistrictList', 'purchDistrictError');
}

// ── Keyboard entry of the item lines ────────────────
// A purchase bill is typed one line after another, so the grid has to be
// completable from the keyboard: a bill of three products should never
// need the mouse between them. Invoice Entry has had exactly this since
// it was written (js/invoice-entry.js's document keydown listener); the
// purchase grid was given the pieces — arrow-key highlighting and
// selectHighlightedPurchProductOption() in js/purchase-items.js — but
// nothing ever pressed them into service, so Enter did nothing at all and
// every keystroke after it went on piling into the Product box.
//
// Scope is deliberately the item grid alone: Enter in the Product field
// takes whatever the dropdown has highlighted, Enter in Quantity starts
// the next line. Every other field behaves exactly as before, including
// Enter, which has never done anything on this page and still doesn't.
function focusNewPurchRowProduct() {
  const rows = document.querySelectorAll('#purchItemsTableBody tr');
  rows[rows.length - 1]?.querySelector('.purch-product-input')?.focus();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const el = e.target;
  if (!el || el.tagName !== 'INPUT') return;

  // Product field: take the highlighted option (the top match unless the
  // arrow keys moved it). selectPurchProductFromDropdown() moves on to
  // Quantity by itself, so this only has to make the choice.
  if (el.matches('#purchItemsTableBody .purch-product-input')) {
    const tr = el.closest('tr[data-row]');
    if (!tr) return;
    e.preventDefault();
    selectHighlightedPurchProductOption(tr.getAttribute('data-row'));
    return;
  }

  // Quantity: the line is complete, so start the next one and put the
  // cursor where typing continues. Rate and the rest keep their own Enter
  // (nothing), because a bill is read product by product, not column by
  // column.
  if (el.matches('#purchItemsTableBody .purch-qty-input')) {
    e.preventDefault();
    addPurchItemRow();
    focusNewPurchRowProduct();
  }
});

// =============================================
// Quick Bank Account manager — the "Manage Bank Accounts" gear beside
// "Payment to Vendor", mirroring the "Manage Categories" gear on Expenses.
//
// Why it exists: the Bank Account picker is useless until an account is
// saved, and the only place to save one was bank-accounts.html. Sending
// someone there mid-entry throws away the purchase they were typing. So the
// add/edit form comes to them instead.
//
// Deliberately add/edit only. Deactivating and deleting stay on the full
// page: both change what payment history can name, and a modal opened to
// unblock one payment is the wrong place to invite that.
// =============================================
const PURCH_IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
let purchBankEditId = null;
let purchBankManagerRows = [];

// Creating or editing a bank account is adminOnly on the server (the
// settings module owns /bank_accounts; an employee with Payments is granted
// GET and nothing else). So the link is drawn only for an owner — offering
// it to an employee would promise a form whose Save can only 403.
function initPurchManageBankLink() {
  const link = document.getElementById('purchManageBankLink');
  if (!link) return;
  const isAdmin = typeof isAdminUser === 'function' ? isAdminUser() : true;
  link.classList.toggle('d-none', !isAdmin);
}

function openPurchBankManager() {
  const isAdmin = typeof isAdminUser === 'function' ? isAdminUser() : true;
  if (!isAdmin) {
    showToast('Only an account owner can add or edit bank accounts.', 'warning');
    return;
  }
  document.getElementById('purchBankModal')?.classList.add('open');
  resetPurchBankForm();
  renderPurchBankManagerList();
  document.getElementById('pbNickname')?.focus();
}

function closePurchBankManager() {
  document.getElementById('purchBankModal')?.classList.remove('open');
}

// Inactive accounts are listed too, greyed, so that an account someone
// deactivated is not re-added under a second nickname by mistake.
async function renderPurchBankManagerList() {
  const list = document.getElementById('pbList');
  if (!list) return;
  list.innerHTML = '<p class="text-muted-sm">Loading&hellip;</p>';
  const rows = await loadAllBankAccounts();
  if (rows === null) {
    list.innerHTML = '<p class="text-danger fs-12">Could not load your bank accounts. Check the connection and reopen this window.</p>';
    purchBankManagerRows = [];
    return;
  }
  purchBankManagerRows = rows;
  if (!rows.length) {
    list.innerHTML = '<p class="text-muted-sm">No bank accounts yet. Add the first one below — a bank transfer or cheque cannot be recorded without one.</p>';
    return;
  }
  list.innerHTML = rows.map((r) => `
      <div class="mini-list-row">
        <span${r.is_active === false ? ' class="text-muted-sm"' : ''}>
          <b>${escItemHtml(r.nickname)}</b>
          &middot; ${escItemHtml(r.bank_name)}
          &middot; ${escItemHtml(maskAccountNumber(r.account_number))}${r.is_active === false ? ' &middot; inactive' : ''}
        </span>
        <a href="javascript:void(0)" class="fs-11" onclick="editPurchBankAccount('${escItemHtml(r.id)}')">Edit</a>
      </div>`).join('');
}

function onPurchBankIfscInput(el) {
  el.value = el.value.toUpperCase();
  const note = document.getElementById('pbIfscNote');
  if (!note) return;
  const v = el.value.trim();
  if (!v) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; return; }
  const ok = PURCH_IFSC_RE.test(v);
  note.textContent = ok ? '✓ Format looks right' : 'Expected 4 letters, a 0, then 6 more (e.g. SBIN0001234)';
  note.className = ok ? 'fs-11 text-muted-sm' : 'fs-11 text-danger';
}

function editPurchBankAccount(id) {
  const row = purchBankManagerRows.find((r) => r.id === id);
  if (!row) return;
  purchBankEditId = id;
  const set = (elId, val) => { const el = document.getElementById(elId); if (el) el.value = val || ''; };
  set('pbNickname', row.nickname);
  set('pbBankName', row.bank_name);
  set('pbHolder', row.account_holder);
  set('pbNumber', row.account_number);
  set('pbIfsc', row.ifsc);
  set('pbBranch', row.branch);
  const title = document.getElementById('pbFormTitle');
  if (title) title.textContent = 'Edit Bank Account';
  const btn = document.getElementById('pbSaveBtn');
  if (btn) btn.innerHTML = '<i class="fas fa-save"></i> Update Account';
  document.getElementById('pbNickname')?.focus();
}

function resetPurchBankForm() {
  ['pbNickname', 'pbBankName', 'pbHolder', 'pbNumber', 'pbIfsc', 'pbBranch']
    .forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  const note = document.getElementById('pbIfscNote');
  if (note) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; }
  purchBankEditId = null;
  const title = document.getElementById('pbFormTitle');
  if (title) title.textContent = 'Add Bank Account';
  const btn = document.getElementById('pbSaveBtn');
  if (btn) btn.innerHTML = '<i class="fas fa-save"></i> Save Account';
}

// Spaces and dashes out, everything else as typed — the same rule
// bank-accounts.html uses, so the same account entered on either screen
// reads as one account and the duplicate checks below actually bite.
function normalisePurchAccountNumber(v) { return String(v || '').replace(/[\s-]+/g, ''); }

function purchBankField(id) { return document.getElementById(id)?.value?.trim() || ''; }

async function savePurchBankAccount() {
  const user = await getCurrentUser();
  if (!user) return;

  const nickname = purchBankField('pbNickname');
  const bankName = purchBankField('pbBankName');
  const holder = purchBankField('pbHolder');
  const number = normalisePurchAccountNumber(purchBankField('pbNumber'));
  const ifsc = purchBankField('pbIfsc').toUpperCase();
  const branch = purchBankField('pbBranch');

  if (!nickname) { showToast('Give the account a nickname — it is what the payment pickers show.', 'error'); document.getElementById('pbNickname')?.focus(); return; }
  if (!bankName) { showToast('Bank name is required.', 'error'); document.getElementById('pbBankName')?.focus(); return; }
  if (!holder) { showToast('Account holder is required.', 'error'); document.getElementById('pbHolder')?.focus(); return; }
  if (!number) { showToast('Account number is required.', 'error'); document.getElementById('pbNumber')?.focus(); return; }
  if (ifsc && !PURCH_IFSC_RE.test(ifsc)) {
    showToast('That IFSC is not in the expected format — correct it (or clear it) before saving.', 'error');
    document.getElementById('pbIfsc')?.focus();
    return;
  }

  // The database refuses a duplicate nickname outright
  // (idx_bank_accounts_user_nickname). Checking here names the account it
  // clashes with, which the constraint error cannot.
  const key = nickname.toLowerCase();
  const clash = purchBankManagerRows.find((r) => r.id !== purchBankEditId && (r.nickname || '').trim().toLowerCase() === key);
  if (clash) { showToast('You already have an account nicknamed "' + clash.nickname + '". Pick another nickname.', 'warning'); return; }
  const sameNumber = purchBankManagerRows.find((r) => r.id !== purchBankEditId && normalisePurchAccountNumber(r.account_number) === number);
  if (sameNumber) {
    showToast('Account number already saved as "' + sameNumber.nickname + '". Edit that one instead of adding it twice.', 'warning');
    return;
  }

  const payload = {
    user_id: user.id,
    nickname, bank_name: bankName, account_holder: holder,
    account_number: number, ifsc, branch
  };

  const wasEdit = !!purchBankEditId;
  const knownIds = purchBankManagerRows.map((r) => r.id);
  let error;
  if (wasEdit) {
    ({ error } = await _supabase.from('bank_accounts').update(payload).eq('id', purchBankEditId));
  } else {
    ({ error } = await _supabase.from('bank_accounts').insert({ ...payload, is_active: true }));
  }
  if (error) { handleApiError(error, 'Could not save the bank account'); return; }

  showToast(wasEdit ? 'Bank account updated!' : 'Bank account saved!');
  resetPurchBankForm();
  await renderPurchBankManagerList();
  // Refill every picker on the page so the new account is selectable
  // without a reload. Each row keeps whatever it already had.
  await loadPurchBankAccounts();
  if (!wasEdit) {
    const added = purchBankManagerRows.find((r) => !knownIds.includes(r.id));
    if (added) selectPurchBankWhereEmpty(added.id);
  }
}

// Fill the new account into rows that need one and have none. Rows that
// already name an account are left alone: this is a convenience, not a
// correction, and silently repointing somebody's chosen account would be a
// bookkeeping error, not a help.
function selectPurchBankWhereEmpty(accountId) {
  let filled = 0;
  purchPaymentRows().forEach((tr) => {
    const method = tr.querySelector('.purch-pay-method')?.value;
    const sel = tr.querySelector('.purch-pay-bank');
    if (!sel || sel.value || method === 'cash') return;
    if (Array.from(sel.options).some((o) => o.value === accountId)) { sel.value = accountId; filled += 1; }
  });
  if (filled) renderPurchPaymentPreview();
}
