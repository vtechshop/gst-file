// =============================================
// One-Page Invoice Entry (invoice.html)
// Replaces separate B2B (gstr1.html) / B2C (b2c.html) entry forms.
// Classification is purely manual — the B2B/B2C segmented toggle — and
// is independent of whether GST Number/State are filled in: both fields
// are always visible in either mode, just optional in B2C and required
// in B2B. b2b_invoices/b2c_invoices remain two separate tables under the
// hood (every downstream consumer — Reports, Dashboard, HSN, GSTR-3B,
// PDF/WhatsApp/Email — already keys off that 'b2b'/'b2c' type
// discriminator); this form just decides which one to write to instead
// of the user picking a page.
// =============================================

// Set only by an Import from the Proforma list; cleared as soon as it is
// used. Never persisted - the link is written on the proforma's own row.
let pendingProformaSourceId = null;
let invoiceEditId = null;
let invoiceEditType = null;
let invoiceCustomersList = [];
// True when B2B was picked deliberately - a click on the toggle, or an
// invoice opened for editing that was saved as B2B - rather than by a GST
// Number being entered, so clearing the number does not undo that choice.
let invTypeChosenByUser = false;
const INVOICE_FORM_KEY = 'invoice_invoice';
const INVOICE_DRAFT_FIELDS = ['invGstin','invCustName','invPhone','invAddress','invState','invNum','invDate','invSupply','invSource','invGstCategory'];

async function initInvoiceEntry() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);
  populateInvoiceStateOptions();
  onInvShipSameChange();   // start disabled + mirroring, the default
  populateInvoiceSourceOptions();
  populateInvGstCategoryOptions();
  // The business-wide default recorded in Business Profile.
  const rcInit = document.getElementById('invReverseCharge');
  if (rcInit) rcInit.checked = !!getCachedProfile()?.reverse_charge_default;
  await loadInvoiceCustomersList(user.id);
  await loadInvBankAccounts();
  await initInvoiceItems(user.id, 'invoice');
  setInvValue('invDate', toISO(new Date()));
  resetWarrantyFields();
  // The status select opens on "Paid in Full", so the fields that belong
  // to it have to open with it. Without this the page loaded showing a
  // status whose Payment Mode, account and cheque fields were collapsed
  // and disabled, and the only way to reach them was to change the status
  // to something else and back. An invoice opened for editing hides the
  // whole block a few lines below, so running it here costs nothing there.
  onInvPaymentStatusChange();

  const params = new URLSearchParams(window.location.search);
  const editType = params.get('type');
  const editId = params.get('id');

  if (editType && editId) {
    await loadInvoiceForEdit(editType, editId);
  } else if (params.get('duplicate') === '1') {
    await loadInvoiceDuplicateDraft();
  } else {
    // A genuinely fresh invoice, not a duplicate: if the user reached
    // Duplicate and then came here instead of saving the copy, that
    // pending "go back to the list afterwards" no longer applies. Where
    // they were in the list is still remembered, so returning to it still
    // lands in the right place.
    if (peekListReturnState(INVOICE_LIST_RETURN_KEY)?.returnAfterCreate) {
      setListReturnState(INVOICE_LIST_RETURN_KEY, { returnAfterCreate: false });
    }
    setInvValue('invCustName', 'Walk-in Customer');
    generateInvoiceNo();
    setupDraftAutosave(INVOICE_FORM_KEY, INVOICE_DRAFT_FIELDS);
    checkForDraft(INVOICE_FORM_KEY, INVOICE_DRAFT_FIELDS, 'invDraftBanner', 'restoreInvoiceDraftFull', 'discardInvoiceDraftFull');

    // Prefill from Customer Master's "Create Invoice" redirect
    const pf = sessionStorage.getItem('prefill_customer');
    if (pf) {
      try {
        const c = JSON.parse(pf);
        if (c.name) setInvValue('invCustName', c.name);
        if (c.gstin) setInvValue('invGstin', c.gstin);
        if (c.phone) setInvValue('invPhone', c.phone);
        if (c.address) setInvValue('invAddress', c.address);
        if (c.state) setInvValue('invState', c.state);
        setInvoiceTypeToggle(c.gstin ? 'b2b' : 'b2c');
      } catch {}
      sessionStorage.removeItem('prefill_customer');
    }

    // Keyboard-only billing starts here: land ready to type immediately,
    // default name pre-selected so the very first keystroke replaces it.
    document.getElementById('invCustName')?.focus();
  }

  updateClassifyBadge();
  detectSupplyType();
  // Covers every load path in one place — fresh invoice (with or
  // without a Customer Master prefill), Edit load, and Duplicate load
  // all funnel through here regardless of which branch above ran.
  updateGstinValidationStatus();
}

function getInvText(id) { return document.getElementById(id)?.value?.trim() || ''; }
function setInvValue(id, v) { const el = document.getElementById(id); if (el) el.value = v ?? ''; }

// Re-selects the default "Walk-in Customer" text on every (re)focus —
// covers Tab/programmatic focus, where there's no click to fight with.
// Never re-selects once the user has typed a real name of their own.
function onInvCustNameFocus(el) {
  if (el.value === 'Walk-in Customer') el.select();
}

// A plain onfocus select() isn't enough for a mouse click specifically:
// the browser's own native "position the cursor at the click point"
// behavior for that same click runs AFTER the focus event, silently
// collapsing whatever selection was just made — so a click-then-type
// was inserting into "Walk-in Customer" instead of replacing it.
// Pre-empting it on mousedown (before the browser's default action
// fires) and taking over focus+select ourselves fixes this at the root,
// rather than racing it with a delayed re-select.
function onInvCustNameMouseDown(event, el) {
  if (el.value === 'Walk-in Customer') {
    event.preventDefault();
    el.focus();
    el.select();
  }
}

// ── B2B / B2C ──────────────────────────────────────────
// A new invoice starts as B2C. A GST Number makes it B2B, and taking the
// GST Number away makes it B2C again - unless B2B was the user's own choice
// (see invTypeChosenByUser), which clearing the number never overrides. A
// B2C invoice cannot carry a GST Number: choosing B2C clears it. The toggle
// stays visible and is what Save sends; saveInvoice() and the server both
// refuse a B2C with a GST Number and a B2B without one.
function getSelectedInvoiceType() {
  return document.querySelector('input[name="invType"]:checked')?.value || 'b2c';
}

function setInvoiceTypeToggle(type) {
  const b2b = document.getElementById('invTypeB2B');
  const b2c = document.getElementById('invTypeB2C');
  if (b2b) b2b.checked = type === 'b2b';
  if (b2c) b2c.checked = type === 'b2c';
  syncInvoiceTypeUI();
}

// The one place the GST Number decides the type. Called whenever the field
// changes by the user's hand or on their behalf - typing, a Customer Master
// match, a GST register fetch, a restored draft - and never from a load
// path, which sets the type the invoice was saved with.
function applyGstinInvoiceType() {
  const hasGstin = !!getInvText('invGstin');
  const type = getSelectedInvoiceType();
  if (hasGstin && type !== 'b2b') {
    setInvoiceTypeToggle('b2b');
    invTypeChosenByUser = false;
  } else if (!hasGstin && type === 'b2b' && !invTypeChosenByUser) {
    setInvoiceTypeToggle('b2c');
  }
}

// Keeps the segmented toggle's active styling, the top-bar badge, the
// mode banner, and the GST Number/State required-vs-optional markers all
// in sync with whichever radio is actually checked — called after every
// manual toggle click and on every load path (init/edit/duplicate/reset).
// B2B = green throughout, B2C = blue — one color language, everywhere.
function syncInvoiceTypeUI() {
  const isB2B = getSelectedInvoiceType() === 'b2b';

  document.getElementById('invTypeB2BOption')?.classList.toggle('active', isB2B);
  document.getElementById('invTypeB2COption')?.classList.toggle('active', !isB2B);

  const badge = document.getElementById('invClassifyBadge');
  if (badge) {
    badge.textContent = isB2B ? 'B2B' : 'B2C';
    badge.className = 'badge ' + (isB2B ? 'badge-green' : 'badge-blue');
  }

  const header = document.getElementById('invModeHeader');
  if (header) {
    header.classList.toggle('inv-mode-b2b', isB2B);
    header.classList.toggle('inv-mode-b2c', !isB2B);
  }
  const headerText = document.getElementById('invModeHeaderText');
  if (headerText) headerText.textContent = isB2B ? 'B2B — Business Invoice (GST Number Required)' : 'B2C — Walk-in / Retail Sale';
  const headerIcon = document.getElementById('invModeHeaderIcon');
  if (headerIcon) headerIcon.className = isB2B ? 'fas fa-building' : 'fas fa-users';

  // GST Number + State are always visible in both modes — only whether
  // they're required changes. Swap the "*" / "(Optional)" marker next to
  // each label rather than showing/hiding the fields themselves.
  const gstReqMark = document.getElementById('invGstinReqMark');
  if (gstReqMark) {
    gstReqMark.textContent = isB2B ? '*' : '(Optional)';
    gstReqMark.className = isB2B ? 'text-required' : 'fs-11 text-muted-sm';
  }
  const stateReqMark = document.getElementById('invStateReqMark');
  if (stateReqMark) {
    stateReqMark.textContent = isB2B ? '*' : '(Optional)';
    stateReqMark.className = isB2B ? 'text-required' : 'fs-11 text-muted-sm';
  }
}

// Kept as an alias — several call sites already say "update the badge"
// after changing GSTIN/state/etc.; it now just means "resync the toggle."
function updateClassifyBadge() { syncInvoiceTypeUI(); }

// A click on the toggle - the user's own choice. Choosing B2C takes the GST
// Number off the invoice rather than leaving one on a B2C sale, and says so.
// Choosing B2B is remembered, so emptying the GST Number later does not
// flip it back.
function onInvoiceTypeToggle() {
  const type = getSelectedInvoiceType();
  if (type === 'b2c' && getInvText('invGstin')) {
    setInvValue('invGstin', '');
    setInvGstVerifyMsg('', 'info');
    updateGstinValidationStatus();
    showToast('GST Number cleared — a B2C invoice cannot carry one.', 'warning');
  }
  invTypeChosenByUser = type === 'b2b';
  syncInvoiceTypeUI();
  detectSupplyType();
}

function onInvoiceGstinInput(el) {
  el.value = el.value.toUpperCase();
  // Entering a GST Number makes the invoice B2B; emptying it makes it B2C
  // again unless B2B was chosen deliberately - see applyGstinInvoiceType().
  applyGstinInvoiceType();
  detectSupplyType();
  updateGstinValidationStatus();
}

// isValidGstinFormat() lives in js/utils.js now (loaded before this file
// on every page that needs it) — see the comment there.
// GST Verification (validateGstin, openGstPortalVerify, renderGstinStatusInto)
// lives in js/utils.js now, shared with Vendor Master. Thin page-specific
// wrapper only — knows which element/field belongs to Invoice Entry.
function updateGstinValidationStatus() {
  renderGstinStatusInto('invGstinStatus', getInvText('invGstin'));
}

// "Untouched" covers both a genuinely empty field and the default
// "Walk-in Customer" placeholder value — either way, auto-fill is safe
// to overwrite because the user hasn't typed a real name of their own.
function isCustNameUntouched() {
  const v = getInvText('invCustName');
  return !v || v === 'Walk-in Customer';
}

// The type already follows the GST Number as it is typed (see
// onInvoiceGstinInput()). What blur adds is recognising a GSTIN that
// matches an existing customer and pulling in their details.
function onInvoiceGstinBlur(el) {
  const value = el.value.trim();
  if (!value) return;

  // A half-typed or malformed GSTIN shouldn't silently pull in the
  // wrong customer — only act once it's a complete, correctly-formatted
  // 15-character GSTIN.
  if (!isValidGstinFormat(value)) return;

  const match = invoiceCustomersList.find(c => (c.gstin || '').toUpperCase() === value);
  if (!match) return;
  if (isCustNameUntouched()) setInvValue('invCustName', match.name);
  const phEl = document.getElementById('invPhone');   if (phEl && !phEl.value && match.phone)   phEl.value = match.phone;
  const adEl = document.getElementById('invAddress'); if (adEl && !adEl.value && match.address) adEl.value = match.address;
  const stEl = document.getElementById('invState');   if (stEl && !stEl.value && match.state)   stEl.value = match.state;
  applyCustomerGstCategory(match);
  detectSupplyType();
}

