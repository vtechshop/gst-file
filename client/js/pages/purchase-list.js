// =============================================
// Purchase List — read-only view over the `purchases` table (same
// records entered via Purchase Entry), mirroring js/invoice-list.js's
// list/filter/paginate/Edit/Delete/Record-Payment shape. PDF and Print
// render the purchase sheet in js/pages/purchase-pdf.js; there is no
// WhatsApp/Email share on the Purchase side (that stays a Sales-invoice
// feature). The payment ledger IS shared with Invoice List's — see
// js/payments.js's generalized recordPayment()/deletePayment().
// =============================================

let purchListAllData = [];
let purchListPage = 1;
const PURCH_LIST_PAGE_SIZE = 10;

async function initPurchaseList() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);
  populatePurchListFilters();
  setupPurchListSearch();
  await loadPurchaseList(user.id);
}

async function loadPurchaseList(userId) {
  const { data, error } = await _supabase.from('purchases').select('*').eq('user_id', userId);
  // Reported and abandoned rather than rendered as an empty list — an
  // empty table is indistinguishable from having no records at all.
  if (error) { handleApiError(error, 'Could not load the purchases'); return; }
  purchListAllData = (data || [])
    .sort((a, b) => (b.purchase_date || '').localeCompare(a.purchase_date || ''));
  purchListPage = 1;
  // Built from the rows just loaded — `state` (the vendor's state, i.e.
  // the place of supply) is already on them, so the State column and its
  // filter add no extra request.
  populatePurchListStateFilter();
  renderPurchListTable(purchListAllData);
}

// Rebuilt from what's in memory, preserving the current selection so a
// refresh after recording a payment doesn't silently reset the filter.
function populatePurchListStateFilter() {
  const sel = document.getElementById('purchListStateFilter');
  if (!sel) return;
  sel.innerHTML = buildStateFilterOptions(purchListAllData, r => r.state, sel.value);
}

function populatePurchListFilters() {
  const monthSel = document.getElementById('purchListMonthFilter');
  const yearSel  = document.getElementById('purchListYearFilter');
  if (monthSel) {
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    monthSel.innerHTML = '<option value="">All Months</option>' + months.map((m,i) => `<option value="${i+1}">${m}</option>`).join('');
  }
  if (yearSel) {
    const y = new Date().getFullYear();
    let opts = '<option value="">All Years</option>';
    for (let i = y; i >= y - 4; i--) opts += `<option value="${i}">${i}</option>`;
    yearSel.innerHTML = opts;
  }
}

function setupPurchListSearch() {
  document.getElementById('purchListSearch')?.addEventListener('input', applyPurchListFilters);
}

function applyPurchListFilters() {
  const q = document.getElementById('purchListSearch')?.value?.toLowerCase() || '';
  const state = document.getElementById('purchListStateFilter')?.value || '';
  const month = document.getElementById('purchListMonthFilter')?.value || '';
  const year  = document.getElementById('purchListYearFilter')?.value || '';

  // Each filter narrows the same list in turn, so State combines with
  // Search/Month/Year rather than replacing them.
  let filtered = purchListAllData;
  if (q) {
    filtered = filtered.filter(r =>
      (r.purchase_number || '').toLowerCase().includes(q) ||
      (r.vendor_name || '').toLowerCase().includes(q) ||
      (r.vendor_gstin || '').toLowerCase().includes(q));
  }
  if (state) filtered = filtered.filter(r => r.state === state);
  if (month) filtered = filtered.filter(r => r.purchase_date && (new Date(r.purchase_date).getMonth() + 1) === +month);
  if (year)  filtered = filtered.filter(r => r.purchase_date && new Date(r.purchase_date).getFullYear() === +year);

  purchListPage = 1;
  renderPurchListTable(filtered);
}

