// Purchase Order entry.
//
// The item grid is the SAME component New Purchase uses - purchase-items.js
// renders itself into #purchItemsSection, reads the supply type from
// #purchSupply and computes the rollups. Nothing about pricing or tax is
// written here; a purchase order is priced exactly as a purchase is.
//
// What this page adds is the order's own head: who it goes to, when the
// goods are expected, how they travel, on what terms, and where they are to
// be delivered.
let poEditId = null;
let poVendors = [];
let poUser = null;
let poStatus = 'DRAFT';

const PO_STATUS_LABEL = {
  DRAFT: ['Draft', 'badge-secondary'],
  SENT: ['Sent', 'badge-info'],
  CONFIRMED: ['Confirmed', 'badge-green'],
  PARTIALLY_RECEIVED: ['Partially received', 'badge-warning'],
  FULLY_RECEIVED: ['Fully received', 'badge-success'],
  CANCELLED: ['Cancelled', 'badge-danger'],
  CLOSED: ['Closed', 'badge-secondary']
};

async function initPurchaseOrderEntry() {
  poUser = await requireAuth();
  if (!poUser) return;
  initNavUser(poUser);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(poUser.id);

  populatePoStates('poVendorState');
  populatePoStates('poDeliveryState');
  await initPurchaseItems(poUser.id, 'purchase');
  await loadPoVendors();

  poSet('poDate', toISO(new Date()));
  // The company's saved terms are a starting point, not a rule - every
  // order can say something different, and what is saved is what prints.
  const profileTerms = (typeof businessProfile === 'object' && businessProfile)
    ? (businessProfile.terms_conditions || '') : '';
  poSet('poTerms', profileTerms);
  onPoDeliverSameChange();

  const id = new URLSearchParams(window.location.search).get('id');
  if (id) await loadPurchaseOrderForEdit(id);
  // Last, because it reads poEditId: an existing order opens its advances,
  // a new draft shows "save the order first" instead of a form that cannot
  // post anywhere yet.
  await refreshPoPayments();
}

// ── small helpers ─────────────────────────────────────────────────────
function poText(id) { return document.getElementById(id)?.value?.trim() || ''; }
function poSet(id, v) { const el = document.getElementById(id); if (el) el.value = v == null ? '' : v; }

function populatePoStates(selectId) {
  const el = document.getElementById(selectId);
  if (!el || typeof INDIAN_STATES === 'undefined') return;
  el.innerHTML = '<option value="">Select state</option>'
    + INDIAN_STATES.map(s => `<option value="${s}">${s}</option>`).join('');
}

function renderPoStatus(status) {
  poStatus = status || 'DRAFT';
  const [label, cls] = PO_STATUS_LABEL[poStatus] || [poStatus, 'badge-secondary'];
  const el = document.getElementById('poStatusBadge');
  if (el) { el.textContent = label; el.className = 'badge ' + cls + ' ml-auto'; }
  // An order that has already been cancelled is history, not a draft.
  const confirmBtn = document.getElementById('poConfirmBtn');
  if (confirmBtn) confirmBtn.style.display = (poStatus === 'DRAFT' || poStatus === 'SENT') ? '' : 'none';
  const saveBtn = document.getElementById('poSaveBtn');
  if (saveBtn) saveBtn.disabled = (poStatus === 'CANCELLED');
}

// ── vendor ────────────────────────────────────────────────────────────
async function loadPoVendors() {
  try {
    poVendors = await apiFetch('/vendors?select=id,name,gstin,phone,address,state,district,gst_category'
      + '&order=name.asc&limit=1000');
  } catch (err) {
    handleApiError(err, 'loading vendors');
    poVendors = [];
  }
  const list = document.getElementById('poVendorList');
  if (list) list.innerHTML = poVendors.map(v => `<option value="${escPo(v.name)}"></option>`).join('');
}

function onPoVendorInput() {
  const name = poText('poVendor');
  const v = poVendors.find(x => (x.name || '').toLowerCase() === name.toLowerCase());
  if (!v) return;
  poSet('poVendorGstin', v.gstin || '');
  poSet('poVendorPhone', v.phone || '');
  poSet('poVendorAddress', v.address || '');
  poSet('poVendorState', v.state || '');
  populateDistrictList('poDistrictList', v.state || '');
  poSet('poVendorDistrict', v.district || '');
  onPoStateChange();
}
function poSelectedVendor() {
  const name = poText('poVendor');
  return poVendors.find(x => (x.name || '').toLowerCase() === name.toLowerCase()) || null;
}