// ── Auto Supply Type detection (replaces the old manual dropdown) ──
// GST law determines Intrastate/Interstate by comparing the place of
// supply's state code to the seller's — the first two digits of a
// GSTIN are exactly that state code, so a B2B invoice (both GSTINs
// known) is decided purely by string-comparing those two digits. A B2C
// invoice has no customer GSTIN to compare, so it falls back to the
// state names already collected (Business Profile's state vs. the
// customer State field on this form).
function detectSupplyType() {
  const profile = (typeof getCachedProfile === 'function') ? getCachedProfile() : null;
  const businessGstin = (profile?.gstin || '').toUpperCase();
  const businessState = profile?.state || '';
  const customerGstin = getInvText('invGstin').toUpperCase();
  const customerState = document.getElementById('invState')?.value || '';

  // State (the actual "place of supply" field) takes priority whenever
  // it's filled in — GSTIN comparison is only a fallback for when no
  // State has been chosen yet. State must win when both are present:
  // GST Number is auto-filled from a selected customer only if it was
  // empty (see onInvoiceCustomerInput/onInvoiceGstinBlur) and is never
  // cleared on customer switch, so it can carry a stale value from a
  // previously-selected customer after the user manually changes the
  // State dropdown — checking GSTIN first was silently trusting that
  // stale value over the state the user just explicitly picked.
  let supply = 'intrastate';
  if (businessState && customerState) {
    supply = businessState === customerState ? 'intrastate' : 'interstate';
  } else if (businessGstin.length >= 2 && customerGstin.length >= 2) {
    supply = businessGstin.slice(0, 2) === customerGstin.slice(0, 2) ? 'intrastate' : 'interstate';
  }

  const hidden = document.getElementById('invSupply');
  if (hidden) {
    const changed = hidden.value !== supply;
    hidden.value = supply;
    if (changed) hidden.dispatchEvent(new Event('change'));
  }
  const badge = document.getElementById('invSupplyBadge');
  if (badge) {
    badge.textContent = supply === 'interstate' ? 'Interstate' : 'Intrastate';
    badge.className = 'badge ' + (supply === 'interstate' ? 'badge-blue' : 'badge-green');
  }
}

// ── State options ──────────────────────────────────
function populateInvoiceStateOptions() {
  const options = '<option value="">Select State</option>' + INDIAN_STATES.map(s => `<option value="${s}">${s}</option>`).join('');
  // Ship To reads from the same list as Billing - one source for the 36
  // State/UT names, exactly as every other state dropdown in the app.
  ['invState', 'invShipState'].forEach((id) => {
    const sel = document.getElementById(id);
    if (sel) sel.innerHTML = options;
  });
}

// ── Invoice Number (shared sequence across B2B + B2C — the one-page
// form has a single Invoice Number field regardless of classification) ──
//
// Numbering is automatic, always. There is no mode: no ON/OFF flag is
// read, the field is read-only, and nothing on this page can put a
// number of its own on an invoice. The format and the per-series counter
// still live on the business's own profile row (invoice_number_format /
// invoice_current_sequence / invoice_series_* — Settings' Invoice
// Numbering section, js/profile.js), and the server reads them when it
// issues the number.

// ── Customer GST category ───────────────────────────
// Which GSTR-1 table this supply belongs in. Stored on the invoice, not
// looked up from the customer master at export time: a return that has
// been filed must not change because a master record was edited
// afterwards. An invoice raised in July to a customer who becomes an SEZ
// unit in September was not an SEZ supply.
function populateInvGstCategoryOptions() {
  const el = document.getElementById('invGstCategory');
  if (!el) return;
  const current = el.value;
  el.innerHTML = GST_CUSTOMER_CATEGORIES.map(c =>
    `<option value="${escHtmlAttr(c.value)}">${escItemHtml(c.label)}</option>`).join('');
  el.value = GST_CUSTOMER_CATEGORIES.some(c => c.value === current) ? current : GST_CUSTOMER_CATEGORY_DEFAULT;
  onInvGstCategoryChange();
}

function getInvGstCategory() {
  return gstCustomerCategory({ gst_category: document.getElementById('invGstCategory')?.value });
}

function setInvGstCategory(value) {
  const el = document.getElementById('invGstCategory');
  if (!el) return;
  el.value = gstCustomerCategory({ gst_category: value });
  onInvGstCategoryChange();
}

// Says which table the invoice will be filed in, and — for SEZ — that
// the supply is inter-state whatever the two states are, because that
// is the part people get wrong.
function onInvGstCategoryChange() {
  const note = document.getElementById('invGstCategoryNote');
  if (!note) return;
  const value = getInvGstCategory();
  const spec = gstCustomerCategorySpec(value);
  let text = `GSTR-1 table ${spec.table}`;
  if (gstIsSezCategory(value)) {
    text += ' — an SEZ supply is inter-state and carries IGST, whatever state the SEZ is in';
  }
  note.textContent = text;
  note.style.color = gstIsSezCategory(value) ? 'var(--primary)' : '';
  // State here is optional, so an Indian state left over from a domestic
  // category is cleared outright when the category becomes an export.
  syncExportStateDistrict(gstIsExportCategory(value),
    'invState', 'invDistrict', 'invDistrictList', 'invDistrictError', true);
}

// Carries the category across from a customer the user picked. Never
// overwrites a category already chosen on this invoice — the same
// only-fill-what-is-empty rule the other customer fields follow.
function applyCustomerGstCategory(customer) {
  if (!customer) return;
  const el = document.getElementById('invGstCategory');
  if (!el || el.value !== GST_CUSTOMER_CATEGORY_DEFAULT) return;
  setInvGstCategory(customer.gst_category);
}

// ── Invoice series ──────────────────────────────────
// Which numbering book this invoice comes out of. The series names and
// their labels live in js/utils.js, shared with the Invoice List's
// Source column and the Series Migration tool, so all three name the
// same series the same way.
function getInvoiceSource() {
  const v = (document.getElementById('invSource')?.value || '').trim().toLowerCase();
  return v || INVOICE_SOURCE_DEFAULT;
}

// The two series this app ships with, plus every other one the business
// already numbers invoices in. Without this a shop running an "amazon"
// book could see that series on its existing invoices but never pick it
// for a new one. The extra names come from the per-series formats and
// counters on the profile, which is already loaded — no extra request.
function populateInvoiceSourceOptions() {
  const el = document.getElementById('invSource');
  if (!el) return;
  const known = knownInvoiceSeries(getCachedProfile());
  const current = el.value;
  el.innerHTML = known.map(s =>
    `<option value="${escHtmlAttr(s)}">${escItemHtml(invoiceSourceLabel(s))}</option>`).join('');
  el.value = known.includes(current) ? current : INVOICE_SOURCE_DEFAULT;
}

// Selecting a value the dropdown does not list would silently blank the
// select, and the invoice would be saved back into a series it never
// belonged to. So an unlisted series is added rather than dropped — the
// stored value wins over the fixed list of options.
function setInvoiceSourceValue(series) {
  const el = document.getElementById('invSource');
  if (!el) return;
  const want = String(series || '').trim().toLowerCase() || INVOICE_SOURCE_DEFAULT;
  if (![...el.options].some(o => o.value === want)) {
    el.add(new Option(want, want));
  }
  el.value = want;
}

// Changing the series changes which counter the next number comes from,
// so the preview is redrawn. Editing an existing invoice keeps its
// number — generateInvoiceNo() returns early there.
function onInvoiceSourceChange() {
  generateInvoiceNo();
}

// ── Automatic or manual numbering, for this invoice only ────────────
//
// Automatic is the default and is what nearly every invoice uses: the server
// issues the number inside the transaction that writes the invoice. Manual
// exists for the case automatic cannot serve - taking over a book that
// started elsewhere, or correcting where the sequence sits - and it is a
// decision about THIS invoice. It is deliberately not stored on the profile:
// the next new invoice opens on Automatic again, so nobody is left in a mode
// they chose once.
//
// What a typed number still does is move the book: save 1 by hand and the
// next automatic number is 2. That happens on the server, in the same
// transaction (applyManualInvoiceNumberOn), not here.
let invoiceNumberMode = 'auto';
// The number an invoice being edited arrived with. Automatic means "keep
// this" on an existing invoice - it must never fetch a fresh number and
// quietly renumber a document that has already been issued.
let invoiceEditNumber = null;
const INV_NUMBER_MODE_DEFAULT = 'auto';

function invoiceNumberingIsManual() { return invoiceNumberMode === 'manual'; }

function setInvoiceNumberMode(mode) {
  // Both modes are offered on an existing invoice too. What changes is what
  // Automatic MEANS: on a new invoice it is the next number from the server,
  // and on one that already exists it is "keep the number it has" - never a
  // fresh one, which would renumber an issued document behind the user's back.
  const editing = !!invoiceEditId;
  invoiceNumberMode = mode === 'manual' ? 'manual' : 'auto';
  const manual = invoiceNumberingIsManual();

  const auto = document.getElementById('invNumAuto');
  const man = document.getElementById('invNumManual');
  if (auto) {
    auto.classList.toggle('active', !manual);
    auto.setAttribute('aria-pressed', String(!manual));
    auto.disabled = false;
  }
  if (man) {
    man.classList.toggle('active', manual);
    man.setAttribute('aria-pressed', String(manual));
    man.disabled = false;
  }

  // Manual is the only mode that lets the box be typed in, new invoice or not.
  const typeable = manual;
  const numEl = document.getElementById('invNum');
  if (numEl) {
    numEl.readOnly = !typeable;
    if (typeable) { numEl.removeAttribute('aria-readonly'); numEl.removeAttribute('tabindex'); }
    else { numEl.setAttribute('aria-readonly', 'true'); numEl.setAttribute('tabindex', '-1'); }
  }

  const note = document.getElementById('invNumNote');
  if (note) {
    if (editing) note.textContent = manual ? INV_NUMBER_NOTE_EDIT_MANUAL : INV_NUMBER_NOTE_EDIT;
    else note.textContent = manual ? INV_NUMBER_NOTE_MANUAL : INV_NUMBER_NOTE;
  }

  if (manual) {
    // Whatever is in the box stays there as the starting point - the number
    // this invoice already has, or the preview a new one was offered - so a
    // correction is an edit rather than a retype.
    if (numEl) numEl.focus();
    return;
  }
  // Back to automatic. An existing invoice is given its own number back,
  // discarding an edit in progress; a new one asks the server what is next.
  if (editing) { if (numEl) numEl.value = invoiceEditNumber || ''; return; }
  generateInvoiceNo();
}

// Fills the read-only Invoice Number box with what the next invoice in
// the chosen series will be.
//
// Asked of the server, not computed here. The old version did the
// arithmetic on the cached profile row, and that row is only refreshed by
// a page load — so after saving an invoice the browser still held the old
// counter and previewed the number it had just used. Reading it from the
// database instead is right after a save, in a second tab, and after
// another device's invoice, none of which the cache knows about.
//
// GET /invoices/next-number consumes nothing: an abandoned draft, a
// reload or ten switches of the Invoice Source cannot burn a number. The
// number that is actually stored is issued by the save itself, from the
// same arithmetic, inside the transaction that writes the invoice.
async function generateInvoiceNo() {
  // An invoice that already exists keeps the number it was issued.
  if (invoiceEditId) return;
  // Nor does a preview overwrite a number being typed by hand.
  if (invoiceNumberingIsManual()) return;
  const note = document.getElementById('invNumNote');
  try {
    const { invoiceNumber } = await apiFetch(
      '/invoices/next-number?source=' + encodeURIComponent(getInvoiceSource()));
    setInvValue('invNum', invoiceNumber || '');
    if (note) note.textContent = INV_NUMBER_NOTE;
  } catch (error) {
    // The preview is a courtesy and blocks nothing: the save issues the
    // real number whether or not this succeeded. Saying so is better than
    // leaving a stale or invented number in the box.
    setInvValue('invNum', '');
    if (note) note.textContent = 'Preview unavailable — the number is issued when you save.';
  }
}

const INV_NUMBER_NOTE = 'Issued automatically when you save.';
const INV_NUMBER_NOTE_MANUAL = 'Typed by you. The next invoice continues from it.';
const INV_NUMBER_NOTE_EDIT = 'Keeping the number this invoice was issued.';
const INV_NUMBER_NOTE_EDIT_MANUAL = 'Change it if you need to \u2014 it must stay unique in this series.';

// ── Transport toggle ────────────────────────────────
function onTransportToggleChange() {
  const on = !!document.getElementById('transportToggle')?.checked;
  document.getElementById('transportFields')?.classList.toggle('d-none', !on);
  const lbl = document.getElementById('transportToggleLabel');
  if (lbl) { lbl.textContent = on ? 'Required' : 'Not Required'; lbl.style.color = on ? 'var(--primary)' : '#9e9e9e'; }
}