// The way in to capitalising a bill (Asset Register, Phase 2). A LINK,
// not a modal: the capitalisation form already exists on assets.html,
// where it belongs with the register's own rules and pickers, and a
// second copy of it here would be a second place for those rules to
// drift. assets.js reads ?capitalise=<id> and opens the form with this
// bill already chosen.
//
// Gated on the ASSET permission, not the purchase one. Someone who can
// see bills is not thereby entitled to file company assets, and an
// employee who cannot reach the register must not be shown a button
// that lands them on a page they will be refused.
//
// Nothing about the bill is changed by following it. Capitalising writes
// an asset and a stock movement; the purchase is left exactly as it is.
function purchCapitaliseBtn(id) {
  const may = typeof canAccess === 'function' ? canAccess('assets', 'create') : true;
  if (!may) return '';
  return '<a class="btn btn-secondary btn-sm btn-icon"'
    + ' href="assets.html?capitalise=' + encodeURIComponent(id) + '"'
    + ' title="Capitalise a line of this bill as a company asset">'
    + '<i class="fas fa-boxes-packing"></i></a>';
}

function renderPurchListTable(data) {
  const tbody = document.getElementById('purchListTableBody');
  const tfoot = document.getElementById('purchListTableTotal');
  if (!tbody) return;

  const start = (purchListPage - 1) * PURCH_LIST_PAGE_SIZE;
  const page  = data.slice(start, start + PURCH_LIST_PAGE_SIZE);

  if (!data.length) {
    // Name the filter that emptied the table — the generic "create one"
    // prompt is wrong advice while a filter is active.
    const stateName = document.getElementById('purchListStateFilter')?.value || '';
    const message = stateName
      ? 'No purchases found for the selected state.'
      : 'No purchases found. Click New Purchase to create one.';
    tbody.innerHTML = `<tr><td colspan="10" class="empty-state"><i class="fas fa-cart-plus table-loading-icon"></i>${message}</td></tr>`;
    if (tfoot) tfoot.innerHTML = '';
    renderPurchListPagination(0, 0, () => {});
    return;
  }
  tbody.innerHTML = page.map((r, i) => {
    const balance = round2(Math.max(0, (+r.total_amount || 0) - (+r.amount_paid || 0)));
    return `
    <tr>
      <td>${start + i + 1}</td>
      <td class="fw-600">${r.purchase_number}</td>
      <td>${formatDate(r.purchase_date)}</td>
      <td>${r.vendor_name}</td>
      <td>${stateCellHtml(r.state)}</td>
      <td class="text-right fw-700 text-primary-dark">₹${formatNum(r.total_amount)}</td>
      <td class="text-right">₹${formatNum(r.amount_paid)}</td>
      <td class="text-right ${balance > 0 ? 'text-danger' : ''}">₹${formatNum(balance)}</td>
      <td><span class="badge ${paymentStatusBadge(r.payment_status)} clickable" onclick="openMarkPurchPaymentModal('${r.id}')" title="Click to record payment">${paymentStatusLabel(r.payment_status)}</span></td>
      <td>
        <div class="action-btns">
          <a class="btn btn-secondary btn-sm btn-icon" href="purchases.html?id=${r.id}" title="Edit"><i class="fas fa-edit"></i></a>
          ${purchCapitaliseBtn(r.id)}
          <button type="button" class="btn btn-danger btn-sm btn-icon" onclick="downloadPurchasePDF('${r.id}')" title="Download PDF"><i class="fas fa-file-pdf"></i></button>
          <button type="button" class="btn btn-secondary btn-sm btn-icon" onclick="printPurchase('${r.id}')" title="Print"><i class="fas fa-print"></i></button>
          <button type="button" class="btn btn-danger btn-sm btn-icon" onclick="deletePurchaseFromList('${r.id}')" title="Delete"><i class="fas fa-trash"></i></button>
        </div>
      </td>
    </tr>`;
  }).join('');

  const total = data.reduce((s, r) => s + (+r.total_amount || 0), 0);
  const totalPaid = data.reduce((s, r) => s + (+r.amount_paid || 0), 0);
  const totalBalance = round2(Math.max(0, total - totalPaid));
  if (tfoot) tfoot.innerHTML = `<tr><td colspan="5" class="fw-700">TOTALS (${data.length} purchases)</td><td class="text-right fw-700">₹${formatNum(total)}</td><td class="text-right fw-700">₹${formatNum(totalPaid)}</td><td class="text-right fw-700">₹${formatNum(totalBalance)}</td><td></td><td></td></tr>`;

  renderPurchListPagination(data.length, purchListPage, (p) => { purchListPage = p; renderPurchListTable(data); });
}

