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
    // The opening Payment Status. The markup selects it too; doing it here
    // as well means the page cannot open on one thing and Reset return to
    // another, and it draws the preview (Amount Paid, Remaining Balance,
    // status badge) straight away instead of leaving it blank until the
    // first item is added.
    setPurchValue('purchPaymentStatus', PURCHASE_NEW_PAYMENT_STATUS);
    onPurchPaymentStatusChange();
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

// What Payment Status a NEW purchase opens on.
//
// Paid in Full, because a purchase from a supplier is usually settled when
// it is entered - Unpaid meant changing this field on nearly every entry.
//
// Nothing downstream needed teaching: 'paid' already MEANS the whole Grand
// Total, both in the preview (computePaymentPreview() in payments.js) and in
// what Save records (savePurchase() below). The amount is derived from the
// total every time it is read, never stored, so adding a product or editing
// a quantity, rate, GST % or transport charge moves the Amount Paid with it
// and the Remaining Balance stays 0.00 - there is no copy of the figure to
// fall out of step. Typing a figure by hand only has meaning under
// 'partial', which is the one status that reads the input.
//
// This applies to a new purchase ONLY. An existing purchase hides these
// fields entirely and shows what it was saved with - see
// loadPurchaseForEdit() and setPurchPaymentSectionMode(false, ...).
const PURCHASE_NEW_PAYMENT_STATUS = 'paid';

// ── Payment (to vendor) section — new-purchase only, mirrors Invoice
// Entry's Payment section exactly; editing an existing purchase's
// payments happens on Purchase List (see loadPurchaseForEdit() below) ──
function onPurchPaymentStatusChange() {
  const status = document.getElementById('purchPaymentStatus')?.value;
  const show = status === 'partial';
  document.getElementById('purchPaymentAmountGroup')?.classList.toggle('collapsed', !show);
  document.getElementById('purchPaymentDetailGroup')?.classList.toggle('collapsed', !show);
  ['purchPaymentAmount','purchPaymentDate','purchPaymentMode','purchPaymentReference','purchPaymentNote'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = !show;
  });
  if (!show) {
    ['purchPaymentAmount','purchPaymentReference','purchPaymentNote'].forEach(id => setPurchValue(id, ''));
    setPurchValue('purchPaymentDate', '');
    setPurchValue('purchPaymentMode', 'cash');
  } else {
    if (!getPurchText('purchPaymentDate')) setPurchValue('purchPaymentDate', toISO(new Date()));
  }
  renderPurchPaymentPreview();
}

// ── Live payment preview (display only) ─────────────
// Element map + thin wrappers over the shared helpers in js/payments.js —
// the same ones Invoice Entry uses, so both pages behave identically by
// construction rather than by two copies being kept in step by hand.
const PURCHASE_PAYMENT_PREVIEW = {
  box: 'purchPaymentPreview',
  total: 'purchPreviewTotal',
  received: 'purchPreviewReceived',
  balance: 'purchPreviewBalance',
  status: 'purchPreviewStatus',
  error: 'purchPaymentAmountError',
  statusField: 'purchPaymentStatus',
  amountField: 'purchPaymentAmount',
  amountLabel: 'Amount Paid',
  getTotal: () => +computePurchRollups().total_amount || 0
};

function renderPurchPaymentPreview(grandTotal) {
  renderPaymentPreview(PURCHASE_PAYMENT_PREVIEW, grandTotal);
}

function validatePurchPaymentAmount() {
  return validatePaymentPreviewAmount(PURCHASE_PAYMENT_PREVIEW);
}

// `saved` is the purchase being edited, when there is one: its own payment
// figures, so the note states what this purchase actually recorded rather
// than only naming its status. Read from the record, never recomputed.
function setPurchPaymentSectionMode(editable, statusLabel, saved) {
  document.getElementById('purchPaymentEditableFields')?.classList.toggle('d-none', !editable);
  document.getElementById('purchPaymentDetailGroup')?.classList.toggle('d-none', !editable);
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
  // Amount Paid can't exceed the Grand Total. The inline error under the
  // field is the live version of this same check. Only a brand-new
  // purchase's form records a payment (see the wasNew block below), so
  // that's the only case to gate — same as Invoice Entry.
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

  // Initial payment, if the user marked one on the creation form — goes
  // through the real payments ledger (same as Invoice Entry) so it shows
  // up in Payment History rather than being a number with no record
  // behind it. Only for a brand-new purchase; editing manages payments
  // from Purchase List instead (see loadPurchaseForEdit()).
  if (wasNew) {
    const payStatus = document.getElementById('purchPaymentStatus')?.value || 'unpaid';
    if (payStatus !== 'unpaid') {
      const rollups = computePurchRollups();
      const amount = payStatus === 'paid' ? rollups.total_amount : (parseFloat(getPurchText('purchPaymentAmount')) || 0);
      if (amount > 0) {
        const method = payStatus === 'paid' ? 'cash' : (document.getElementById('purchPaymentMode')?.value || 'cash');
        const payDate = payStatus === 'paid' ? purchDate : (getPurchText('purchPaymentDate') || purchDate);
        const referenceNumber = payStatus === 'paid' ? '' : getPurchText('purchPaymentReference');
        const note = payStatus === 'paid' ? 'Recorded at purchase creation' : (getPurchText('purchPaymentNote') || 'Recorded at purchase creation');
        const payResult = await recordPayment('purchase', id, user.id, { amount, method, date: payDate, referenceNumber, note });
        if (!payResult.ok) handleApiError(payResult.error, 'Purchase saved, but the payment could not be recorded');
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
  setPurchValue('purchPaymentStatus', PURCHASE_NEW_PAYMENT_STATUS);
  ['purchPaymentAmount','purchPaymentDate','purchPaymentReference','purchPaymentNote'].forEach(id => setPurchValue(id, ''));
  setPurchValue('purchPaymentMode', 'cash');
  onPurchPaymentStatusChange();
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