// ── Payment section (new-invoice only — editing an existing invoice's
// payments happens on Invoice List, see loadInvoiceForEdit() below) ──
function onInvPaymentStatusChange() {
  const status = document.getElementById('invPaymentStatus')?.value;
  // HOW it was paid is asked for whenever anything was paid — in full or
  // in part. It used to be asked only for a part payment, so "Paid in
  // Full", which is the default and the commonest case, was recorded as
  // cash no matter how the customer actually settled it. A full amount
  // arriving by cheque or transfer could not be entered here at all.
  const showDetail = status === 'partial' || status === 'paid';
  // HOW MUCH is still only a question for a part payment: "Paid in Full"
  // already says the amount, and a second field for it would be a second
  // source of truth for one number.
  const showAmount = status === 'partial';
  document.getElementById('invPaymentAmountGroup')?.classList.toggle('collapsed', !showAmount);
  document.getElementById('invPaymentDetailGroup')?.classList.toggle('collapsed', !showDetail);
  // Keep collapsed fields out of Tab order, see syncInvoiceTypeUI()
  const amountEl = document.getElementById('invPaymentAmount');
  if (amountEl) amountEl.disabled = !showAmount;
  ['invPaymentDate','invPaymentMode','invPaymentReference','invPaymentNote',
   'invPaymentBank','invChequeNumber','invChequeDate'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = !showDetail;
  });
  if (!showAmount) setInvValue('invPaymentAmount', '');
  if (!showDetail) {
    ['invPaymentReference','invPaymentNote','invChequeNumber','invChequeDate'].forEach(id => setInvValue(id, ''));
    setInvValue('invPaymentDate', '');
    setInvValue('invPaymentMode', 'cash');
    setInvValue('invPaymentBank', '');
  } else {
    if (!getInvText('invPaymentDate')) setInvValue('invPaymentDate', toISO(new Date()));
  }
  // Whatever `show` just did, the mode decides which of the three are
  // actually usable — a cash receipt names no account either way.
  onInvPaymentModeChange();
  renderInvPaymentPreview();
}

// ── Live payment preview (display only) ─────────────
// All the behaviour lives in js/payments.js (computePaymentPreview() and
// friends), shared with Purchase Entry so the two pages can't drift
// apart. This is just the element map plus thin named wrappers, which
// keep the inline oninput= handler and the call sites below readable.
const INVOICE_PAYMENT_PREVIEW = {
  box: 'invPaymentPreview',
  total: 'invPreviewTotal',
  received: 'invPreviewReceived',
  balance: 'invPreviewBalance',
  status: 'invPreviewStatus',
  error: 'invPaymentAmountError',
  statusField: 'invPaymentStatus',
  amountField: 'invPaymentAmount',
  amountLabel: 'Amount Received',
  getTotal: () => +computeInvoiceRollups().total_amount || 0
};

function renderInvPaymentPreview(grandTotal) {
  renderPaymentPreview(INVOICE_PAYMENT_PREVIEW, grandTotal);
}

function validateInvPaymentAmount() {
  return validatePaymentPreviewAmount(INVOICE_PAYMENT_PREVIEW);
}

function setPaymentSectionMode(editable, statusLabel) {
  document.getElementById('invPaymentEditableFields')?.classList.toggle('d-none', !editable);
  document.getElementById('invPaymentDetailGroup')?.classList.toggle('d-none', !editable);
  // The preview is a before-Save aid only: editing an existing invoice
  // manages payments from Invoice List (which has the real ledger), so
  // it hides alongside the editable fields rather than previewing a
  // payment this form won't record.
  document.getElementById('invPaymentPreview')?.classList.toggle('d-none', !editable);
  document.getElementById('invPaymentEditNote')?.classList.toggle('d-none', editable);
  if (editable) renderInvPaymentPreview();
  if (!editable) {
    const label = { unpaid: 'Unpaid', partial: 'Partially Paid', paid: 'Paid in Full' }[statusLabel] || 'Unpaid';
    const el = document.getElementById('invPaymentEditStatusText');
    if (el) el.textContent = label;
  }
}

// ── Customer Master helpers ─────────────────────────
async function loadInvoiceCustomersList(userId) {
  const { data, error } = await _supabase.from('customers').select('*').eq('user_id', userId);
  // Reported and abandoned rather than rendered as an empty list — an
  // empty table is indistinguishable from having no records at all.
  if (error) { handleApiError(error, 'Could not load Customer Master'); return; }
  invoiceCustomersList = (data || []);
  const dl = document.getElementById('customerDatalist');
  if (dl) {
    dl.innerHTML = invoiceCustomersList.map(c =>
      `<option value="${escItemHtml(c.name)}" data-gstin="${escItemHtml(c.gstin)}" data-id="${c.id}">${c.gstin ? '(' + c.gstin + ')' : ''}</option>`
    ).join('');
  }
}

function onInvoiceCustomerInput() {
  const name = getInvText('invCustName');
  const cust = invoiceCustomersList.find(c => c.name.toLowerCase() === name.toLowerCase());
  if (!cust) return;
  // Fill in whatever's on file, GST Number included. A GST Number filled in
  // here makes the invoice B2B exactly as typing one would - see the
  // applyGstinInvoiceType() call below.
  const gstEl = document.getElementById('invGstin');   if (gstEl && !gstEl.value && cust.gstin)   gstEl.value = cust.gstin.toUpperCase();
  const phEl  = document.getElementById('invPhone');   if (phEl  && !phEl.value  && cust.phone)   phEl.value  = cust.phone;
  const adEl  = document.getElementById('invAddress'); if (adEl  && !adEl.value  && cust.address) adEl.value  = cust.address;
  const stEl  = document.getElementById('invState');   if (stEl  && !stEl.value  && cust.state)   stEl.value  = cust.state;
  // A customer with a Ship To on file is one that habitually ships
  // elsewhere, so the invoice starts unticked and prefilled. The same
  // only-fill-what-is-empty rule as the fields above: a Ship To already
  // typed on this invoice is never overwritten.
  const shipSameEl = document.getElementById('invShipSame');
  const shipAdEl = document.getElementById('invShipAddress');
  if (cust.shipping_address && shipSameEl && shipAdEl && !shipAdEl.value) {
    shipSameEl.checked = false;
    onInvShipSameChange();
    shipAdEl.value = cust.shipping_address;
    const shipStEl = document.getElementById('invShipState');
    if (shipStEl) shipStEl.value = cust.shipping_state || '';
    const shipDiEl = document.getElementById('invShipDistrict');
    if (shipDiEl) shipDiEl.value = cust.shipping_district || '';
    populateDistrictList('invShipDistrictList', cust.shipping_state || '');
  } else {
    mirrorInvShipFromBilling();
  }
  applyCustomerGstCategory(cust);
  applyGstinInvoiceType();
  detectSupplyType();
  updateGstinValidationStatus();
}

async function saveCustomerFromInvoiceForm() {
  const user = await getCurrentUser();
  if (!user) return;
  const name = getInvText('invCustName');
  if (!name) { showToast('Enter customer name first.', 'error'); return; }
  const exists = invoiceCustomersList.find(c => c.name.toLowerCase() === name.toLowerCase());
  if (exists) { showToast('Customer already saved!', 'warning'); return; }
  const { error } = await _supabase.from('customers').insert({
    user_id: user.id, name, gstin: getInvText('invGstin'), phone: getInvText('invPhone'),
    address: getInvText('invAddress'), state: document.getElementById('invState')?.value || ''
  });
  if (error) { handleApiError(error, 'Could not save the customer to master'); return; }
  showToast('Customer saved to master!', 'success');
  await loadInvoiceCustomersList(user.id);
}

// ── Draft restore/discard (header fields; line items are handled
// separately by js/invoice-items.js's own draft mechanism, keyed to
// the same INVOICE_FORM_KEY) ────────────────────────
function restoreInvoiceDraftFull(formKey) {
  restoreDraft(formKey, INVOICE_DRAFT_FIELDS);
  restoreItemsFromDraft(formKey);
  // A draft keeps the GST Number but not the toggle, so the type is taken
  // from what came back.
  applyGstinInvoiceType();
  updateClassifyBadge();
  detectSupplyType();
  const banner = document.getElementById('invDraftBanner'); if (banner) banner.innerHTML = '';
}

function discardInvoiceDraftFull(formKey) {
  discardDraft(formKey, 'invDraftBanner');
  clearItemsDraft(formKey);
}

// ── Edit mode ────────────────────────────────────────
async function loadInvoiceForEdit(type, id) {
  const table = type === 'b2b' ? 'b2b_invoices' : 'b2c_invoices';

  // BOTH reads happen up front, before a single field is filled in, and
  // the form is only populated once both have genuinely succeeded.
  //
  // The line items used to be read at the bottom of this function, after
  // the header had already been written into the form, and a failed read
  // there was indistinguishable from an invoice that has no item rows —
  // so it fell through to synthesizeLegacyItemRow(), which builds ONE
  // summary line out of the header. The user then pressed Update and that
  // single synthetic line replaced every real line on the invoice. A
  // failed read has to stop the edit before it can start.
  const rec = await readMaybeOne(
    _supabase.from(table).select('*').eq('id', id).single(),
    'Could not open the invoice'
  );
  if (rec === undefined) return;                                   // read failed, already reported
  if (!rec) { showToast('That invoice no longer exists.', 'warning'); return; }

  const itemRows = await readAll([
    _supabase.from('invoice_items').select('*').eq('invoice_id', id).eq('invoice_type', type)
  ], 'Could not open the invoice');
  if (!itemRows) return;
  const items = itemRows[0];

  // Old machines taken in part exchange, if any. Read separately and
  // tolerantly: a database that predates this feature has no such table,
  // and an invoice that never had a trade-in simply returns nothing.
  // Either way the invoice must still open, so a failure here is not
  // allowed to abort the load.
  let returnAdjRecords = [];
  try {
    const got = await _supabase.from('invoice_return_adjustments').select('*')
      .eq('invoice_id', id).eq('invoice_type', type);
    if (got && Array.isArray(got.data)) returnAdjRecords = got.data;
  } catch (_) { returnAdjRecords = []; }

  invoiceEditId = id;
  invoiceEditType = type;

  setInvValue('invGstin', rec.gst_number || '');
  setInvValue('invCustName', rec.customer_name || '');
  setInvValue('invPhone', rec.phone || '');
  setInvValue('invAddress', rec.address || '');
  setInvValue('invState', rec.state || '');
  // A stored Ship To means the box was unticked when this invoice was
  // saved; NULL means it went to the billing address. Legacy invoices
  // predate the columns entirely and read as NULL, which is what they
  // always meant, so they reopen ticked and unchanged.
  setInvValue('invShipAddress', rec.shipping_address || '');
  setInvValue('invShipState', rec.shipping_state || '');
  setInvValue('invShipDistrict', rec.shipping_district || '');
  const shipSame = document.getElementById('invShipSame');
  if (shipSame) shipSame.checked = !rec.shipping_address;
  populateDistrictList('invShipDistrictList', rec.shipping_state || '');
  onInvShipSameChange();
  setInvValue('invNum', rec.invoice_number || '');
  // What Automatic means for this invoice from here on: put this back.
  invoiceEditNumber = rec.invoice_number || '';
  // Opening an invoice starts on Automatic, which on an edit is "keep it".
  setInvoiceNumberMode(INV_NUMBER_MODE_DEFAULT);
  setInvValue('invDate', rec.invoice_date || '');
  restoreWarrantyFields(rec);
  setInvValue('invSupply', rec.supply_type || 'intrastate');
  // An invoice saved before series existed has no source stored — it
  // came off the shop counter, which is the default.
  setInvoiceSourceValue(rec.invoice_source || INVOICE_SOURCE_DEFAULT);
  setInvGstCategory(rec.gst_category);
  const rcEl = document.getElementById('invReverseCharge');
  if (rcEl) rcEl.checked = !!rec.reverse_charge;
  // The type the invoice was saved as, kept: clearing its GST Number while
  // editing does not quietly move a B2B invoice to B2C.
  setInvoiceTypeToggle(type);
  invTypeChosenByUser = type === 'b2b';
  // Saved before B2C stopped carrying a GST Number. Not changed on the
  // user's behalf - switching it would move the invoice to the other table
  // on Save - but said now, so the refusal at Save is no surprise.
  if (type === 'b2c' && rec.gst_number) {
    showToast('This invoice was saved as B2C with a GST Number. B2C can no longer carry one — '
      + 'clear it to keep B2C, or switch to B2B, before saving.', 'warning');
  }
  setPaymentSectionMode(false, rec.payment_status);

  const toggle = document.getElementById('transportToggle');
  if (toggle) toggle.checked = !!rec.transport_required;
  onTransportToggleChange();
  restoreExportFields(rec);
  restoreEcomFields(rec);
  setInvValue('invVehicleNo', (rec.vehicle_number || '').toUpperCase());
  setInvValue('invTransporter', rec.transporter_name || '');
  setInvValue('invTransportMode', rec.transport_mode || '');
  setInvValue('invDistance', rec.transport_distance_km || '');
  setInvValue('invLrNumber', rec.lr_number || '');
  setInvValue('invLrDate', rec.lr_date || '');
  setInvValue('invTransporterGstin', rec.transporter_gstin || '');
  setInvValue('invVehicleType', rec.vehicle_type || '');
  setInvValue('invDispatchFrom', rec.dispatch_from || '');
  setInvValue('invDispatchTo', rec.dispatch_to || '');

  // Read at the top of this function — see the note there. An empty list
  // here now means only what it says: an older invoice saved before line
  // items existed, which synthesizeLegacyItemRow() is for.
  const activeItems = items.slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  if (activeItems.length) loadItemsIntoTable(activeItems);
  else synthesizeLegacyItemRow(rec);

  // The delivery charge this invoice was raised with. AFTER the lines are
  // in, because it re-runs the rollups and there would be nothing to roll
  // up before that. An invoice saved with none - which is every invoice
  // raised before this feature - restores an empty box and totals
  // identical to the ones it was saved with.
  restoreInvoiceTransport(rec);

  // The trade-ins, after the lines, because each one names a line by
  // position and activeItems is what defines those positions. An invoice
  // with none restores the section closed and unchanged.
  restoreReturnAdjustments(returnAdjRecords, activeItems);

  document.getElementById('invPageTitle').textContent = 'Edit Invoice';
  document.getElementById('invSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Invoice';
}

// Records on the QUOTATION what it turned into. Deliberately one-way and
// one-sided: nothing is added to the invoice tables, so an invoice created
// from a proforma is an ordinary invoice that happens to have been typed
// from one, and every Dashboard, ledger and GSTR-1 query keeps reading
// exactly what it read before.
//
// Failure here is reported but not fatal. The invoice is already saved and
// correct; a proforma left saying Sent is a wrong label on a quotation, not
// a wrong tax record, and re-importing will set it again.
async function markProformaConverted(invoiceId, invoiceType) {
  const proformaId = pendingProformaSourceId;
  pendingProformaSourceId = null;          // used once, whatever happens next
  if (!proformaId || !invoiceId) return;
  try {
    await _supabase.from('proforma_invoices')
      .update({
        status: 'converted',
        converted_invoice_id: invoiceId,
        converted_invoice_type: invoiceType
      })
      .eq('id', proformaId);
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast('Invoice saved. The proforma could not be marked Converted.', 'warning');
    }
  }
}