// Interstate or not, decided the same way the purchase form decides it:
// the vendor's state against our own. The grid reads #purchSupply.
function onPoStateChange() {
  populateDistrictList('poDistrictList', document.getElementById('poVendorState')?.value || '');
  const ours = (typeof businessProfile === 'object' && businessProfile && businessProfile.state) || '';
  const theirs = document.getElementById('poVendorState')?.value || '';
  const interstate = ours && theirs && ours !== theirs;
  const hidden = document.getElementById('purchSupply');
  if (hidden) hidden.value = interstate ? 'interstate' : 'intrastate';
  const badge = document.getElementById('poSupplyBadge');
  if (badge) {
    badge.textContent = interstate ? 'Interstate' : 'Intrastate';
    badge.className = 'badge ' + (interstate ? 'badge-warning' : 'badge-green');
  }
  if (typeof renderPurchItemsTable === 'function') renderPurchItemsTable();
}
function onPoGstinChange() { /* GSTIN is informational on an order */ }

// ── delivery ──────────────────────────────────────────────────────────
function onPoDeliverSameChange() {
  const same = document.getElementById('poDeliverSame')?.checked;
  ['poDeliveryState', 'poDeliveryDistrict', 'poDeliveryAddress'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = !!same;
  });
  if (same && typeof businessProfile === 'object' && businessProfile) {
    poSet('poDeliveryState', businessProfile.state || '');
    populateDistrictList('poDeliveryDistrictList', businessProfile.state || '');
    poSet('poDeliveryDistrict', businessProfile.district || '');
    poSet('poDeliveryAddress', businessProfile.address || '');
  }
}
function onPoDeliveryStateChange() {
  populateDistrictList('poDeliveryDistrictList', document.getElementById('poDeliveryState')?.value || '');
}

// ── save ──────────────────────────────────────────────────────────────
function collectPurchaseOrder() {
  const vendor = poSelectedVendor();
  const rollups = computePurchRollups();
  return {
    // Absent rather than blank when it has never been numbered: the server
    // issues one. On an edit the field always holds the current number.
    ...(poText('poNumber') || poEditId ? { document_number: poText('poNumber') } : {}),
    document_date: poText('poDate'),
    expected_delivery_date: poText('poExpected') || null,
    purchase_representative: poText('poRep') || null,
    logistics_mode: document.getElementById('poLogistics')?.value || null,
    payment_terms: poText('poPaymentTerms') || null,
    vendor_id: vendor ? vendor.id : null,
    vendor_name: poText('poVendor'),
    vendor_gstin: poText('poVendorGstin') || null,
    phone: poText('poVendorPhone') || null,
    address: poText('poVendorAddress') || null,
    state: document.getElementById('poVendorState')?.value || null,
    district: poText('poVendorDistrict') || null,
    gst_category: vendor && vendor.gst_category ? vendor.gst_category : 'regular',
    delivery_address: poText('poDeliveryAddress') || null,
    delivery_state: document.getElementById('poDeliveryState')?.value || null,
    delivery_district: poText('poDeliveryDistrict') || null,
    supply_type: document.getElementById('purchSupply')?.value || 'intrastate',
    taxable_amount: rollups.taxable_amount,
    gst_percentage: rollups.gst_percentage,
    gst_amount: rollups.gst_amount,
    igst: rollups.igst, cgst: rollups.cgst, sgst: rollups.sgst,
    total_amount: rollups.total_amount,
    terms: poText('poTerms') || null
  };
}

// Line rows carry their own id on an edit, which is what lets the server
// update them in place and keep the received quantity against each.
function collectPurchaseOrderItems() {
  return purchItems
    .filter(r => r.product_name && r.quantity > 0)
    .map(r => ({
      ...(r.po_item_id ? { id: r.po_item_id } : {}),
      product_id: r.product_id, product_name: r.product_name, hsn_code: r.hsn_code, unit: r.unit,
      quantity: r.quantity, rate: r.rate, discount_percentage: r.discount_percentage,
      gst_percentage: r.gst_percentage, taxable_value: r.taxable_value, gst_amount: r.gst_amount,
      igst: r.igst, cgst: r.cgst, sgst: r.sgst, total_amount: r.total_amount
    }));
}