// ── Payment: Record Payment + Payment History ──────
// Mirrors js/invoice-list.js's openMarkPaymentModal/refreshPaymentModal/
// submitReceivePayment/removePayment exactly, calling the same
// (now purchase-aware) js/payments.js helpers with type='purchase'.
let mppTarget = null; // purchase id

// The accounts the business pays FROM — read once, the first time the
// payment dialog is opened, and kept for the rest of the page. ALL of
// them, active or not: the picker below offers only the active ones, while
// Payment History has to be able to name an account that has since been
// deactivated. null means the read failed, which the picker says rather
// than showing an empty list.
let mppBankAccounts = null;
let mppBankAccountsFailed = false;

// One token per payment being recorded, not per click: two clicks on
// Record Payment are one payment and the server files it once (same token,
// same contents = the same payment — see resolveIdempotency() in
// server/src/routes/payments.js). It is cleared after a payment is filed,
// so the NEXT one is filed on its own even if it is for the same amount on
// the same day.
let mppSubmissionToken = null;
function mppToken() {
  if (!mppSubmissionToken) mppSubmissionToken = newPaymentToken();
  return mppSubmissionToken;
}

// Read once per page, and read AGAIN after a failure. A failed read caches
// [], which is truthy, so a `if (mppBankAccounts) return` would have made one
// dropped connection permanent for the life of the page: every later open of
// the dialog would offer "Accounts unavailable" without ever asking again.
// The failure flag is what separates "this tenant has no accounts yet" (cache
// it) from "we could not find out" (ask again next time).
async function ensureMppBankAccounts() {
  if (mppBankAccounts && !mppBankAccountsFailed) return;
  const all = await loadAllBankAccounts();
  mppBankAccountsFailed = (all === null);
  mppBankAccounts = all || [];
}

function mppBankAccountById(id) {
  if (!id) return null;
  return (mppBankAccounts || []).find((a) => a.id === id) || null;
}

// Built as DOM nodes, not markup: a nickname is free text, and a quote in
// one would otherwise break the option it is in.
function fillMppBankSelect(selectedId) {
  const sel = document.getElementById('mppBankAccount');
  if (!sel) return;
  sel.innerHTML = '';
  sel.appendChild(new Option(mppBankAccountsFailed ? 'Accounts unavailable' : '— None —', ''));
  (mppBankAccounts || []).filter((a) => a.is_active !== false)
    .forEach((a) => { sel.appendChild(new Option(bankAccountLabel(a), a.id)); });
  const keep = selectedId && Array.from(sel.options).some((o) => o.value === selectedId);
  sel.value = keep ? selectedId : '';
  onMppMethodChange();
}

// Cash is never paid from an account and the server refuses one on it. A
// bank transfer must name the account it left, and so must a cheque, which
// is drawn ON an account. UPI, card and other may name one or not.
//
// The cheque number and date fields appear only for a cheque, where both are
// required, and are cleared when the method moves away so a half-typed
// cheque cannot be submitted on a cash payment.
function onMppMethodChange() {
  const method = document.getElementById('mppMethod')?.value || 'cash';
  const sel = document.getElementById('mppBankAccount');
  const hint = document.getElementById('mppBankAccountHint');
  const isCheque = method === 'cheque';
  if (sel) {
    sel.disabled = (method === 'cash');
    if (method === 'cash') sel.value = '';
  }
  if (hint) {
    hint.textContent = method === 'cash' ? '(Not used for cash)'
      : (method === 'bank_transfer' || isCheque) ? '(Required)'
      : '(Optional)';
  }
  const wrap = document.getElementById('mppChequeFields');
  if (wrap) wrap.classList.toggle('d-none', !isCheque);
  if (!isCheque) {
    setPurchListValue('mppChequeNumber', '');
    setPurchListValue('mppChequeDate', '');
  }
}