// ── Duplicate mode (js/invoice-list.js's Duplicate action stashes the
// source invoice here before navigating — nothing is written to the DB
// until Save is clicked) ────────────────────────────
async function loadInvoiceDuplicateDraft() {
  const raw = sessionStorage.getItem('invoice_duplicate_draft');
  sessionStorage.removeItem('invoice_duplicate_draft');
  if (!raw) return;
  let draft;
  try { draft = JSON.parse(raw); } catch { return; }

  setInvValue('invGstin', draft.gst_number || '');
  setInvValue('invCustName', draft.customer_name || '');
  setInvValue('invPhone', draft.phone || '');
  setInvValue('invAddress', draft.address || '');
  setInvValue('invState', draft.state || '');
  setInvValue('invNum', ''); // must be unique — left blank for auto-generate or manual entry
  setInvValue('invDate', toISO(new Date()));
  // A duplicate copies the goods, not the warranty promised on them.
  resetWarrantyFields();
  setInvValue('invSupply', draft.supply_type || 'intrastate');
  // A duplicate of a website order is another website order — it keeps
  // the series, and gets the next number out of that series' book.
  setInvoiceSourceValue(draft.invoice_source || INVOICE_SOURCE_DEFAULT);
  setInvGstCategory(draft.gst_category);
  const rcDup = document.getElementById('invReverseCharge');
  if (rcDup) rcDup.checked = !!draft.reverse_charge;
  // A duplicate is a new invoice, so a new invoice's rule applies: a GST
  // Number makes it B2B. Without one it keeps the source's type, and a B2B
  // source without a GST Number stays B2B as a deliberate choice.
  const dupType = draft.gst_number ? 'b2b' : (draft.type || 'b2c');
  setInvoiceTypeToggle(dupType);
  invTypeChosenByUser = dupType === 'b2b' && !draft.gst_number;
  // A duplicate is a brand-new sale, not a copy of the old one's
  // payment state — it starts fresh and editable, at the same default as
  // any other new invoice (Paid in Full). The source invoice's own
  // payment status is deliberately not carried over.
  setInvValue('invPaymentStatus', 'paid');
  ['invPaymentAmount','invPaymentDate','invPaymentReference','invPaymentNote',
   'invChequeNumber','invChequeDate'].forEach(id => setInvValue(id, ''));
  setInvValue('invPaymentMode', 'cash');
  setInvValue('invPaymentBank', '');
  onInvPaymentStatusChange();
  setPaymentSectionMode(true);

  const toggle = document.getElementById('transportToggle');
  if (toggle) toggle.checked = !!draft.transport_required;
  onTransportToggleChange();
  restoreExportFields(draft);
  restoreEcomFields(draft);
  setInvValue('invVehicleNo', (draft.vehicle_number || '').toUpperCase());
  setInvValue('invTransporter', draft.transporter_name || '');
  setInvValue('invTransportMode', draft.transport_mode || '');
  setInvValue('invDistance', draft.transport_distance_km || '');
  setInvValue('invLrNumber', draft.lr_number || '');
  setInvValue('invLrDate', draft.lr_date || '');
  setInvValue('invTransporterGstin', draft.transporter_gstin || '');
  setInvValue('invVehicleType', draft.vehicle_type || '');
  setInvValue('invDispatchFrom', draft.dispatch_from || '');
  setInvValue('invDispatchTo', draft.dispatch_to || '');

  // Fields the duplicate draft predates. A proforma carries them, and an
  // invoice duplicate simply has them undefined, so both paths are safe.
  setInvValue('invDistrict', draft.district || '');
  populateDistrictList('invDistrictList', draft.state || '');
  setInvValue('invShipAddress', draft.shipping_address || '');
  setInvValue('invShipState', draft.shipping_state || '');
  setInvValue('invShipDistrict', draft.shipping_district || '');
  const shipSameDup = document.getElementById('invShipSame');
  if (shipSameDup) shipSameDup.checked = !draft.shipping_address;
  populateDistrictList('invShipDistrictList', draft.shipping_state || '');
  onInvShipSameChange();

  // Where this draft came from, if anywhere. Held in memory only and used
  // once, AFTER the invoice has actually saved - clicking Import must not
  // change the quotation, and a save that fails must leave it alone.
  pendingProformaSourceId = draft.source_proforma_id || null;

  // An advance on the quotation is a TERM of that quotation, not money this
  // application has seen. Applying it here would mean writing a payment, and
  // a payment says a customer paid - which no one has told us. So the figure
  // is reported and nothing is filled in: the person who knows whether it
  // arrived records it in Payment below, through the ledger that every other
  // receipt goes through, and the usual duplicate guard applies because
  // exactly one payment exists per thing actually received.
  const quotedAdvance = round2(draft.advance_amount || 0);
  if (quotedAdvance > 0) {
    const banner = document.getElementById('invDraftBanner');
    if (banner) {
      banner.innerHTML = `
      <div class="banner-success mb-16">
        <i class="fas fa-hand-holding-dollar"></i>
        <div class="banner-text">
          <span>The quotation asked for an advance of &#8377;${formatNum(quotedAdvance)}.
          It has not been recorded as received &mdash; if it has been, enter it under
          Payment below before saving.</span>
        </div>
      </div>`;
    }
  }

  if (Array.isArray(draft.items) && draft.items.length) {
    loadItemsIntoTable(draft.items);
    // A delivery charge quoted on a proforma travels with it, so the invoice
    // bills what the customer was quoted. AFTER the lines, as on Edit,
    // because it re-runs the rollups. An invoice Duplicate carries no charge,
    // so that path is left exactly as it was: an empty box.
    restoreInvoiceTransport(draft);
  }

  document.getElementById('invPageTitle').textContent = 'New Invoice (Duplicated)';
  showToast('Duplicated — review and Save to create a new invoice.', 'success');
  const user = await getCurrentUser();
  generateInvoiceNo();
}