async function savePurchaseOrder(silent) {
  if (!poText('poVendor')) { showToast('Pick a vendor for this order.', 'error'); return false; }
  if (!poText('poDate')) { showToast('A purchase order date is required.', 'error'); return false; }
  if (poEditId && !poText('poNumber')) {
    showToast('A purchase order number is required.', 'error'); return false;
  }
  if (!validatePurchaseItems()) return false;

  const btn = document.getElementById('poSaveBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/purchase-orders/save', {
      method: 'POST',
      body: JSON.stringify({
        editId: poEditId || undefined,
        order: collectPurchaseOrder(),
        items: collectPurchaseOrderItems()
      })
    });
    poEditId = res.id;
    poSet('poNumber', res.order.document_number);
    renderPoStatus(res.order.status);
    // Re-key the grid rows to the saved lines, so the next save updates
    // them rather than replacing them.
    applyPoItemIds(res.items);
    if (!silent) showToast('Purchase order saved.', 'success');
    // The order now has an id, so the advance section can open — and its
    // totals follow the items grid, which this save may have changed.
    await refreshPoPayments();
    return res.id;
  } catch (err) {
    handleApiError(err, 'Could not save the purchase order');
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Matches saved lines back onto the grid rows by position, which is the
// order both sides use.
function applyPoItemIds(savedItems) {
  const rows = purchItems.filter(r => r.product_name && r.quantity > 0);
  savedItems.forEach((s, i) => { if (rows[i]) rows[i].po_item_id = s.id; });
}

async function confirmPurchaseOrder() {
  const id = poEditId || await savePurchaseOrder(true);
  if (!id) return;
  try {
    const res = await apiFetch(`/purchase-orders/${id}/status`, {
      method: 'POST', body: JSON.stringify({ status: 'CONFIRMED' })
    });
    renderPoStatus(res.status);
    showToast('Purchase order confirmed. It can now receive goods.', 'success');
  } catch (err) {
    handleApiError(err, 'Could not confirm the purchase order');
  }
}

// ── edit ──────────────────────────────────────────────────────────────
async function loadPurchaseOrderForEdit(id) {
  let data;
  try {
    data = await apiFetch('/purchase-orders/' + encodeURIComponent(id));
  } catch (err) {
    handleApiError(err, 'loading the purchase order');
    return;
  }
  const o = data.order;
  poEditId = o.id;

  poSet('poNumber', o.document_number);
  poSet('poDate', String(o.document_date || '').slice(0, 10));
  poSet('poExpected', String(o.expected_delivery_date || '').slice(0, 10));
  poSet('poRep', o.purchase_representative);
  poSet('poPaymentTerms', o.payment_terms);
  poSet('poTerms', o.terms);
  const log = document.getElementById('poLogistics');
  if (log) log.value = o.logistics_mode || '';

  poSet('poVendor', o.vendor_name);
  poSet('poVendorGstin', o.vendor_gstin);
  poSet('poVendorPhone', o.phone);
  poSet('poVendorAddress', o.address);
  poSet('poVendorState', o.state);
  populateDistrictList('poDistrictList', o.state || '');
  poSet('poVendorDistrict', o.district);

  const same = document.getElementById('poDeliverSame');
  if (same) same.checked = false;
  onPoDeliverSameChange();
  poSet('poDeliveryState', o.delivery_state);
  populateDistrictList('poDeliveryDistrictList', o.delivery_state || '');
  poSet('poDeliveryDistrict', o.delivery_district);
  poSet('poDeliveryAddress', o.delivery_address);

  const hidden = document.getElementById('purchSupply');
  if (hidden) hidden.value = o.supply_type || 'intrastate';
  onPoStateChange();

  loadPurchItemsIntoTable(data.items);
  // Keep each grid row pointed at the line it came from.
  purchItems.forEach((r, i) => { if (data.items[i]) r.po_item_id = data.items[i].id; });

  renderPoStatus(o.status);
  const title = document.querySelector('.page-title');
  if (title) title.innerHTML = '<i class="fas fa-file-signature"></i>Purchase Order ' + escPo(o.document_number);
}

// ── PDF / print ───────────────────────────────────────────────────────
async function poCurrentRecord() {
  if (!poEditId) {
    const id = await savePurchaseOrder(true);
    if (!id) return null;
  }
  // Always printed from what is STORED, never from the form, so the paper
  // and the database cannot disagree.
  return apiFetch('/purchase-orders/' + encodeURIComponent(poEditId));
}
async function downloadPurchaseOrderPDF() {
  const rec = await poCurrentRecord();
  if (rec) generatePurchaseOrderPDF(rec.order, rec.items, 'save');
}
async function printPurchaseOrder() {
  const rec = await poCurrentRecord();
  if (rec) generatePurchaseOrderPDF(rec.order, rec.items, 'print');
}

function escPo(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

document.addEventListener('DOMContentLoaded', initPurchaseOrderEntry);

// ══════════════════════════════════════════════════════════════════════
//  Advance paid against the order
// ══════════════════════════════════════════════════════════════════════
//
// A purchase order is a commitment, not a bill, but money moves against it
// long before the goods do. This records that money through exactly the
// shared library every other payable document uses (js/payments.js), so an
// advance is guarded, cheque-tracked and reversed by the same code — the
// server side is one entry in TYPE_TABLE, not a parallel implementation.
//
// The advance STAYS on the order. It is not carried into the purchase bill
// that receiving creates, because one order can be received in parts and
// produce several bills; splitting one advance across them is a rule with
// a wrong answer, and a wrong answer here counts money twice. See
// migration_purchase_order_payments.sql.
let poBankAccounts = [];
let poBankAccountsFailed = false;
let poAdvances = [];

// Nothing can be paid until the order has an id to pay against, so the
// whole section stays shut on an unsaved draft rather than offering a
// form whose Record can only fail.
function poPaymentsReady() { return !!poEditId; }

async function refreshPoPayments() {
  const live = document.getElementById('poPayLive');
  const unsaved = document.getElementById('poPayUnsaved');
  if (!live || !unsaved) return;

  if (!poPaymentsReady()) {
    live.classList.add('d-none');
    unsaved.classList.remove('d-none');
    return;
  }
  unsaved.classList.add('d-none');
  live.classList.remove('d-none');

  await loadPoBankAccounts();
  fillPoMethodSelect();
  onPoPayMethodChange();
  const dateEl = document.getElementById('poPayDate');
  if (dateEl && !dateEl.value) dateEl.value = poText('poDate') || new Date().toISOString().slice(0, 10);
  await loadPoAdvances();
}

async function loadPoBankAccounts() {
  const list = await loadActiveBankAccounts();
  poBankAccountsFailed = (list === null);
  poBankAccounts = list || [];
  fillPoBankSelect();
}

// Built as DOM nodes, not markup: a nickname is free text and a quote or a
// < in one would otherwise break the control it sits in.
function fillPoBankSelect() {
  const sel = document.getElementById('poPayBank');
  if (!sel) return;
  const keep = sel.value;
  sel.innerHTML = '';
  sel.appendChild(new Option(poBankAccountsFailed ? 'Accounts unavailable' : '— None —', ''));
  poBankAccounts.forEach((a) => sel.appendChild(new Option(bankAccountLabel(a), a.id)));
  sel.value = Array.from(sel.options).some((o) => o.value === keep) ? keep : '';
}

// The same six methods the server accepts, named from the one place every
// list already names them.
function fillPoMethodSelect() {
  const sel = document.getElementById('poPayMethod');
  if (!sel || sel.options.length) return;
  Object.keys(PAYMENT_METHOD_LABELS)
    .forEach((k) => sel.appendChild(new Option(PAYMENT_METHOD_LABELS[k], k)));
  sel.value = 'cash';
}

// Cash never names an account and the server refuses one on it; a transfer
// and a cheque must name one. The cheque fields open only for a cheque,
// because a number and date on anything else is refused server-side.
function onPoPayMethodChange() {
  const method = document.getElementById('poPayMethod')?.value || 'cash';
  const bank = document.getElementById('poPayBank');
  const no = document.getElementById('poPayChequeNo');
  const dt = document.getElementById('poPayChequeDate');
  const isCheque = method === 'cheque';

  if (bank) {
    bank.disabled = (method === 'cash');
    if (method === 'cash') bank.value = '';
  }
  [no, dt].forEach((el) => {
    if (!el) return;
    el.disabled = !isCheque;
    if (!isCheque) el.value = '';
  });
  if (isCheque && dt && !dt.value) dt.value = document.getElementById('poPayDate')?.value || '';
}

async function loadPoAdvances() {
  const box = document.getElementById('poPayHistory');
  if (!box) return;
  // null, not []. A failed read must not be drawn as "nothing paid": that
  // reads as an order with no advance against it, which is a different
  // and much more dangerous statement than "we could not find out".
  const rows = await loadPaymentsForInvoice('purchase_order', poEditId);
  if (rows === null) {
    box.innerHTML = '<p class="text-danger fs-12">Could not load the advances recorded against this order. '
      + 'The figures below are not reliable until this loads.</p>';
    return;
  }
  poAdvances = rows;
  renderPoAdvanceList();
  renderPoPaymentTotals();
}

// Only a cleared payment is money. A pending cheque is a promise and is
// shown as one — the same rule the server applies to amount_paid, so the
// figure on screen cannot disagree with the figure in the database.
function poPaidTotal() {
  return poAdvances.reduce((s, p) => s + (paymentCountsAsPaid(p) ? (+p.amount || 0) : 0), 0);
}

function renderPoPaymentTotals() {
  const total = Number(poGrandTotal());
  const paid = poPaidTotal();
  const balance = Math.max(0, Math.round((total - paid) * 100) / 100);
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = formatCurrency(v); };
  set('poPayTotal', total);
  set('poPayPaid', paid);
  set('poPayBalance', balance);

  const status = paid <= 0 ? 'unpaid' : (paid + 0.005 >= total ? 'paid' : 'partial');
  const badge = document.getElementById('poPayStatusBadge');
  if (badge) {
    badge.textContent = paymentStatusLabel(status);
    badge.className = 'badge ' + paymentStatusBadge(status) + ' ml-auto';
  }
}

// The order total as the items grid currently computes it. Read from the
// same place the rest of the page reads it, so the balance shown here and
// the total printed on the PDF are never two different numbers.
function poGrandTotal() {
  const el = document.getElementById('purchGrandTotal');
  if (el) {
    const n = parseFloat(String(el.textContent || el.value || '').replace(/[^0-9.-]/g, ''));
    if (!isNaN(n)) return n;
  }
  return typeof purchTotals === 'function' ? (purchTotals().grandTotal || 0) : 0;
}

function renderPoAdvanceList() {
  const box = document.getElementById('poPayHistory');
  if (!box) return;
  if (!poAdvances.length) {
    box.innerHTML = '<p class="text-muted-sm">No advance recorded against this order yet.</p>';
    return;
  }
  const isAdmin = typeof isAdminUser === 'function' ? isAdminUser() : true;
  box.innerHTML = poAdvances.map((p) => {
    const acct = poBankAccounts.find((a) => a.id === p.bank_account_id);
    const bits = [
      formatDate(p.payment_date),
      PAYMENT_METHOD_LABELS[p.method] || p.method,
      acct ? escPo(bankAccountLabel(acct)) : '',
      p.cheque_number ? 'Cheque ' + escPo(p.cheque_number) : '',
      p.reference_number ? escPo(p.reference_number) : ''
    ].filter(Boolean).join(' &middot; ');

    const chq = p.method === 'cheque'
      ? ` <span class="badge ${chequeStatusBadge(p.cheque_status)}">${chequeStatusLabel(p.cheque_status)}</span>` : '';

    // Only an owner moves a cheque's status, and bounced is terminal —
    // the same transitions the server enforces, so the UI never offers a
    // button whose request can only be refused.
    const key = chequeStatusKey(p.cheque_status);
    let actions = '';
    if (isAdmin && p.method === 'cheque') {
      if (key === 'pending') actions += ` <a href="javascript:void(0)" class="fs-11 po-cheque-clear" onclick="setPoChequeStatus('${escPo(p.id)}', 'cleared')">Cleared</a>`;
      if (key !== 'bounced') actions += ` <a href="javascript:void(0)" class="fs-11 text-danger po-cheque-bounce" onclick="setPoChequeStatus('${escPo(p.id)}', 'bounced')">Bounced</a>`;
    }
    if (isAdmin) actions += ` <a href="javascript:void(0)" class="fs-11 text-danger" onclick="deletePoAdvance('${escPo(p.id)}')">Remove</a>`;

    return `<div class="mini-list-row">
        <span>${bits}${chq}</span>
        <span><b>${formatCurrency(p.amount)}</b>${actions}</span>
      </div>`;
  }).join('');
}

function poPayError(message) {
  const el = document.getElementById('poPayError');
  if (!el) return;
  el.textContent = message || '';
  el.classList.toggle('d-none', !message);
}

function payPoFullBalance() {
  const total = Number(poGrandTotal());
  const balance = Math.max(0, Math.round((total - poPaidTotal()) * 100) / 100);
  const el = document.getElementById('poPayAmount');
  if (el) el.value = balance > 0 ? balance : '';
}

async function recordPoAdvance() {
  if (!poPaymentsReady()) { showToast('Save the order before recording an advance.', 'error'); return; }
  poPayError('');

  const amount = Math.round((parseFloat(document.getElementById('poPayAmount')?.value) || 0) * 100) / 100;
  const method = document.getElementById('poPayMethod')?.value || 'cash';
  const date = document.getElementById('poPayDate')?.value || '';
  const bankAccountId = method === 'cash' ? '' : (document.getElementById('poPayBank')?.value || '');
  const chequeNumber = document.getElementById('poPayChequeNo')?.value?.trim() || '';
  const chequeDate = document.getElementById('poPayChequeDate')?.value || '';
  const reference = document.getElementById('poPayReference')?.value?.trim() || '';

  if (!(amount > 0)) { poPayError('Enter the amount being paid.'); return; }
  if (!date) { poPayError('A payment date is required.'); return; }

  // Checked here only so the message names the field; the server refuses
  // the same combinations and is the authority on all of them.
  if ((method === 'bank_transfer' || method === 'cheque') && !bankAccountId) {
    poPayError(method === 'cheque'
      ? 'Choose which bank account the cheque is drawn on.'
      : 'Choose which bank account the money came from.');
    return;
  }
  if (method === 'cheque' && (!chequeNumber || !chequeDate)) {
    poPayError('A cheque needs both its number and its date.');
    return;
  }

  // What is left that nothing has been promised against — a pending cheque
  // is already committed even though it is not yet money.
  const total = Number(poGrandTotal());
  const committed = poAdvances.reduce((s, p) => {
    const counts = paymentCountsAsPaid(p)
      || (p.method === 'cheque' && chequeStatusKey(p.cheque_status) === 'pending');
    return s + (counts ? (+p.amount || 0) : 0);
  }, 0);
  if (total > 0 && amount > Math.round((total - committed) * 100) / 100 + 0.005) {
    poPayError('That is more than the order has left to commit ('
      + formatCurrency(Math.max(0, total - committed)) + ').');
    return;
  }

  const btn = document.getElementById('poPayRecordBtn');
  if (btn) btn.disabled = true;
  try {
    // These three helpers REPORT failure as { ok: false }, they do not
    // throw — a try/catch alone would call every refusal a success.
    const res = await recordManyPayments('purchase_order', poEditId, [{
      amount, method, date,
      bankAccountId: bankAccountId || null,
      referenceNumber: reference || null,
      chequeNumber: method === 'cheque' ? chequeNumber : null,
      chequeDate: method === 'cheque' ? chequeDate : null
    }], newPaymentToken());

    if (!res.ok) {
      poPayError(res.reason || 'Could not record the advance.');
      return;
    }
    showToast(method === 'cheque'
      ? 'Cheque recorded as Pending. It counts as paid once it clears.'
      : 'Advance recorded.', 'success');
    ['poPayAmount', 'poPayReference', 'poPayChequeNo'].forEach((id) => {
      const el = document.getElementById(id); if (el) el.value = '';
    });
    await loadPoAdvances();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function setPoChequeStatus(paymentId, status) {
  if (status === 'bounced'
      && !confirm('Mark this cheque bounced? It stops counting as paid and the balance on the order goes back up.')) return;
  const res = await setChequeStatus('purchase_order', poEditId, paymentId, status);
  if (!res.ok) {
    handleApiError(res.error || new Error(res.reason), 'Could not change the cheque status');
    return;
  }
  showToast(status === 'cleared' ? 'Cheque cleared.' : 'Cheque marked bounced.', 'success');
  await loadPoAdvances();
}

async function deletePoAdvance(paymentId) {
  if (!confirm('Remove this advance? The balance on the order goes back up.')) return;
  const res = await deletePayment(paymentId, 'purchase_order', poEditId, null);
  if (!res.ok) {
    handleApiError(res.error || new Error(res.reason), 'Could not remove the advance');
    return;
  }
  showToast('Advance removed.', 'success');
  await loadPoAdvances();
}