async function openMarkPurchPaymentModal(id) {
  const rec = purchListAllData.find(r => r.id === id);
  if (!rec) return;
  mppTarget = id;
  mppSubmissionToken = null;      // a fresh dialog is a fresh payment
  document.getElementById('mppPurchaseLabel').textContent = rec.purchase_number;
  setPurchListValue('mppAmount', '');
  setPurchListValue('mppMethod', 'cash');
  setPurchListValue('mppDate', toISO(new Date()));
  setPurchListValue('mppReference', '');
  setPurchListValue('mppNote', '');
  setPurchListValue('mppChequeNumber', '');
  setPurchListValue('mppChequeDate', '');
  await ensureMppBankAccounts();
  fillMppBankSelect('');
  document.getElementById('markPurchPaymentModal')?.classList.add('open');
  await refreshPurchPaymentModal();
}

function closeMarkPurchPaymentModal() {
  document.getElementById('markPurchPaymentModal')?.classList.remove('open');
  mppTarget = null;
}

function setPurchListValue(id, v) { const el = document.getElementById(id); if (el) el.value = v; }

async function refreshPurchPaymentModal() {
  if (!mppTarget) return;
  const rec = purchListAllData.find(r => r.id === mppTarget);
  if (!rec) return;

  const history = await loadPaymentsForInvoice('purchase', mppTarget);
  // null means the ledger could not be READ (loadPaymentsForInvoice()),
  // which is not the same as an invoice with no payments yet. Opening the
  // dialog anyway would show "₹0 received" against a possibly part-paid
  // invoice and invite the user to record a payment twice, so it does not
  // open at all — handleApiError() has already said why.
  if (!history) { closeMarkPurchPaymentModal?.(); return; }
  // Cleared money only, the same rule the server applies when it sets
  // amount_paid — see COUNTS_AS_PAID in server/src/utils/chequeStatus.js.
  // Summing every row here would have shown a purchase as fully paid on the
  // strength of a cheque that has not cleared, and invited a second payment
  // the server would then refuse.
  const paidSoFar = round2(history.filter(paymentCountsAsPaid)
    .reduce((s, p) => s + (+p.amount || 0), 0));
  // Written and not yet cleared: not money, but already committed, so it is
  // shown separately rather than folded into either figure.
  const pendingCheques = round2(history
    .filter(p => p.method === 'cheque' && chequeStatusKey(p.cheque_status) === 'pending')
    .reduce((s, p) => s + (+p.amount || 0), 0));
  const outstanding = round2(Math.max(0, (+rec.total_amount || 0) - paidSoFar));

  document.getElementById('mppPurchaseTotal').textContent = '₹' + formatNum(rec.total_amount);
  document.getElementById('mppPaidSoFar').textContent = '₹' + formatNum(paidSoFar);
  document.getElementById('mppOutstanding').textContent = '₹' + formatNum(outstanding);
  const pendEl = document.getElementById('mppPendingCheques');
  if (pendEl) pendEl.textContent = '₹' + formatNum(pendingCheques);
  // The whole row is hidden when there is nothing pending, so an ordinary
  // purchase shows the two figures it always showed and nothing new.
  const pendWrap = document.getElementById('mppPendingWrap');
  if (pendWrap) pendWrap.classList.toggle('d-none', !(pendingCheques > 0));

  const listEl = document.getElementById('mppHistoryList');
  if (listEl) {
    // Removing a payment needs the `delete` action on Payments, which the
    // server checks for by name (routes/payments.js) because POST maps to
    // `create` and this endpoint is a POST only for transport. The button
    // follows the same rule, so an employee granted view+create is not
    // offered an action that could only ever come back refused.
    //
    // canAccess() reads an Admin's null permissions as UNRESTRICTED, so
    // this hides nothing from an Admin. It is a courtesy, not the control:
    // the server refuses the call whether or not the button was drawn.
    const mayRemove = typeof canAccess === 'function' ? canAccess('payments', 'delete') : true;
    // Moving a cheque between Pending, Cleared and Bounced is the account
    // owner's decision, not an employee's: recording a payment says what the
    // business did, clearing a cheque says what the bank did. The server
    // refuses a non-Admin by name; this keeps the control off the screen so
    // it is not offered and then refused.
    const mayClear = typeof isAdminUser === 'function' ? isAdminUser() : true;
    listEl.innerHTML = history.length
      ? history.map(p => renderMppHistoryRow(p, mayRemove, mayClear)).join('')
      : '<p class="text-muted-sm">No payments recorded yet.</p>';
  }
}