// ── Save ─────────────────────────────────────────────
async function saveInvoice() {
  const user = await getCurrentUser();
  if (!user) return;

  const gstin    = getInvText('invGstin').toUpperCase();
  const custName = getInvText('invCustName');
  const phone    = getInvText('invPhone');
  const address  = getInvText('invAddress');
  const state    = document.getElementById('invState')?.value || '';
  let   invNum   = getInvText('invNum');
  const invDate  = getInvText('invDate');
  const supply   = document.getElementById('invSupply')?.value || 'intrastate';
  const source   = getInvoiceSource();
  const gstCategory = getInvGstCategory();
  const reverseCharge = !!document.getElementById('invReverseCharge')?.checked;

  const type = getSelectedInvoiceType();
  const wasNewInvoice = !invoiceEditId;

  if (!custName) { showToast('Please enter the customer name.', 'error'); return; }
  // State is only user-facing (and required) in B2B's form — B2C's is
  // hidden and auto-filled from the business profile by syncInvoiceTypeUI().
  if (type === 'b2b' && !state) { showToast('Please select a state.', 'error'); return; }
  // On automatic there is deliberately nothing to check here: the box holds
  // a preview, which is allowed to be blank, and the server issues the real
  // number. On manual the number IS the user's, so an empty box is a
  // question to ask now rather than a refusal from the server later.
  if (invoiceNumberingIsManual() && !invNum) {
    showToast('Enter an invoice number, or switch back to Auto.', 'error');
    document.getElementById('invNum')?.focus();
    return;
  }
  if (!invDate)  { showToast('Please enter the invoice date.', 'error'); return; }
  // Checked BEFORE the invoice is written. The server refuses a transfer
  // or cheque that cannot name an account, and finding that out only
  // afterwards is what left an invoice showing UNPAID against a customer
  // who had in fact paid.
  const payFieldError = invPaymentFieldError();
  if (payFieldError) {
    showToast(payFieldError, 'error');
    document.getElementById('invPaymentBank')?.focus();
    return;
  }
  // An export billed abroad needs a currency and a rate to convert it;
  // a domestic invoice is never asked for either.
  if (!validateInvoiceCurrency()) return;
  if (type === 'b2b' && !gstin) { showToast('B2B is selected — enter the customer\'s GST Number, or switch to B2C.', 'error'); return; }
  // The other half of the same rule: a B2C invoice carries no GST Number.
  // Choosing B2C clears it, so this only meets an invoice saved as B2C with
  // one before that rule existed.
  if (type === 'b2c' && gstin) { showToast('B2C is selected — a B2C invoice cannot carry a GST Number. Clear it, or switch to B2B.', 'error'); return; }
  // A GST Number, which only a B2B invoice carries, must be a genuinely
  // valid GSTIN (format + state code + PAN + checksum, see validateGstin())
  // before Save is allowed; the 🔴 Invalid GST Number indicator under the
  // field is the live version of this same check.
  if (gstin && !validateGstin(gstin).valid) {
    showToast('GST Number is invalid — correct it (or clear it) before saving.', 'error');
    return;
  }
  // Amount Received can't exceed the Grand Total. The inline error under
  // the field is the live version of this same check. Only a brand-new
  // invoice's form records a payment (see the wasNewInvoice block below),
  // so that's the only case to gate. The server enforces this too
  // (routes/payments.js checks against the ledger sum); catching it here
  // just avoids saving an invoice and then failing its payment.
  if (wasNewInvoice && !validateInvPaymentAmount()) return;

  const isTypeChange = invoiceEditId && invoiceEditType && invoiceEditType !== type;

  // No duplicate check runs here any more, because there is no longer a
  // number to check. This form does not choose one: the save issues it,
  // under a lock on the business's profile row, from a scan of the numbers
  // that series has already used — so a free number is not something this
  // page can hope for and then lose a race over, it is a property of the
  // transaction that writes the invoice.

  const transportRequired = !!document.getElementById('transportToggle')?.checked;
  // An export is an invoice with a shipping bill against it. When the
  // toggle is off every one of these is null, and the row is byte-for-byte
  // the row this page has always written.
  const isExport = !!document.getElementById('exportToggle')?.checked;
  const isEcom = !!document.getElementById('ecomToggle')?.checked;
  const headerBase = {
    user_id: user.id,
    customer_name: custName, phone, address, state,
    ...buildInvShipTo(),
    // On automatic no invoice_number is sent at all: a new invoice is issued
    // one by the server, and an existing one keeps what it has. On manual the
    // typed number is sent to be JUDGED - the server still decides, refusing a
    // blank, a duplicate, or a change to an invoice other documents already
    // name, and moving the counter to follow it (applyManualInvoiceNumberOn
    // and renameInvoiceNumberOn in routes/invoices.js).
    ...(invoiceNumberingIsManual() ? { invoice_number: invNum } : {}),
    invoice_date: invDate, supply_type: supply,
    ...collectWarrantyHeader(),
    invoice_source: source,
    gst_category: gstCategory,
    reverse_charge: reverseCharge,
    export_type: isExport ? (document.getElementById('invExportType')?.value || 'WPAY') : null,
    port_code: isExport ? getInvText('invPortCode').toUpperCase() : null,
    shipping_bill_number: isExport ? getInvText('invShippingBillNo') : null,
    shipping_bill_date: isExport ? (getInvText('invShippingBillDate') || null) : null,
    ecom_gstin: isEcom ? getInvText('invEcomGstin').toUpperCase() : null,
    ecom_supply_type: isEcom ? (document.getElementById('invEcomSupplyType')?.value || 'through_operator') : null,
    export_of: isExport ? (document.getElementById('invExportOf')?.value || 'goods') : null,
    // Where the goods went. Sent only on an export that says so, so a
    // domestic invoice's payload carries no new key at all.
    ...(isExport && getInvText('invDestinationCountry')
      ? { destination_country: getInvText('invDestinationCountry') } : {}),
    sez_recipient_type: document.getElementById('invSezRecipient')?.value || null,
    differential_65: !!document.getElementById('invDifferential65')?.checked,
    // The LUT in force when this invoice was raised, copied onto it. The
    // profile's LUT can be replaced next year; a filed return must not
    // change because of that.
    lut_number: (typeof getCachedProfile === 'function' ? (getCachedProfile()?.lut_number || null) : null),
    transport_required: transportRequired,
    vehicle_number: transportRequired ? getInvText('invVehicleNo').toUpperCase() : '',
    transporter_name: transportRequired ? getInvText('invTransporter') : '',
    transport_mode: transportRequired ? (document.getElementById('invTransportMode')?.value || '') : '',
    transport_distance_km: transportRequired ? (parseFloat(getInvText('invDistance')) || null) : null,
    lr_number: transportRequired ? getInvText('invLrNumber') : '',
    lr_date: transportRequired ? (getInvText('invLrDate') || null) : null,
    transporter_gstin: transportRequired ? getInvText('invTransporterGstin') : '',
    vehicle_type: transportRequired ? (document.getElementById('invVehicleType')?.value || '') : '',
    dispatch_from: transportRequired ? getInvText('invDispatchFrom') : '',
    dispatch_to: transportRequired ? getInvText('invDispatchTo') : ''
  };
  // Only a B2B invoice carries one (both checks above):
  // b2b_invoices.gst_number is NOT NULL, and a B2C row stores NULL.
  headerBase.gst_number = gstin || null;

  let invoiceId;
  if (isTypeChange) {
    // The B2B/B2C toggle (auto-driven by GSTIN, or manually switched)
    // now points at the OTHER table than this invoice was originally
    // saved under. saveInvoiceWithItems() only ever updates in place on
    // the table it's given, so a classification change is handled as
    // insert-into-new-table + permanently delete the old row (same as
    // any other delete — items+HSN+stock reversal, then the header).
    // A reclassified invoice keeps its own number, so it is neither issued
    // nor typed: the server reads it from the row being moved.
    invoiceId = await saveInvoiceWithItems(type, headerBase, null, user.id,
      { movedFrom: { type: invoiceEditType, id: invoiceEditId } });
    if (invoiceId) {
      const oldTable = invoiceEditType === 'b2b' ? 'b2b_invoices' : 'b2c_invoices';
      await cascadeInvoiceItemsDelete(invoiceEditType, invoiceEditId);
      await _supabase.from(oldTable).delete().eq('id', invoiceEditId);
    }
  } else {
    if (!invoiceEditId) { headerBase.payment_status = 'unpaid'; headerBase.amount_paid = 0; }
    invoiceId = await saveInvoiceWithItems(type, headerBase, invoiceEditId, user.id,
      { numberingMode: invoiceNumberingIsManual() ? 'manual' : 'auto' });
  }
  if (!invoiceId) return;

  // Initial payment, if the user marked one on the creation form — goes
  // through the same payments ledger Invoice List's Receive Payment
  // uses (js/payments.js), so it shows up in Payment History too rather
  // than being a number with no record behind it. Only for a brand-new
  // invoice — editing an existing one manages payments from Invoice
  // List instead (see loadInvoiceForEdit()).
  if (wasNewInvoice && !isTypeChange) {
    const payStatus = document.getElementById('invPaymentStatus')?.value || 'unpaid';
    if (payStatus !== 'unpaid') {
      const rollups = computeInvoiceRollups();
      const amount = payStatus === 'paid' ? rollups.total_amount : (parseFloat(getInvText('invPaymentAmount')) || 0);
      if (amount > 0) {
        // Read from the form for a full payment as well as a part one.
        // 'paid' used to hardcode cash here, so an invoice settled by
        // cheque was filed as cash and the cheque was never tracked.
        const method = document.getElementById('invPaymentMode')?.value || 'cash';
        const payDate = getInvText('invPaymentDate') || invDate;
        const referenceNumber = getInvText('invPaymentReference');
        const note = getInvText('invPaymentNote') || 'Recorded at invoice creation';
        // A bank transfer and a cheque MUST name one of our accounts, and a
        // cheque must also carry its number and date — the server refuses
        // all three otherwise, which is how a receipt silently went
        // unrecorded before these fields existed on this page.
        const bankAccountId = method === 'cash'
          ? null : (document.getElementById('invPaymentBank')?.value || null);
        const chequeNumber = method === 'cheque' ? getInvText('invChequeNumber') : null;
        const chequeDate = method === 'cheque' ? getInvText('invChequeDate') : null;
        const payResult = await recordPayment(type, invoiceId, user.id, {
          amount, method, date: payDate, referenceNumber, note,
          bankAccountId, chequeNumber, chequeDate
        });
        if (!payResult.ok) handleApiError(payResult.error, 'Invoice saved, but the payment could not be recorded');
      }
    }
  }

  // The quotation is told what it became only now, after the invoice has
  // actually saved. If the save had failed we would never reach this line,
  // which is precisely the guarantee: a failed save leaves the proforma
  // exactly as it was. The link lives on the proforma; nothing is written
  // to the invoice tables for it.
  await markProformaConverted(invoiceId, type);

  const issuedNumber = typeof getLastSavedInvoiceNumber === 'function' ? getLastSavedInvoiceNumber() : '';
  if (issuedNumber) setInvValue('invNum', issuedNumber);
  showToast(wasNewInvoice
    ? (issuedNumber ? `Invoice ${issuedNumber} saved successfully!` : 'Invoice saved successfully!')
    : 'Invoice updated successfully!');
  clearDraft(INVOICE_FORM_KEY);
  clearItemsDraft(INVOICE_FORM_KEY);
  const banner = document.getElementById('invDraftBanner'); if (banner) banner.innerHTML = '';
  if (typeof refreshStorageStatus === 'function') refreshStorageStatus();
  showInvoiceSavedPanel(type, invoiceId, custName);

  if (wasNewInvoice) {
    // A duplicate started life as an Invoice List action, so it ends there
    // too: the list remembered where the user was before sending them here,
    // and now that the copy exists they go back to that exact page with it
    // marked. Every OTHER new invoice keeps the old behaviour below.
    const pending = peekListReturnState(INVOICE_LIST_RETURN_KEY);
    if (pending?.returnAfterCreate) {
      setListReturnState(INVOICE_LIST_RETURN_KEY, {
        flash: 'Invoice saved successfully!',
        returnAfterCreate: false,
        selected: { type, id: invoiceId }     // the copy, not the original
      });
      location.replace('invoice-list.html');
      return;
    }
    // Workflow speed: don't make the user click "New Invoice" for every
    // sale — the form is instantly ready for the next one, with the
    // just-saved invoice's Print/WhatsApp/Email actions still available
    // in the panel above (clearInvoiceFormFields() never touches it).
    clearInvoiceFormFields();
    document.getElementById('invCustName')?.focus();
  } else {
    invoiceEditId = invoiceId;
    invoiceEditType = type;
    document.getElementById('invSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Invoice';
    document.getElementById('invPageTitle').textContent = 'Edit Invoice';

    // An update succeeded: hand the user back to the list they came
    // from. Only ever on this branch — a brand-new invoice still clears
    // the form for the next sale, and a FAILED save returns early well
    // above this point, so a failure keeps the user here with the error
    // and their edits intact.
    //
    // replace() rather than assign(): the editor is finished with, and
    // leaving it in history would mean Back reopens a form for an
    // invoice that has already been saved.
    setListReturnState(INVOICE_LIST_RETURN_KEY, {
      flash: 'Invoice updated successfully!',
      selected: { type, id: invoiceId }
    });
    location.replace('invoice-list.html');
  }
}

// ── Post-save: Print/PDF/WhatsApp/Email right here, no navigation ──
function showInvoiceSavedPanel(type, id, custName) {
  const panel = document.getElementById('invSavedPanel');
  if (!panel) return;
  panel.classList.remove('d-none');
  const summary = document.getElementById('invSavedSummary');
  if (summary) summary.textContent = `${type === 'b2b' ? 'B2B' : 'B2C'} invoice for ${custName || 'customer'} is ready to share.`;
  document.getElementById('invActionPdf').onclick      = () => downloadInvoicePDF(type, id);
  document.getElementById('invActionPrint').onclick    = () => printInvoice(type, id);
  document.getElementById('invActionWhatsApp').onclick = () => shareInvoiceWhatsApp(type, id);
  document.getElementById('invActionEmail').onclick    = () => emailInvoicePDF(type, id);
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ── Reset ────────────────────────────────────────────
// Clears every field back to a ready-for-the-next-invoice state —
// shared by the explicit Reset button and the automatic clear that
// happens right after saving a new invoice. Callers decide separately
// whether to hide the just-saved invoice's share panel (the explicit
// Reset button does; the auto-clear-after-save path deliberately
// doesn't, so Print/WhatsApp/Email stay reachable for what was just saved).
function clearInvoiceFormFields() {
  ['invGstin','invPhone','invAddress','invNum'].forEach(id => setInvValue(id, ''));
  setInvValue('invCustName', 'Walk-in Customer');
  setInvValue('invState', '');
  setInvValue('invShipAddress', '');
  setInvValue('invShipState', '');
  setInvValue('invShipDistrict', '');
  const shipSameReset = document.getElementById('invShipSame');
  if (shipSameReset) shipSameReset.checked = true;   // default is same as billing
  onInvShipSameChange();
  setInvValue('invDate', toISO(new Date()));
  // Cover is per sale: the next invoice must not inherit this one's.
  resetWarrantyFields();
  // Nor its delivery charge. Cleared to blank, which is NULL - not 0.
  restoreInvoiceTransport(null);
  setInvValue('invSupply', 'intrastate');
  // Back to the default series, same as every other field here returns
  // to its default, BEFORE the numbering mode is reset below - so the preview
  // that reset asks for is the offline counter's, not whichever series was
  // just used.
  setInvoiceSourceValue(INVOICE_SOURCE_DEFAULT);
  setInvGstCategory(GST_CUSTOMER_CATEGORY_DEFAULT);
  const rcReset = document.getElementById('invReverseCharge');
  if (rcReset) rcReset.checked = !!getCachedProfile()?.reverse_charge_default;
  setInvoiceTypeToggle('b2c');
  invTypeChosenByUser = false;
  updateGstinValidationStatus();

  const toggle = document.getElementById('transportToggle');
  if (toggle) toggle.checked = false;
  onTransportToggleChange();
  restoreExportFields(null);
  restoreEcomFields(null);
  ['invVehicleNo','invTransporter','invLrNumber','invTransportMode','invDistance','invLrDate',
   'invTransporterGstin','invVehicleType','invDispatchFrom','invDispatchTo'].forEach(id => setInvValue(id, ''));

  // Same default as the markup: a new invoice starts at Paid in Full.
  setInvValue('invPaymentStatus', 'paid');
  ['invPaymentAmount','invPaymentDate','invPaymentReference','invPaymentNote',
   'invChequeNumber','invChequeDate'].forEach(id => setInvValue(id, ''));
  setInvValue('invPaymentMode', 'cash');
  setInvValue('invPaymentBank', '');
  onInvPaymentStatusChange();
  setPaymentSectionMode(true);

  resetInvoiceItems();
  invoiceEditId = null;
  invoiceEditType = null;
  invoiceEditNumber = null;
  // Manual was a decision about the invoice just saved, not a mode to leave
  // the business in. setInvoiceNumberMode() repaints the switch and asks the
  // server for the next number, which is why it runs before the preview call
  // at the foot of this function.
  setInvoiceNumberMode(INV_NUMBER_MODE_DEFAULT);
  document.getElementById('invPageTitle').textContent = 'New Invoice';
  document.getElementById('invSaveBtn').innerHTML = '<i class="fas fa-save"></i> Save Invoice';
  updateClassifyBadge();
  detectSupplyType();

  clearDraft(INVOICE_FORM_KEY);
  clearItemsDraft(INVOICE_FORM_KEY);
  const banner = document.getElementById('invDraftBanner'); if (banner) banner.innerHTML = '';
}

function resetInvoiceForm() {
  clearInvoiceFormFields();
  document.getElementById('invSavedPanel')?.classList.add('d-none');
  document.getElementById('invCustName')?.focus();
}

// ── Keyboard-friendly invoice entry ─────────────────
// Ctrl/Cmd+S = Save, Ctrl/Cmd+P = Print the saved invoice, Enter on a
// text field moves to the next field instead of doing nothing. The
// Product field and Quantity field have their own special Enter
// behavior (select the match / start the next row) — see
// js/invoice-items.js's onkeydown handlers on those two inputs, which
// call back into ensureNextItemRowFocused() below.
function triggerInvoicePrint() {
  if (invoiceEditId && invoiceEditType) printInvoice(invoiceEditType, invoiceEditId);
  else showToast('Save the invoice before printing.', 'warning');
}

function focusNextFormField(current) {
  const focusables = Array.from(document.querySelectorAll(
    '.main-content input:not([type=hidden]):not([disabled]), .main-content select:not([disabled])'
  )).filter(el => el.offsetParent !== null);
  const idx = focusables.indexOf(current);
  if (idx >= 0 && idx < focusables.length - 1) focusables[idx + 1].focus();
}

function focusNewItemRowProduct() {
  const rows = document.querySelectorAll('#itemsTableBody tr');
  const lastRow = rows[rows.length - 1];
  lastRow?.querySelector('.item-product-input')?.focus();
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveInvoice(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); triggerInvoicePrint(); return; }

  if (e.key !== 'Enter') return;
  const el = e.target;
  if (!el || !['INPUT', 'SELECT'].includes(el.tagName) || !el.closest('.main-content')) return;

  // Quantity field: Enter = add a new row and jump straight to its
  // Product field, so a full row can be entered without touching the mouse.
  // Matched by data-field-wrap (a stable marker) rather than the old
  // "does the oninput attribute's text contain 'quantity'" substring
  // check — that broke silently the moment the handler it was matching
  // against got renamed (onItemFieldChange -> onItemQtyInput), which is
  // exactly what happened here; a semantic attribute can't go stale the
  // same way a copy of another function's call text can.
  if (el.matches('#itemsTableBody [data-field-wrap="qty"] input')) {
    e.preventDefault();
    addItemRow();
    focusNewItemRowProduct();
    return;
  }
  // Product field: Enter = pick whichever option Arrow keys highlighted
  // (top match by default) — selectProductFromDropdown() itself focuses
  // Qty next. See js/invoice-items.js for the Arrow-key highlight logic.
  if (el.matches('#itemsTableBody .item-product-input')) {
    e.preventDefault();
    const tr = el.closest('tr[data-row]');
    if (tr) selectHighlightedProductOption(tr.getAttribute('data-row'));
    return;
  }
  // Every other text input: Enter = move to the next field.
  e.preventDefault();
  focusNextFormField(el);
});


// ── Export invoice (Batch 5) ────────────────────────────────
// An export is reported in GSTR-1 Table 6A rather than B2B, B2CL or
// B2CS, because it is not a domestic supply. It still counts in the HSN
// summary and its number is still reported in Table 13.
// ── Invoice Type: Domestic or Export ────────────────────────
// The two are one setting, and #exportToggle is where it lives - the save
// payload, the edit restore, GSTR-1 and every test already read it. The
// segmented control at the top of the page is how that checkbox is now
// operated, which is why the checkbox is still here and still the thing
// that is asked.
//
// The currencies an Indian exporter bills in most often. "Other" lets any
// ISO code be typed, because this list is a convenience and not a rule.
const INVOICE_CURRENCIES = [
  { code: 'USD', symbol: '$', label: 'US Dollar' },
  { code: 'EUR', symbol: '\u20AC', label: 'Euro' },
  { code: 'GBP', symbol: '\u00A3', label: 'Pound Sterling' },
  { code: 'AED', symbol: '\u062F.\u0625', label: 'UAE Dirham' },
  { code: 'SAR', symbol: '\uFDFC', label: 'Saudi Riyal' },
  { code: 'AUD', symbol: 'A$', label: 'Australian Dollar' },
  { code: 'CAD', symbol: 'C$', label: 'Canadian Dollar' },
  { code: 'SGD', symbol: 'S$', label: 'Singapore Dollar' }
];

function invoiceCurrencyByCode(code) {
  const wanted = String(code || '').trim().toUpperCase();
  if (!wanted) return null;
  return INVOICE_CURRENCIES.find(c => c.code === wanted) || { code: wanted, symbol: wanted, label: wanted };
}

// The code actually in force: the picker, or what was typed beside "Other".
function selectedInvoiceCurrencyCode() {
  const picked = document.getElementById('invCurrency')?.value || '';
  if (picked !== 'OTHER') return picked;
  return (document.getElementById('invCurrencyOther')?.value || '').trim().toUpperCase();
}

function selectedInvoiceExchangeRate() {
  const raw = (document.getElementById('invExchangeRate')?.value || '').trim();
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

// Pressed on the segmented control. Everything else follows from the
// checkbox, so this sets it and lets onExportToggleChange() do the work.
function setInvoiceType(kind) {
  const t = document.getElementById('exportToggle');
  if (!t) return;
  t.checked = kind === 'export';
  onExportToggleChange();
}

function onExportToggleChange() {
  const on = !!document.getElementById('exportToggle')?.checked;
  document.getElementById('exportFields')?.classList.toggle('d-none', !on);
  const lbl = document.getElementById('exportToggleLabel');
  if (lbl) {
    lbl.textContent = on ? 'Yes' : 'No';
    lbl.classList.toggle('text-gray-mid', !on);
  }
  // The segmented control shows which one is in force.
  const dom = document.getElementById('invTypeDomestic');
  const exp = document.getElementById('invTypeExport');
  if (dom && exp) {
    dom.classList.toggle('active', !on);
    exp.classList.toggle('active', on);
    dom.setAttribute('aria-pressed', String(!on));
    exp.setAttribute('aria-pressed', String(on));
  }
  applyInvoiceCurrency();
}

// Hands the grid the currency in force, or nothing at all when the invoice
// is domestic. Called on every change to the type, the currency or the
// rate; the grid re-renders and re-totals itself from there.
function applyInvoiceCurrency() {
  const on = !!document.getElementById('exportToggle')?.checked;
  const code = on ? selectedInvoiceCurrencyCode() : '';
  const rate = on ? selectedInvoiceExchangeRate() : 0;
  // "Other" only takes effect once a code has been typed, so the grid is
  // never labelled with an empty currency.
  const other = document.getElementById('invCurrencyOtherWrap');
  if (other) other.classList.toggle('d-none', !on || document.getElementById('invCurrency')?.value !== 'OTHER');
  const hint = document.getElementById('invExchangeRateHint');
  if (hint) hint.textContent = code && rate > 0 ? '1 ' + code + ' = \u20B9' + formatExchangeRate(rate) : '';
  if (typeof setInvoiceCurrency === 'function') {
    setInvoiceCurrency(code && rate > 0 ? invoiceCurrencyByCode(code) : null, rate);
  }
}

function onInvoiceCurrencyChange() { applyInvoiceCurrency(); }
function onInvoiceExchangeRateInput() { applyInvoiceCurrency(); }

// Blocking checks for an export billed abroad. Domestic invoices never
// reach these: no currency is asked for, and none is required.
function validateInvoiceCurrency() {
  if (!document.getElementById('exportToggle')?.checked) return true;
  const code = selectedInvoiceCurrencyCode();
  const rateRaw = (document.getElementById('invExchangeRate')?.value || '').trim();
  // An export billed in rupees is a perfectly ordinary thing, so a currency
  // is only demanded once one has been started.
  if (!code && !rateRaw) return true;
  if (!code) { showToast('Pick the currency this export is billed in.', 'error'); return false; }
  if (!rateRaw) { showToast('Enter the exchange rate for 1 ' + code + ' in rupees.', 'error'); return false; }
  const rate = parseFloat(rateRaw);
  if (!Number.isFinite(rate)) { showToast('The exchange rate must be a number.', 'error'); return false; }
  if (!(rate > 0)) { showToast('The exchange rate must be greater than zero.', 'error'); return false; }
  return true;
}

// Called when an existing invoice is opened, so an export stays an export.
function restoreExportFields(inv) {
  const t = document.getElementById('exportToggle');
  if (!t) return;
  t.checked = !!(inv && inv.export_type);
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.value = v == null ? '' : v; };
  set('invExportType', (inv && inv.export_type) || 'WPAY');
  set('invPortCode', inv && inv.port_code);
  set('invShippingBillNo', inv && inv.shipping_bill_number);
  set('invShippingBillDate', inv && inv.shipping_bill_date);
  set('invExportOf', (inv && inv.export_of) || 'goods');
  set('invSezRecipient', (inv && inv.sez_recipient_type) || '');
  set('invDestinationCountry', inv && inv.destination_country);
  // The currency it was billed in, exactly as stored - a reopened export
  // shows the buyer's own figures again, not a division of the rupee ones.
  const code = (inv && inv.currency_code) || '';
  const known = INVOICE_CURRENCIES.some(c => c.code === code);
  set('invCurrency', code ? (known ? code : 'OTHER') : '');
  set('invCurrencyOther', code && !known ? code : '');
  set('invExchangeRate', inv && inv.exchange_rate != null ? String(+inv.exchange_rate) : '');
  const d65i = document.getElementById('invDifferential65');
  if (d65i) d65i.checked = !!(inv && inv.differential_65);
  onExportToggleChange();
}


// ── Supplied through an e-commerce operator (Batch 6) ───────
// Two different things: a supply MADE THROUGH an operator, where the
// supplier still pays the tax and the operator's GSTIN is reported as
// etin; and a section 9(5) supply, where the operator pays instead. Both
// are recorded; only the first is written to the JSON today.
function onEcomToggleChange() {
  const on = !!document.getElementById('ecomToggle')?.checked;
  document.getElementById('ecomFields')?.classList.toggle('d-none', !on);
  const lbl = document.getElementById('ecomToggleLabel');
  if (lbl) {
    lbl.textContent = on ? 'Yes' : 'No';
    lbl.classList.toggle('text-gray-mid', !on);
  }
}

function restoreEcomFields(inv) {
  const t = document.getElementById('ecomToggle');
  if (!t) return;
  t.checked = !!(inv && inv.ecom_gstin);
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.value = v == null ? '' : v; };
  set('invEcomGstin', inv && inv.ecom_gstin);
  set('invEcomSupplyType', (inv && inv.ecom_supply_type) || 'through_operator');
  onEcomToggleChange();
}

// ── Address District ────────────────────────────────
// Changing the State refills the district list and drops a district that
// belonged to the previous state. The State handler these are chained
// after (supply-type detection) is untouched — District never feeds the
// GST place-of-supply decision.
function onInvStateChange() {
  syncDistrictField('invState', 'invDistrict', 'invDistrictList', 'invDistrictError');
  mirrorInvShipFromBilling();
}
function onInvDistrictChange() {
  syncDistrictField('invState', 'invDistrict', 'invDistrictList', 'invDistrictError');
  mirrorInvShipFromBilling();
}