function escBinHtml(v) { return (v || '').toString().replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'); }

// One row of the payment history.
//
// A cheque row carries its number, the date written on it, the account it is
// drawn on and its status, because that IS the cheque register — there is no
// second place those facts are kept, and a row reading only "Cheque ₹50,000"
// cannot be told apart from money already in the bank.
//
// A cheque recorded before cheque tracking existed has no number, date or
// status. It renders exactly as it always did, reading as Cleared, and
// nothing about it is invented to fill the gaps.
function renderMppHistoryRow(p, mayRemove, mayClear) {
  const isCheque = p.method === 'cheque';
  const status = chequeStatusKey(p.cheque_status);
  const bits = [
    formatDate(p.payment_date),
    PAYMENT_METHOD_LABELS[p.method] || p.method
  ];
  if (p.bank_account_id) {
    bits.push(escBinHtml(bankAccountLabel(mppBankAccountById(p.bank_account_id)) || 'Bank account'));
  }
  if (isCheque && p.cheque_number) bits.push('Cheque no. ' + escBinHtml(p.cheque_number));
  if (isCheque && p.cheque_date) bits.push('dated ' + formatDate(p.cheque_date));
  if (p.reference_number) bits.push('Ref: ' + escBinHtml(p.reference_number));
  if (p.note) bits.push(escBinHtml(p.note));

  // Offered only where the transition is actually allowed, so the dialog
  // cannot ask for one the server will refuse. Pending may clear or bounce;
  // a cleared cheque may still be returned by the bank; a bounced one is
  // final and is re-presented as a new entry.
  const actions = [];
  if (isCheque && mayClear) {
    if (status === 'pending') {
      actions.push('<button type="button" class="btn btn-success btn-sm purch-cheque-clear"'
        + ' onclick="markChequeStatus(\'' + p.id + '\', \'cleared\')"'
        + ' title="The bank has credited this cheque">Cleared</button>');
    }
    if (status === 'pending' || status === 'cleared') {
      actions.push('<button type="button" class="btn btn-warning btn-sm purch-cheque-bounce"'
        + ' onclick="markChequeStatus(\'' + p.id + '\', \'bounced\')"'
        + ' title="The cheque was returned unpaid">Bounced</button>');
    }
  }
  if (mayRemove) {
    actions.push('<button type="button" class="btn btn-danger btn-sm btn-icon purch-pay-remove"'
      + ' onclick="removePurchPayment(\'' + p.id + '\')"'
      + ' title="Remove this payment"><i class="fas fa-times"></i></button>');
  }

  // A pending or bounced cheque is struck through in the amount column: the
  // figure is real, the money is not here.
  const amountClass = isCheque && status !== 'cleared' ? ' class="text-muted-sm"' : '';
  return `
        <div class="mini-list-row${isCheque ? ' purch-pay-cheque-row' : ''}">
          <span>${bits.join(' &middot; ')}${isCheque
            ? ' <span class="badge ' + chequeStatusBadge(status) + ' purch-cheque-status">'
              + chequeStatusLabel(status) + '</span>'
            : ''}</span>
          <span class="d-flex align-center gap-10">
            <b${amountClass}>₹${formatNum(p.amount)}</b>
            ${actions.join('')}
          </span>
        </div>`;
}

// Clear or bounce a cheque. Admin only — the button is not drawn for anyone
// else, and the server refuses the call regardless.
//
// A bounce takes money off the purchase, so it is confirmed before it is
// sent: the purchase goes back to partial or unpaid and the supplier is owed
// again, which is not something to do on a mis-click.
async function markChequeStatus(paymentId, status) {
  if (!mppTarget) return;
  if (status === 'bounced') {
    const ok = await showConfirm('Mark this cheque bounced? The purchase will go back to '
      + 'showing the amount as outstanding.');
    if (!ok) return;
  }
  const result = await setChequeStatus('purchase', mppTarget, paymentId, status);
  if (!result.ok) { handleApiError(result.error, 'Could not update the cheque'); return; }
  showToast(result.changed === false
    ? 'That cheque is already ' + status + '.'
    : 'Cheque marked ' + status + '.', 'success');
  const user = await getCurrentUser();
  if (user) await loadPurchaseList(user.id);
  await refreshPurchPaymentModal();
}

async function submitPurchPayment() {
  if (!mppTarget) return;
  const user = await getCurrentUser();
  if (!user) return;
  const amount = parseFloat(document.getElementById('mppAmount')?.value);
  const method = document.getElementById('mppMethod')?.value;
  const date = document.getElementById('mppDate')?.value;
  const referenceNumber = document.getElementById('mppReference')?.value;
  const note = document.getElementById('mppNote')?.value;
  // Cash carries no account whatever the picker happens to hold (it is
  // disabled for cash, and the server refuses one anyway); a bank transfer
  // has to name the account it left, which is worth saying here rather
  // than letting the server say it after the dialog has been dismissed.
  const bankAccountId = method === 'cash' ? '' : (document.getElementById('mppBankAccount')?.value || '');
  const chequeNumber = method === 'cheque'
    ? (document.getElementById('mppChequeNumber')?.value || '').trim() : '';
  const chequeDate = method === 'cheque'
    ? (document.getElementById('mppChequeDate')?.value || '') : '';
  if (method === 'cheque') {
    // All three are mandatory, said here so the dialog can point at the
    // field rather than the server saying it after the dialog closes.
    if (!bankAccountId) {
      showToast('Choose the bank account this cheque is drawn on.', 'error');
      document.getElementById('mppBankAccount')?.focus();
      return;
    }
    if (!chequeNumber) {
      showToast('Enter the cheque number.', 'error');
      document.getElementById('mppChequeNumber')?.focus();
      return;
    }
    if (!chequeDate) {
      showToast('Enter the date written on the cheque.', 'error');
      document.getElementById('mppChequeDate')?.focus();
      return;
    }
  }
  if (method === 'bank_transfer' && !bankAccountId) {
    showToast(mppBankAccountsFailed
      ? 'Your bank accounts could not be loaded, so a bank transfer cannot be recorded yet. Try again, or record it as Other.'
      : 'Choose the bank account this transfer was paid from (add one on Bank Accounts).', 'error');
    document.getElementById('mppBankAccount')?.focus();
    return;
  }

  const result = await recordPayment('purchase', mppTarget, user.id, {
    amount, method, date, referenceNumber, note, bankAccountId, chequeNumber, chequeDate,
    clientToken: mppToken()
  });
  if (!result.ok) { handleApiError(result.error, 'Could not record the payment'); return; }

  showToast('Payment recorded.', 'success');
  // A new token from here on. The old one covered THIS payment, so a
  // double-click could not file it twice; the next payment is a different
  // act, even when it is for the same amount on the same day, and must be
  // able to be filed on its own.
  mppSubmissionToken = null;
  setPurchListValue('mppAmount', '');
  setPurchListValue('mppReference', '');
  setPurchListValue('mppNote', '');
  setPurchListValue('mppChequeNumber', '');
  setPurchListValue('mppChequeDate', '');
  await loadPurchaseList(user.id);
  await refreshPurchPaymentModal();
}

async function removePurchPayment(paymentId) {
  if (!mppTarget) return;
  const user = await getCurrentUser();
  if (!user) return;
  const ok = await showConfirm('Remove this payment record? The purchase balance will be recalculated.');
  if (!ok) return;
  const result = await deletePayment(paymentId, 'purchase', mppTarget, user.id);
  if (!result.ok) { handleApiError(result.error, 'Could not remove the payment'); return; }
  showToast('Payment removed.', 'success');
  await loadPurchaseList(user.id);
  await refreshPurchPaymentModal();
}

async function deletePurchaseFromList(id) {
  const ok = await showConfirm('Permanently delete this purchase? Stock added by it will be reversed. This cannot be undone.');
  if (!ok) return;
  await cascadePurchaseItemsDelete('purchase', id); // items + stock reversal first
  const { error } = await _supabase.from('purchases').delete().eq('id', id);
  if (error) { handleApiError(error, 'Could not delete the purchase'); return; }
  showToast('Purchase permanently deleted.', 'success');
  const user = await getCurrentUser();
  if (user) await loadPurchaseList(user.id);
}

// ── PDF and Print ──────────────────────────────────
// Always rendered from what is STORED, never from the row this page is
// holding in memory: the sheet and the database cannot disagree about a
// purchase. Same reasoning as poCurrentRecord() in purchase-order-entry.js.
// A failed read abandons the document rather than printing a purchase with
// fewer lines than it has.
async function purchListFullRecord(id) {
  const rec = await readMaybeOne(
    _supabase.from('purchases').select('*').eq('id', id).single(),
    'Could not open the purchase'
  );
  if (rec === undefined) return null;
  if (!rec) { showToast('That purchase no longer exists.', 'warning'); return null; }

  const itemRead = await readAll([
    _supabase.from('purchase_items').select('*').eq('purchase_id', id)
  ], 'Could not open the purchase');
  if (!itemRead) return null;

  const items = (itemRead[0] || []).slice()
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  return { purchase: rec, items };
}

async function downloadPurchasePDF(id) {
  const rec = await purchListFullRecord(id);
  if (rec) generatePurchasePDF(rec.purchase, rec.items, 'save');
}

async function printPurchase(id) {
  const rec = await purchListFullRecord(id);
  if (rec) generatePurchasePDF(rec.purchase, rec.items, 'print');
}

// Built from real DOM nodes with real listeners.
//
// The previous version wrote the handler into an inline onclick= by
// running Function.toString() over the callback. That silently loses
// everything the callback closed over, because the reconstructed
// function is parsed fresh in global scope -- so clicking page 2 threw
// "data is not defined" and the table never changed. A listener holds an
// actual reference to the function, which is why this works and string
// reconstruction cannot. Same fix as js/pages/invoice-list.js.
function renderPurchListPagination(total, current, onChange) {
  const container = document.getElementById('purchListPagination');
  if (!container) return;
  const pages = Math.ceil(total / PURCH_LIST_PAGE_SIZE);
  container.replaceChildren();                 // drops old nodes and their listeners
  if (pages <= 1) return;

  const button = (label, targetPage, { disabled = false, active = false } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'page-btn' + (active ? ' active' : '');
    b.textContent = label;
    b.disabled = disabled;
    if (active) b.setAttribute('aria-current', 'page');
    b.addEventListener('click', () => onChange(targetPage));
    return b;
  };

  container.appendChild(button('‹', current - 1, { disabled: current === 1 }));
  for (let i = 1; i <= pages; i++) {
    container.appendChild(button(String(i), i, { active: i === current }));
  }
  container.appendChild(button('›', current + 1, { disabled: current === pages }));
}