// ── Shipped To ─────────────────────────────────────
// Ticked means the goods went to the billing address. That is stored as
// NULL, never as a copy: one address on the invoice, so correcting the
// billing address later cannot leave a stale Ship To behind it. Unticked,
// the invoice carries its own.
//
// While ticked the fields are disabled and mirror Billing live, so editing
// Billing moves Ship To with it and the user never types the address twice.
function invShipSameChecked() {
  const el = document.getElementById('invShipSame');
  return el ? el.checked : true;   // absent checkbox = the old behaviour
}

// Copies Billing into the Ship To fields for display only. Nothing here
// reaches the save payload - see buildInvShipTo() for what is stored.
function mirrorInvShipFromBilling() {
  if (!invShipSameChecked()) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  set('invShipAddress', getInvText('invAddress'));
  set('invShipState', document.getElementById('invState')?.value || '');
  set('invShipDistrict', document.getElementById('invDistrict')?.value || '');
  populateDistrictList('invShipDistrictList', document.getElementById('invShipState')?.value || '');
}

function onInvShipSameChange() {
  const same = invShipSameChecked();
  ['invShipAddress', 'invShipState', 'invShipDistrict'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = same;
  });
  const note = document.getElementById('invShipNote');
  if (note) {
    note.textContent = same
      ? 'Goods are delivered to the billing address.'
      : 'Changing this does NOT change the Billing Address.';
  }
  if (same) {
    mirrorInvShipFromBilling();
    // A ticked box cannot be holding an invalid district, so clear any
    // message the user left behind while it was unticked.
    const err = document.getElementById('invShipDistrictError');
    if (err) { err.textContent = ''; err.classList.add('d-none'); }
  }
}

function onInvShipStateChange() {
  syncDistrictField('invShipState', 'invShipDistrict', 'invShipDistrictList', 'invShipDistrictError');
}
function onInvShipDistrictChange() {
  syncDistrictField('invShipState', 'invShipDistrict', 'invShipDistrictList', 'invShipDistrictError');
}

// What actually goes on the invoice row. NULL for all three when ticked -
// the whole point of the feature.
function buildInvShipTo() {
  if (invShipSameChecked()) {
    return { shipping_address: null, shipping_state: null, shipping_district: null };
  }
  return {
    shipping_address: getInvText('invShipAddress') || null,
    shipping_state: document.getElementById('invShipState')?.value || null,
    shipping_district: getInvText('invShipDistrict') || null
  };
}

// ── GSTIN lookup against the public taxpayer register ──────────────────
// The Appyflow call is made by our own backend (server/routes/gst-verify.js),
// which holds the account secret. Nothing here knows or could learn it.
//
// This fills in what the register says; it does not decide anything. Supply
// type is still worked out by detectSupplyType() from the two GSTINs, and
// the State/District pair still goes through the same validation as a
// hand-typed one — a fetched district is not trusted more than a typed one.
let _invGstLookupInFlight = false;

function setInvGstVerifyMsg(text, kind) {
  const el = document.getElementById('invGstVerifyMsg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('d-none', !text);
  el.classList.toggle('text-danger', kind === 'error');
  el.classList.toggle('text-muted', kind !== 'error');
}

// Matches a Portal state name to the one this application stores. The
// Portal writes the same names INDIAN_STATES does, but case and spacing
// have been seen to differ, so the comparison is loosened just enough to
// absorb that without accepting a different state.
function matchIndianState(name) {
  const want = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!want) return '';
  return INDIAN_STATES.find(s => s.toLowerCase() === want)
      || INDIAN_STATES.find(s => s.toLowerCase().replace(/\s+/g, '') === want.replace(/\s+/g, ''))
      || '';
}

async function verifyInvoiceGstin() {
  // One lookup at a time. Each one is a paid call, and a double-click
  // must not become two.
  if (_invGstLookupInFlight) return;

  const el = document.getElementById('invGstin');
  const gstin = (el?.value || '').trim().toUpperCase();
  if (!validateGstin(gstin).valid) {
    setInvGstVerifyMsg('Enter a valid 15-character GSTIN first.', 'error');
    el?.focus();
    return;
  }

  const btn = document.getElementById('invGstVerifyBtn');
  const originalHtml = btn ? btn.innerHTML : '';
  _invGstLookupInFlight = true;
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Fetching…'; }
  setInvGstVerifyMsg('Looking up the GST register…', 'info');

  try {
    const res = await fetch(`${API_BASE_URL}/gst/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('gst_jwt') },
      body: JSON.stringify({ gstin })
    });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) {
      // Nothing already on the form is touched when the lookup fails —
      // the user's own typing is worth more than a failed request.
      handleApiError(apiErrorFrom(res, body), 'GST verification failed');
      setInvGstVerifyMsg(body?.error?.message || 'Could not verify that GSTIN.', 'error');
      return;
    }

    const t = body && body.taxpayer;
    if (!t) { setInvGstVerifyMsg('No details returned for that GSTIN.', 'error'); return; }

    // Trade name is what a business is invoiced as; legal name is the
    // fallback, because a proprietorship often has no separate trade name.
    const name = (t.tradeName || t.legalName || '').trim();
    if (name) setInvValue('invCustName', name);
    setInvValue('invGstin', t.gstin || gstin);
    applyGstinInvoiceType();
    if (t.address) { const a = document.getElementById('invAddress'); if (a) a.value = t.address; }

    // State first, then District — the district list is filtered by the
    // state, so setting them the other way round would offer the wrong
    // list. Both then go through the ordinary validation.
    const state = matchIndianState(t.state);
    const stateEl = document.getElementById('invState');
    if (state && stateEl) stateEl.value = state;
    populateDistrictList('invDistrictList', state);
    const distEl = document.getElementById('invDistrict');
    if (distEl) {
      const canonical = state ? canonicalDistrictFor(state, t.district) : '';
      distEl.value = canonical || '';
    }
    syncDistrictField('invState', 'invDistrict', 'invDistrictList', 'invDistrictError');

    // Untouched: supply type is still derived, never set from the lookup.
    detectSupplyType();
    updateGstinValidationStatus();

    const cancelled = /cancel|suspend|inactive/i.test(t.status || '');
    setInvGstVerifyMsg(
      cancelled
        ? `Fetched — but the GST portal reports this registration as "${t.status}".`
        : `Fetched from the GST register${t.status ? ` — status: ${t.status}` : ''}.`,
      cancelled ? 'error' : 'info');
  } catch (err) {
    handleApiError(err, 'GST verification failed');
    setInvGstVerifyMsg('Could not reach the server. Check your connection and try again.', 'error');
  } finally {
    _invGstLookupInFlight = false;
    if (btn) { btn.disabled = false; btn.innerHTML = originalHtml; }
  }
}

// Thin wrapper so the lookup does not need to know how the district
// register is exposed on the page.
function canonicalDistrictFor(state, district) {
  if (typeof IndiaDistricts === 'undefined') return String(district || '').trim();
  return IndiaDistricts.canonicalDistrict(state, district) || '';
}

// ── Warranty ───────────────────────────────────────
// Optional throughout. Nothing here touches taxable value, GST, the total,
// the numbering or any return - leaving the block empty leaves the invoice
// exactly as it was before the feature existed.
//
// Until is derived from Start + Period, but a date the user typed is theirs:
// once edited by hand it is not recomputed, so a negotiated end date is not
// silently overwritten by changing the period.
let warrantyUntilEdited = false;

function onWarrantyUntilEdited() {
  warrantyUntilEdited = !!getInvText("invWarrantyUntil");
  renderWarrantyNote();
}

function recomputeWarrantyUntil(force) {
  const months = parseInt(document.getElementById("invWarrantyPeriod")?.value, 10) || 0;
  const start = getInvText("invWarrantyStart");
  if (!months || !start) {
    // No period or no start: nothing to derive. An end date the user typed
    // themselves is left alone even here.
    if (!warrantyUntilEdited) setInvValue("invWarrantyUntil", "");
    renderWarrantyNote();
    return;
  }
  if (force || !warrantyUntilEdited) {
    setInvValue("invWarrantyUntil", warrantyUntil(start, months));
    warrantyUntilEdited = false;
  }
  renderWarrantyNote();
}

function onWarrantyPeriodChange() {
  // Choosing a period is an explicit act, so it re-derives the end date even
  // if one was typed earlier - otherwise picking 6 Months would appear to do
  // nothing. The terms textarea is never touched.
  const start = getInvText("invWarrantyStart");
  if (!start) setInvValue("invWarrantyStart", getInvText("invDate"));
  recomputeWarrantyUntil(true);
  // The header period is the default for the product lines: rows still
  // following it move, rows the user set themselves do not. Without this the
  // header was saved and printed while every line stayed NULL, so the register
  // - which registers per line - had nothing to create.
  applyHeaderWarrantyToItems(document.getElementById("invWarrantyPeriod")?.value);
}

function onWarrantyStartChange() { recomputeWarrantyUntil(false); }

function renderWarrantyNote() {
  const el = document.getElementById("invWarrantyNote");
  if (!el) return;
  const start = getInvText("invWarrantyStart");
  const until = getInvText("invWarrantyUntil");
  if (start && until && until < start) { el.textContent = "End date is before the start date."; el.className = "fs-11 text-danger"; return; }
  el.className = "fs-11 text-muted-sm";
  el.textContent = warrantyUntilEdited && until ? "Set manually." : "";
}

// Blank on a new invoice: a warranty must never be implied by a default.
function resetWarrantyFields() {
  populateWarrantySelect("invWarrantyPeriod", "");
  setItemsHeaderWarrantyDefault(null);
  setInvValue("invWarrantyStart", "");
  setInvValue("invWarrantyUntil", "");
  setInvValue("invWarrantyTerms", "");
  warrantyUntilEdited = false;
  renderWarrantyNote();
}

function collectWarrantyHeader() {
  const months = parseInt(document.getElementById("invWarrantyPeriod")?.value, 10) || null;
  const start = getInvText("invWarrantyStart") || null;
  const until = getInvText("invWarrantyUntil") || null;
  const terms = getInvText("invWarrantyTerms") || null;
  return {
    warranty_period_months: months && months > 0 ? months : null,
    warranty_start_date: start,
    warranty_until: until,
    warranty_terms: terms
  };
}

function restoreWarrantyFields(rec) {
  populateWarrantySelect("invWarrantyPeriod", rec?.warranty_period_months || "");
  // Seeded before loadItemsIntoTable() runs, so each line can be read as
  // following the header or as deliberately different from it.
  setItemsHeaderWarrantyDefault(rec?.warranty_period_months || null);
  setInvValue("invWarrantyStart", (rec?.warranty_start_date || "").toString().slice(0, 10));
  setInvValue("invWarrantyUntil", (rec?.warranty_until || "").toString().slice(0, 10));
  setInvValue("invWarrantyTerms", rec?.warranty_terms || "");
  // Treat a stored end date as the user's own, so re-saving an edited
  // invoice cannot quietly move it.
  warrantyUntilEdited = !!rec?.warranty_until;
  renderWarrantyNote();
}

// ══════════════════════════════════════════════════════════════════════
//  Which of OUR accounts the money arrived in
// ══════════════════════════════════════════════════════════════════════
//
// A bank transfer and a cheque must name one, and a cheque must carry its
// number and date. Before these fields existed on this page the server
// refused both methods and the invoice saved showing UNPAID while the
// customer had in fact paid — the receipt was lost, silently, in a toast.
//
// On the sales side the account is the one the money was received INTO,
// and for a cheque the one it was deposited into. Same column as the
// purchase side, same reconciliation question: which statement does this
// turn up on?
let invBankAccounts = [];
let invBankAccountsFailed = false;

async function loadInvBankAccounts() {
  const list = await loadActiveBankAccounts();
  invBankAccountsFailed = (list === null);
  invBankAccounts = list || [];
  fillBankAccountSelect(document.getElementById('invPaymentBank'),
    invBankAccounts, invBankAccountsFailed);
  initManageBankLink('invManageBankLink');
}

// Cash never names an account and the server refuses one on it. The cheque
// pair opens only for a cheque, because a number or date on anything else
// is refused too.
function onInvPaymentModeChange() {
  const mode = document.getElementById('invPaymentMode');
  const bank = document.getElementById('invPaymentBank');
  const no = document.getElementById('invChequeNumber');
  const dt = document.getElementById('invChequeDate');
  if (!mode) return;
  // When the whole block is collapsed the status toggle has already
  // disabled everything; nothing here may switch it back on.
  const blockOn = !mode.disabled;
  const method = mode.value || 'cash';
  const isCheque = method === 'cheque';

  if (bank) {
    bank.disabled = !blockOn || method === 'cash';
    if (method === 'cash') bank.value = '';
  }
  [no, dt].forEach((el) => {
    if (!el) return;
    el.disabled = !blockOn || !isCheque;
    if (!isCheque) el.value = '';
  });
  if (isCheque && dt && !dt.value) dt.value = getInvText('invPaymentDate') || '';
}

function openInvBankQuickAdd() {
  openBankQuickAdd(async (added) => {
    await loadInvBankAccounts();
    // Fill the new account in only if nothing was chosen: a convenience,
    // never a correction of a choice already made.
    const bank = document.getElementById('invPaymentBank');
    if (added && bank && !bank.value && !bank.disabled) bank.value = added.id;
  });
}

// Checked before the invoice is written, so a receipt that cannot be
// recorded stops the save instead of being reported after the fact.
// Returns an error string, or '' when the payment is fine.
function invPaymentFieldError() {
  const status = document.getElementById('invPaymentStatus')?.value || 'unpaid';
  // Both, now that a full payment names its method too. The server refuses
  // a transfer or a cheque with no account either way, and it is a better
  // answer before the invoice is written than after.
  if (status !== 'partial' && status !== 'paid') return '';
  const method = document.getElementById('invPaymentMode')?.value || 'cash';
  const bank = document.getElementById('invPaymentBank')?.value || '';
  if ((method === 'bank_transfer' || method === 'cheque') && !bank) {
    return method === 'cheque'
      ? 'Choose which bank account the cheque is being deposited into.'
      : 'Choose which bank account the money was received in.';
  }
  if (method === 'cheque') {
    if (!getInvText('invChequeNumber')) return 'Enter the cheque number.';
    if (!getInvText('invChequeDate')) return 'Give the cheque date.';
  }
  return '';
}

// ===========================================================================
// Defective Machine Replacement / Old Machine Return
//
// RECORDED, NOT DEDUCTED. Nothing below touches currentItems, the rollup,
// the GST columns or the total. Taking an old machine as part payment means
// the price is not wholly in money, which values the supply at open market
// value under Rule 27 of the CGST Rules; deducting the trade-in before GST
// would understate tax. The treatment lives in one place,
// shared/return-adjustment-rules.js, and is deliberately inert until a CA
// confirms it in writing.
//
// The rows are addressed by POSITION in the items table, never by
// invoice_items.id: every save deletes and re-inserts the lines, so an id
// read when the form opened is stale by the time it is sent back.
// ===========================================================================

let returnAdjRows = [];

// This page's own escaper, following the per-file convention used by
// invoice-list.js, bank-accounts.js and the rest. Every value below is
// typed by the user and goes into innerHTML.
function escRetHtml(v) {
  return (v == null ? '' : String(v))
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function returnAdjEnabled() {
  const t = document.getElementById('returnAdjToggle');
  return !!(t && t.checked);
}

function onReturnAdjToggleChange() {
  const on = returnAdjEnabled();
  const body = document.getElementById('returnAdjBody');
  const label = document.getElementById('returnAdjToggleLabel');
  if (body) body.classList.toggle('d-none', !on);
  if (label) label.textContent = on ? 'Recording' : 'Not Required';
  // Switching it on with nothing captured offers one blank row, the way
  // the items table does, rather than an empty table and a hunt for the
  // Add button.
  if (on && !returnAdjRows.length) addReturnAdjRow();
  if (!on) { returnAdjRows = []; renderReturnAdjRows(); }
  renderReturnAdjSummary();
}

function blankReturnAdjRow() {
  return {
    machine_name: '', brand_model: '', size_specification: '',
    quantity: 1, condition: 'DEFECTIVE', line_index: '',
    return_value: 0, reason: '', remarks: ''
  };
}

function addReturnAdjRow() {
  returnAdjRows.push(blankReturnAdjRow());
  renderReturnAdjRows();
}

function removeReturnAdjRow(i) {
  returnAdjRows.splice(i, 1);
  renderReturnAdjRows();
}

function onReturnAdjField(i, field, value) {
  if (!returnAdjRows[i]) return;
  returnAdjRows[i][field] = value;
  renderReturnAdjSummary();
}

// The product lines currently on the invoice, as the choices for "offset
// against". Read live rather than cached: the user may add a machine after
// opening this section.
function returnAdjLineChoices() {
  const rows = (typeof currentItems !== 'undefined' && Array.isArray(currentItems)) ? currentItems : [];
  return rows
    .map((r, idx) => ({ idx, name: r.product_name, taxable: +r.taxable_value || 0,
                        qty: r.quantity, rate: r.rate, gst: r.gst_percentage }))
    .filter(c => c.name);
}

function renderReturnAdjNewMachines() {
  const box = document.getElementById('returnAdjNewMachines');
  if (!box) return;
  const choices = returnAdjLineChoices();
  if (!choices.length) {
    box.innerHTML = 'Add a product in Items above; the machine is chosen per returned unit below.';
    return;
  }
  // Section A of the brief: the new machine as the invoice already has it.
  // Read-only on purpose - the single product selection is the items table,
  // and a second one here would be a second source of truth.
  // table-wrapper gives the horizontal scroll and data-table the styling;
  // they are the classes the stylesheet defines and the rest of the
  // application uses. Plain "table" matches no rule and renders unstyled.
  box.innerHTML = '<div class="table-wrapper"><table class="data-table"><thead><tr>'
    + '<th>Product</th><th>Qty</th><th>Selling Price</th><th>GST %</th><th>Taxable</th>'
    + '</tr></thead><tbody>'
    + choices.map(c => '<tr>'
        + '<td>' + escRetHtml(String(c.name)) + '</td>'
        + '<td>' + escRetHtml(String(c.qty)) + '</td>'
        + '<td>' + Number(c.rate || 0).toFixed(2) + '</td>'
        + '<td>' + Number(c.gst || 0) + '</td>'
        + '<td>' + c.taxable.toFixed(2) + '</td>'
        + '</tr>').join('')
    + '</tbody></table></div>';
}

function renderReturnAdjRows() {
  const body = document.getElementById('returnAdjRows');
  if (!body) return;
  const choices = returnAdjLineChoices();
  const conditions = (typeof CONDITIONS !== 'undefined' && Array.isArray(CONDITIONS))
    ? CONDITIONS : ['DEFECTIVE', 'DAMAGED', 'REPAIR_PENDING'];
  const pretty = { DEFECTIVE: 'Defective', DAMAGED: 'Damaged', REPAIR_PENDING: 'Repair Pending' };

  body.innerHTML = returnAdjRows.map((r, i) => {
    const opts = ['<option value="">— choose —</option>'].concat(choices.map(c =>
      '<option value="' + c.idx + '"' + (String(r.line_index) === String(c.idx) ? ' selected' : '') + '>'
      + escRetHtml(String(c.name)) + ' (' + c.taxable.toFixed(2) + ')</option>')).join('');
    const conds = conditions.map(c =>
      '<option value="' + c + '"' + (r.condition === c ? ' selected' : '') + '>'
      + (pretty[c] || c) + '</option>').join('');
    const f = (field, type, val, extra) =>
      '<input type="' + type + '" class="form-control" value="' + escRetHtml(String(val == null ? '' : val)) + '"'
      + (extra || '') + ' oninput="onReturnAdjField(' + i + ',\'' + field + '\',this.value)">';
    return '<tr>'
      + '<td>' + f('machine_name', 'text', r.machine_name) + '</td>'
      + '<td>' + f('brand_model', 'text', r.brand_model) + '</td>'
      + '<td>' + f('size_specification', 'text', r.size_specification) + '</td>'
      + '<td>' + f('quantity', 'number', r.quantity, ' min="0" step="0.001"') + '</td>'
      + '<td><select class="form-control" onchange="onReturnAdjField(' + i + ',\'condition\',this.value)">' + conds + '</select></td>'
      + '<td><select class="form-control" onchange="onReturnAdjField(' + i + ',\'line_index\',this.value)">' + opts + '</select></td>'
      + '<td>' + f('return_value', 'number', r.return_value, ' min="0" step="0.01"') + '</td>'
      + '<td>' + f('reason', 'text', r.reason) + '</td>'
      + '<td>' + f('remarks', 'text', r.remarks) + '</td>'
      + '<td><button type="button" class="btn btn-sm btn-danger" onclick="removeReturnAdjRow(' + i + ')" aria-label="Remove">&times;</button></td>'
      + '</tr>';
  }).join('');

  renderReturnAdjNewMachines();
  renderReturnAdjSummary();
}

function renderReturnAdjSummary() {
  const box = document.getElementById('returnAdjSummary');
  const err = document.getElementById('returnAdjError');
  if (err) err.textContent = returnAdjEnabled() ? (returnAdjustmentsProblem() || '') : '';
  // The totals panel shows the machine as part payment — Less: Old Machine
  // Received, and Balance Payable — so every path through this function has
  // to refresh it: typing a value, adding a machine, removing one, and
  // switching the whole section off. Called on the way out of each branch
  // below rather than at one of them, because the branch that CLEARS the
  // trade-in is exactly the one that must hide those rows again.
  //
  // computeInvoiceRollups() never calls back into here, so this cannot loop.
  const refreshTotals = () => {
    if (typeof computeInvoiceRollups === 'function') computeInvoiceRollups();
  };
  if (!box) { refreshTotals(); return; }
  if (!returnAdjEnabled() || !returnAdjRows.length) {
    box.textContent = '';
    refreshTotals();
    return;
  }
  const total = (typeof adjustmentTotal === 'function')
    ? adjustmentTotal(returnAdjRows)
    : returnAdjRows.reduce((s, r) => s + (+r.return_value || 0), 0);
  // Says plainly what it is and what it is not. It is not a deduction from
  // the taxable value — but it IS money the customer has already given, so
  // on Save it goes to the payments ledger and the balance falls by it.
  // Both halves are stated, because showing only the first one is why this
  // screen looked like it was doing nothing.
  box.innerHTML = 'Recorded return value: &#8377;' + Number(total).toFixed(2)
    + ' <span class="fw-400 text-gray-mid">— on Save this is recorded as part payment, '
    + 'so the balance due drops by &#8377;' + Number(total).toFixed(2)
    + '. GST is still charged on the full value of the new machine.</span>';
  refreshTotals();
}

// Returns an error string, or '' when every captured row is fine. Mirrors
// invPaymentFieldError() and serialLinesProblem(), so Save refuses in the
// same way for the same kind of reason.
function returnAdjustmentsProblem() {
  if (!returnAdjEnabled()) return '';
  if (!returnAdjRows.length) return '';
  if (typeof validateReturnLine !== 'function') return '';
  const choices = returnAdjLineChoices();
  for (let i = 0; i < returnAdjRows.length; i++) {
    const r = returnAdjRows[i];
    const chosen = choices.find(c => String(c.idx) === String(r.line_index));
    const verdict = validateReturnLine(r, chosen ? chosen.taxable : 0);
    if (!verdict.valid) return 'Returned machine ' + (i + 1) + ': ' + verdict.message;
  }
  return '';
}

// What goes in the save payload. undefined when the section is off, so
// JSON.stringify drops the key entirely and the request is byte-for-byte
// what this page has always sent.
function collectReturnAdjustments() {
  if (!returnAdjEnabled() || !returnAdjRows.length) return undefined;
  return returnAdjRows.map(r => ({
    machine_name: r.machine_name,
    brand_model: r.brand_model,
    size_specification: r.size_specification,
    quantity: r.quantity,
    condition: r.condition,
    line_index: r.line_index === '' ? null : Number(r.line_index),
    return_value: r.return_value,
    reason: r.reason,
    remarks: r.remarks
  }));
}

// Reopening a saved invoice. The stored rows name a line by its id; that id
// is still valid until the next save, so it is mapped back to a position
// here and re-sent as a position.
function restoreReturnAdjustments(rows, itemRows) {
  returnAdjRows = (rows || []).map(r => {
    let idx = '';
    if (r.invoice_item_id && Array.isArray(itemRows)) {
      const at = itemRows.findIndex(it => it.id === r.invoice_item_id);
      if (at >= 0) idx = at;
    }
    return {
      machine_name: r.machine_name || '',
      brand_model: r.brand_model || '',
      size_specification: r.size_specification || '',
      quantity: r.quantity,
      condition: r.condition,
      line_index: idx,
      return_value: r.return_value,
      reason: r.reason || '',
      remarks: r.remarks || ''
    };
  });
  const toggle = document.getElementById('returnAdjToggle');
  if (toggle) toggle.checked = returnAdjRows.length > 0;
  const body = document.getElementById('returnAdjBody');
  if (body) body.classList.toggle('d-none', !returnAdjRows.length);
  const label = document.getElementById('returnAdjToggleLabel');
  if (label) label.textContent = returnAdjRows.length ? 'Recording' : 'Not Required';
  renderReturnAdjRows();
}
