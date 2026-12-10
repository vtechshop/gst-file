// =============================================
// Payment History — itemized ledger behind an invoice's
// payment_status/amount_paid summary fields. Every actual payment
// received is its own row in `payments`; the invoice's summary fields
// are recomputed from this ledger every time a payment is recorded or
// removed, so they can never drift out of sync with the real history.
// =============================================

const PAYMENT_METHOD_LABELS = {
  cash: 'Cash', upi: 'UPI', bank_transfer: 'Bank Transfer',
  cheque: 'Cheque', card: 'Card', other: 'Other'
};

// The three payment states, named and coloured in ONE place so every list
// and ledger reads the same. Previously each page uppercased the raw
// column value, which rendered the middle state as "PARTIAL" while the
// entry forms called it "Partially Paid" — same state, two names.
// paymentStatusLabel() also normalises a missing/unknown value to
// 'unpaid', which every caller was already doing inline.
const PAYMENT_STATUS_LABELS = { unpaid: 'UNPAID', partial: 'PARTIALLY PAID', paid: 'PAID' };

// A cheque's own three states, named and coloured in ONE place for the same
// reason the three above are. A cheque is a promise until it clears, so the
// ledger has to say which of the three it is on every cheque row — a row
// showing only "Cheque ₹50,000" cannot be told apart from money in the bank.
//
// NULL is not a fourth state. It is every non-cheque payment, and every
// cheque recorded before cheque tracking existed; those have always counted
// as paid, so they read as Cleared and nothing about them is rewritten.
const CHEQUE_STATUS_LABELS = { pending: 'PENDING', cleared: 'CLEARED', bounced: 'BOUNCED' };
const CHEQUE_STATUS_BADGES = { pending: 'badge-orange', cleared: 'badge-green', bounced: 'badge-red' };

function chequeStatusKey(status) {
  return CHEQUE_STATUS_LABELS[status] ? status : 'cleared';
}
function chequeStatusLabel(status) { return CHEQUE_STATUS_LABELS[chequeStatusKey(status)]; }
function chequeStatusBadge(status) { return CHEQUE_STATUS_BADGES[chequeStatusKey(status)]; }

// Only a cleared cheque is money. Mirrors COUNTS_AS_PAID in
// server/src/utils/chequeStatus.js — the server is the authority, this is so
// the browser can show the same arithmetic without a round trip.
function paymentCountsAsPaid(p) {
  return !p || p.method !== 'cheque' || chequeStatusKey(p.cheque_status) === 'cleared';
}
const PAYMENT_STATUS_BADGES = { unpaid: 'badge-red', partial: 'badge-orange', paid: 'badge-green' };

function paymentStatusKey(status) {
  return PAYMENT_STATUS_LABELS[status] ? status : 'unpaid';
}
function paymentStatusLabel(status) { return PAYMENT_STATUS_LABELS[paymentStatusKey(status)]; }
function paymentStatusBadge(status) { return PAYMENT_STATUS_BADGES[paymentStatusKey(status)]; }

// ── Before-Save payment preview (display only) ───────
// Shared by Invoice Entry and Purchase Entry so the two can't drift:
// both show Grand Total / amount / Remaining Balance and a status
// preview that updates while the user types, instead of the outcome
// only becoming visible after the record lands in its list page.
//
// This is strictly a mirror of what Save will do. It is NOT a second
// source of truth and changes no payment behaviour: the total comes
// from the page's own rollup function (the same one filling its Grand
// Total box), and the derivation below duplicates what both save
// handlers already do — 'paid' records the full total, 'partial'
// records the typed amount, 'unpaid' records nothing. Nothing here
// touches the payments ledger; that stays entirely server-side in
// server/routes/payments.js.

// Pure: no DOM, no page-specific naming. Everything the preview and its
// validation need, derived from three inputs.
function computePaymentPreview(total, status, typedAmount) {
  total = +total || 0;
  const received = status === 'paid'    ? total
                 : status === 'partial' ? (parseFloat(typedAmount) || 0)
                 : 0;
  // Same half-paisa tolerance the server uses when deciding paid vs
  // partial (see recomputeAndApply() in server/routes/payments.js), so a
  // full payment can't preview as a ₹0.00 balance that still reads
  // "Partially Paid" because of a rounding artefact.
  const settled = received + 0.005 >= total && total > 0;
  const over    = received > total + 0.005;
  return {
    total, received, over,
    balance: round2(Math.max(0, total - received)),
    state: over ? 'over' : received <= 0 ? 'unpaid' : settled ? 'paid' : 'partial'
  };
}

// Same badge vocabulary Invoice List / Purchase List already use for the
// real (post-save) status, so the preview reads as the same thing.
const PAYMENT_PREVIEW_BADGE = { unpaid: 'badge-red', partial: 'badge-orange', paid: 'badge-green', over: 'badge-red' };
const PAYMENT_PREVIEW_LABEL = { unpaid: 'Unpaid', partial: 'Partially Paid', paid: 'Paid', over: 'Invalid Amount' };

// `cfg` is the per-page element map — see INVOICE_PAYMENT_PREVIEW in
// js/invoice-entry.js and PURCHASE_PAYMENT_PREVIEW in js/purchase-entry.js.
// cfg.getTotal() is what keeps this generic: each page hands back its own
// rollup total rather than this file knowing either page's item model.
function paymentPreviewValues(cfg, grandTotal) {
  // The page's rollup function calls the renderer on every item change and
  // passes its already-computed total in, so we don't call back into it and
  // recurse. When the payment inputs fire instead, no argument arrives and
  // we ask for the total on demand. Guarded on typeof number so an Event
  // object (if ever wired as a listener rather than an inline handler) is
  // ignored rather than treated as a total.
  const total = typeof grandTotal === 'number' ? grandTotal : cfg.getTotal();
  // A page that records SEVERAL payment entries at once has no status
  // dropdown and no single amount field — a status that can disagree with
  // the entries beneath it is a second source of truth. It hands back the
  // sum of its entries instead, and the status is derived from that:
  // nothing is unpaid, part of the total is partial, the whole total is
  // paid. 'partial' is passed because it is the branch that reads the
  // amount; computePaymentPreview() decides the state from the figure, not
  // from this argument. See PURCHASE_PAYMENT_PREVIEW in js/purchase-entry.js.
  if (typeof cfg.getEntered === 'function') {
    return computePaymentPreview(total, 'partial', cfg.getEntered());
  }
  const status = document.getElementById(cfg.statusField)?.value || 'unpaid';
  const typed  = document.getElementById(cfg.amountField)?.value || '';
  return computePaymentPreview(total, status, typed);
}

function renderPaymentPreview(cfg, grandTotal) {
  if (!document.getElementById(cfg.box)) return; // page has no preview block
  const { total, received, balance, over, state } = paymentPreviewValues(cfg, grandTotal);

  const money = (id, v) => { const el = document.getElementById(id); if (el) el.value = '₹' + formatNum(v); };
  money(cfg.total, total);
  money(cfg.received, received);
  // An over-payment has no meaningful remaining balance — showing ₹0.00
  // would read as "settled", the opposite of the error being raised.
  const balEl = document.getElementById(cfg.balance);
  if (balEl) balEl.value = over ? '—' : '₹' + formatNum(balance);

  const statusEl = document.getElementById(cfg.status);
  if (statusEl) statusEl.innerHTML = `<span class="badge ${PAYMENT_PREVIEW_BADGE[state]}">${PAYMENT_PREVIEW_LABEL[state]}</span>`;

  // Inline error that doesn't block typing: the field keeps whatever was
  // entered (so it can be corrected rather than silently rewritten) and
  // Save refuses it — see validatePaymentPreviewAmount() below.
  const errEl = document.getElementById(cfg.error);
  if (errEl) {
    errEl.classList.toggle('d-none', !over);
    errEl.textContent = over
      ? `${cfg.amountLabel} (₹${formatNum(received)}) is more than the Grand Total (₹${formatNum(total)}). Enter ₹${formatNum(total)} or less.`
      : '';
  }
}

// Blocking check for Save. Only the 'partial' path can over-pay — 'paid'
// is defined as exactly the total and 'unpaid' records nothing — so this
// deliberately does not object to a blank/zero amount: leaving it empty
// already means "record no payment", and that behaviour is unchanged.
// The server enforces this too (routes/payments.js checks the amount
// against the ledger sum); catching it here just avoids saving the record
// and then failing its payment.
function validatePaymentPreviewAmount(cfg) {
  // An entries page (cfg.getEntered) has no status to read, and every one
  // of its entries is an amount someone typed — so it is always checked.
  if (typeof cfg.getEntered !== 'function'
      && (document.getElementById(cfg.statusField)?.value || 'unpaid') !== 'partial') return true;
  const { over, total } = paymentPreviewValues(cfg);
  if (!over) return true;
  renderPaymentPreview(cfg);
  showToast(`${cfg.amountLabel} cannot be more than the Grand Total (₹${formatNum(total)}).`, 'error');
  document.getElementById(cfg.amountField)?.focus();
  return false;
}

// Returns null — not an empty list — when the ledger could not be read.
// An empty payment history reads as "nothing has been paid yet", and
// someone looking at that is liable to record a payment that is already
// on the invoice. The caller must show "could not be loaded" instead.
async function loadPaymentsForInvoice(type, invoiceId) {
  const rows = await readAll([
    _supabase.from('payments').select('*').eq('invoice_id', invoiceId).eq('invoice_type', type)
  ], 'Could not load the payment history');
  if (!rows) return null;
  return rows[0].sort((a, b) => (b.payment_date || '').localeCompare(a.payment_date || '') || (b.created_at || '').localeCompare(a.created_at || ''));
}

// Recording/removing a payment writes both the payments ledger AND the
// invoice header's cached payment_status/amount_paid — server/routes/
// payments.js wraps both in one Postgres transaction (see the comment
// there) so they can never drift apart the way two separate client-side
// calls could if the second one failed after the first succeeded.
async function recordPayment(type, invoiceId, userId, { amount, method, date, referenceNumber, note, bankAccountId, clientToken, chequeNumber, chequeDate }) {
  amount = +amount || 0;
  // Shaped like a rejected request (status 400) even though it never
  // leaves the browser, so that EVERY failure out of this function can be
  // reported the same way — `handleApiError(result.error, …)` with no
  // caller having to special-case the one that was caught locally.
  if (amount <= 0) {
    const reason = 'Enter an amount greater than zero.';
    return { ok: false, reason, error: { message: reason, status: 400, code: 'invalid_amount' } };
  }
  try {
    const summary = await apiFetch(`/payments/${type}/${invoiceId}/record`, {
      method: 'POST',
      body: JSON.stringify({
        amount, method: method || 'cash', date: date || toISO(new Date()),
        reference_number: referenceNumber || '', note: note || '',
        // Omitted rather than sent as null when absent, so a caller that
        // knows nothing about bank accounts sends exactly the body it
        // always sent, and the server's cash rule is not tripped by a
        // key that is present but empty.
        ...(bankAccountId ? { bank_account_id: bankAccountId } : {}),
        // Same rule as bank_account_id: sent only when there is one, so a
        // caller that knows nothing about cheques sends the body it always
        // sent, and the server's "cheque fields belong to a cheque payment"
        // rule is not tripped by keys that are present but empty.
        ...(chequeNumber ? { cheque_number: chequeNumber } : {}),
        ...(chequeDate ? { cheque_date: chequeDate } : {}),
        ...(clientToken ? { client_token: clientToken } : {})
      })
    });
    return { ok: true, ...summary };
  } catch (error) {
    // `error` is carried alongside `reason` so callers can report this
    // through handleApiError() and get the status-aware treatment (an
    // expired session, a 429, a 500 with a log reference) instead of a
    // bare message string that has already thrown the status away.
    // `reason` is kept for the callers that render into an inline panel.
    return { ok: false, reason: error.message, error };
  }
}

async function deletePayment(paymentId, type, invoiceId, userId) {
  try {
    const summary = await apiFetch(`/payments/${type}/${invoiceId}/${paymentId}/delete`, { method: 'POST' });
    return { ok: true, ...summary };
  } catch (error) {
    return { ok: false, reason: error.message, error };
  }
}

// Outstanding balance per customer, across both B2B and B2C invoices —
// matched by customer_name, the same identity key already used
// elsewhere (Top Customers, Customer-wise Report) since B2C invoices
// now carry a real customer_name too. Sales Returns reduce what a
// customer owes (goods came back), so each customer's return total is
// netted off their outstanding balance here — this reads sales_returns
// only and never touches the invoice rows themselves.
async function loadCustomerOutstandingSummary(userId) {
  // null, not a partial summary. Losing the sales_returns read alone
  // would OVERSTATE what every customer owes, and losing an invoice table
  // would understate it; neither is safe to put in front of someone
  // chasing payments.
  const rows = await readAll([
    _supabase.from('b2b_invoices').select('customer_name,total_amount,amount_paid,payment_status').eq('user_id', userId),
    _supabase.from('b2c_invoices').select('customer_name,total_amount,amount_paid,payment_status').eq('user_id', userId),
    _supabase.from('sales_returns').select('customer_name,total_amount').eq('user_id', userId)
  ], 'Could not load the customer outstanding summary');
  if (!rows) return null;
  const [b2b, b2c, srData] = rows;
  const all = [...b2b, ...b2c].filter(r => r.customer_name);
  const byCustomer = {};
  all.forEach(r => {
    const key = r.customer_name;
    if (!byCustomer[key]) byCustomer[key] = { name: key, invoiceCount: 0, totalBilled: 0, totalPaid: 0, totalReturned: 0, outstanding: 0 };
    const bal = Math.max(0, (+r.total_amount || 0) - (+r.amount_paid || 0));
    byCustomer[key].invoiceCount += 1;
    byCustomer[key].totalBilled += (+r.total_amount || 0);
    byCustomer[key].totalPaid += (+r.amount_paid || 0);
    byCustomer[key].outstanding += bal;
  });
  (srData || []).filter(r => r.customer_name && byCustomer[r.customer_name]).forEach(r => {
    byCustomer[r.customer_name].totalReturned += (+r.total_amount || 0);
  });
  Object.values(byCustomer).forEach(c => {
    c.outstanding = Math.max(0, c.outstanding - c.totalReturned);
  });
  return Object.values(byCustomer).sort((a, b) => b.outstanding - a.outstanding);
}

// Outstanding balance per vendor, across `purchases` — same shape as
// loadCustomerOutstandingSummary() above, matched by vendor_name. No
// returns-netting: Purchase Returns don't carry payment tracking (out
// of scope — a return reduces what's owed to the vendor on the next
// purchase, it isn't itself a payable).
async function loadVendorOutstandingSummary(userId) {
  // null, not an empty summary — the same reasoning as
  // loadCustomerOutstandingSummary() above: a vendor page showing nothing
  // outstanding is a statement about the business, not about a request
  // that failed.
  const rows = await readAll([
    _supabase.from('purchases').select('vendor_name,total_amount,amount_paid,payment_status').eq('user_id', userId)
  ], 'Could not load the vendor outstanding summary');
  if (!rows) return null;
  const data = rows[0];
  const byVendor = {};
  (data || []).filter(r => r.vendor_name).forEach(r => {
    const key = r.vendor_name;
    if (!byVendor[key]) byVendor[key] = { name: key, purchaseCount: 0, totalBilled: 0, totalPaid: 0, outstanding: 0 };
    const bal = Math.max(0, (+r.total_amount || 0) - (+r.amount_paid || 0));
    byVendor[key].purchaseCount += 1;
    byVendor[key].totalBilled += (+r.total_amount || 0);
    byVendor[key].totalPaid += (+r.amount_paid || 0);
    byVendor[key].outstanding += bal;
  });
  return Object.values(byVendor).sort((a, b) => b.outstanding - a.outstanding);
}


// ---- Bank accounts, and recording several payments as one act ----------
//
// A purchase is often settled from more than one place at once: cash out of
// the drawer, the rest by transfer, sometimes split across two accounts.
// Those are one act, not three, and recordManyPayments() files them as one:
// the server writes every entry or none of it.

// The accounts the business pays FROM. Not profiles.bank_* , which is the
// account printed on an invoice so a customer can pay US.
//
// Every account, active or not. A payment that already names a deactivated
// account still has to be readable in history, so a page showing history
// reads them all and leaves the filtering to its picker.
//
// null means the read FAILED, which is not the same as "you have no
// accounts" — see the callers, which say so rather than offering an empty
// list that reads as "set one up".

// Bank accounts live in the admin-only settings module, so a signed-in
// employee is REFUSED this read by design. That refusal arrives while they
// are opening New Purchase or the payment dialog — pages that are not about
// bank accounts at all — and a toast there would read as a fault on the page
// in front of them. It is recorded in the console and nowhere else; the
// picker renders "Accounts unavailable" and every method but bank transfer
// still works. Any OTHER failure is a real fault and is reported normally.
function isBankAccessDenied(error) {
  const code = (error && error.code) || '';
  return (Number(error && error.status) || 0) === 403
    && (code === 'admin_only' || code === 'permission_denied');
}

async function loadAllBankAccounts() {
  let res;
  try {
    res = await _supabase.from('bank_accounts').select('*');
  } catch (error) {
    handleApiError(error, 'Could not load your bank accounts');
    return null;
  }
  if (res && res.error) {
    if (isBankAccessDenied(res.error)) {
      console.warn('[payments] bank accounts are not readable for this user:', res.error.code);
      return null;
    }
    handleApiError(res.error, 'Could not load your bank accounts');
    return null;
  }
  const rows = (res && res.data) || [];
  return rows.slice().sort((a, b) => (a.nickname || '').localeCompare(b.nickname || ''));
}

// What a picker offers: active accounts only. Deactivating an account takes
// it out of the choices, never out of the history.
async function loadActiveBankAccounts() {
  const all = await loadAllBankAccounts();
  if (!all) return null;
  return all.filter((a) => a.is_active !== false);
}

// Last four digits only. A full account number has no business being on a
// list that anyone walking past a screen can read; the full value stays in
// the database, where a ledger needs it.
function maskAccountNumber(number) {
  const digits = String(number || '').replace(/\s+/g, '');
  if (digits.length <= 4) return digits ? '••' + digits : '';
  return '••' + digits.slice(-4);
}

// How an account reads in a picker or a history row.
function bankAccountLabel(account) {
  if (!account) return '';
  const masked = maskAccountNumber(account.account_number);
  return account.nickname + (masked ? ' (' + masked + ')' : '')
    + (account.is_active === false ? ' — inactive' : '');
}

// One token per submission, generated once and reused if the request has to
// be retried. That is the whole point: the server treats a repeat of the
// same token with the same contents as the SAME payment and files nothing
// twice, and a repeat carrying different contents as a mistake worth
// refusing. randomUUID() needs a secure context, which every page here is;
// the fallback keeps an old browser working rather than silently dropping
// the protection.
function newPaymentToken() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (window.crypto && window.crypto.getRandomValues)
      ? window.crypto.getRandomValues(new Uint8Array(1))[0] % 16
      : Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

// Records a whole submission. `entries` is a list of
// { amount, method, date, bankAccountId, referenceNumber, note }.
//
// Returns the same shape recordPayment() does, so callers report failures
// through handleApiError() identically. On success the server's summary
// carries entries_recorded, and idempotent_replay when the submission had
// already been filed and nothing new was written.
// Move a cheque to Cleared or Bounced. Admin only, enforced by the server;
// the caller hides the control for everyone else so it is not offered and
// then refused.
//
// Goes through the bespoke endpoint rather than a generic PATCH because
// clearing a cheque changes what the document is owed: the server takes the
// header lock and recomputes payment_status/amount_paid in the same
// transaction, which a column update would not.
async function setChequeStatus(type, invoiceId, paymentId, status) {
  try {
    const summary = await apiFetch(`/payments/${type}/${invoiceId}/${paymentId}/cheque-status`, {
      method: 'POST',
      body: JSON.stringify({ status })
    });
    return { ok: true, ...summary };
  } catch (error) {
    return { ok: false, reason: error && error.message, error };
  }
}

async function recordManyPayments(type, invoiceId, entries, clientToken) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) {
    const reason = 'Add at least one payment.';
    return { ok: false, reason, error: { message: reason, status: 400, code: 'no_entries' } };
  }
  for (let i = 0; i < list.length; i++) {
    if (!(+list[i].amount > 0)) {
      const reason = 'Enter an amount greater than zero (payment ' + (i + 1) + ').';
      return { ok: false, reason, error: { message: reason, status: 400, code: 'invalid_amount' } };
    }
  }
  try {
    const summary = await apiFetch(`/payments/${type}/${invoiceId}/record-many`, {
      method: 'POST',
      body: JSON.stringify({
        client_token: clientToken || newPaymentToken(),
        entries: list.map((e) => ({
          amount: +e.amount,
          method: e.method || 'cash',
          date: e.date || toISO(new Date()),
          reference_number: e.referenceNumber || '',
          note: e.note || '',
          ...(e.bankAccountId ? { bank_account_id: e.bankAccountId } : {}),
          ...(e.chequeNumber ? { cheque_number: e.chequeNumber } : {}),
          ...(e.chequeDate ? { cheque_date: e.chequeDate } : {})
        }))
      })
    });
    return { ok: true, ...summary };
  } catch (error) {
    return { ok: false, reason: error.message, error };
  }
}

// ══════════════════════════════════════════════════════════════════════
//  Bank account picker + quick-add, shared by every payment screen
// ══════════════════════════════════════════════════════════════════════
//
// bank_accounts holds OUR accounts, and bank_account_id on a payment says
// which of them the money moved through — in either direction. On a
// purchase that is the account it was paid FROM; on a sales invoice it is
// the account it was received INTO, and for a cheque a customer hands over
// it is the account the cheque was deposited into. Same column, same
// reconciliation question: when this shows up on a statement, which
// statement is it?
//
// The markup is built here rather than copied into each page's HTML, so a
// screen gets the whole thing by calling openBankQuickAdd().
const BANK_IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

// Fills any <select> with the active accounts, keeping its current choice
// if that account is still on offer. Built as DOM nodes, not markup: a
// nickname is free text and a quote or a < in one would break the control.
function fillBankAccountSelect(sel, accounts, failed, selectedId) {
  if (!sel) return;
  const keep = selectedId !== undefined ? selectedId : sel.value;
  sel.innerHTML = '';
  sel.appendChild(new Option(failed ? 'Accounts unavailable' : '— None —', ''));
  (accounts || []).forEach((a) => sel.appendChild(new Option(bankAccountLabel(a), a.id)));
  sel.value = Array.from(sel.options).some((o) => o.value === keep) ? keep : '';
}

let _bankQuickAddOnSaved = null;
let _bankQuickAddRows = [];

// `onSaved` is called with the newly created account (or null on an edit)
// once the ledger has it, so the caller can refill its pickers and select
// what was just added.
// Creating or editing an account is adminOnly on the server: the settings
// module owns /bank_accounts, and an employee with Payments is granted GET
// and nothing else. So the link is drawn only for an owner — offering it to
// an employee would promise a form whose Save could only 403.
//
// One function rather than the same four lines on each payment screen: a
// permission check copied per page is a permission check that gets missed
// on the page added next.
function initManageBankLink(linkId) {
  const link = document.getElementById(linkId);
  if (!link) return;
  const isAdmin = typeof isAdminUser === 'function' ? isAdminUser() : true;
  link.classList.toggle('d-none', !isAdmin);
}

function openBankQuickAdd(onSaved) {
  const isAdmin = typeof isAdminUser === 'function' ? isAdminUser() : true;
  if (!isAdmin) {
    showToast('Only an account owner can add or edit bank accounts.', 'warning');
    return;
  }
  _bankQuickAddOnSaved = onSaved || null;
  _buildBankQuickAddModal();
  document.getElementById('bankQuickAddModal')?.classList.add('open');
  resetBankQuickAddForm();
  renderBankQuickAddList();
  document.getElementById('bqNickname')?.focus();
}

function closeBankQuickAdd() {
  document.getElementById('bankQuickAddModal')?.classList.remove('open');
}

function _buildBankQuickAddModal() {
  if (document.getElementById('bankQuickAddModal')) return;
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay';
  wrap.id = 'bankQuickAddModal';
  // No field for a password, PIN, OTP or UPI PIN, and there must never be
  // one. Recording which account money moved through is bookkeeping;
  // holding the credentials to move it is not.
  wrap.innerHTML = `
  <div class="modal">
    <div class="modal-header">
      <span class="modal-title"><i class="fas fa-university"></i> Manage Bank Accounts</span>
      <button type="button" class="modal-close" onclick="closeBankQuickAdd()" aria-label="Close"><i class="fas fa-times"></i></button>
    </div>
    <div class="modal-body">
      <div id="bqList" class="mb-20"><p class="text-muted-sm">Loading&hellip;</p></div>
      <div class="section-title mb-14" id="bqFormTitle">Add Bank Account</div>
      <div class="form-grid cols-2 mb-16">
        <div class="form-group">
          <label for="bqNickname">Nickname <span class="text-required">*</span></label>
          <input type="text" id="bqNickname" class="form-control" placeholder="e.g. SBI Current" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="bqBankName">Bank Name <span class="text-required">*</span></label>
          <input type="text" id="bqBankName" class="form-control" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="bqHolder">Account Holder <span class="text-required">*</span></label>
          <input type="text" id="bqHolder" class="form-control" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="bqNumber">Account Number <span class="text-required">*</span></label>
          <input type="text" id="bqNumber" class="form-control" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="bqIfsc">IFSC <span class="fs-11 text-muted-sm">(Optional)</span></label>
          <input type="text" id="bqIfsc" class="form-control" oninput="onBankQuickAddIfscInput(this)" autocomplete="off">
          <p class="fs-11 text-muted-sm" id="bqIfscNote"></p>
        </div>
        <div class="form-group">
          <label for="bqBranch">Branch <span class="fs-11 text-muted-sm">(Optional)</span></label>
          <input type="text" id="bqBranch" class="form-control" autocomplete="off">
        </div>
      </div>
      <div class="btn-group">
        <button type="button" class="btn btn-primary" id="bqSaveBtn" onclick="saveBankQuickAdd()"><i class="fas fa-save"></i> Save Account</button>
        <button type="button" class="btn btn-secondary" onclick="resetBankQuickAddForm()"><i class="fas fa-undo"></i> Clear</button>
      </div>
      <p class="text-muted-sm fs-12 mt-12">
        To deactivate or delete an account, open the full
        <a href="bank-accounts.html">Bank Accounts</a> page.
      </p>
    </div>
  </div>`;
  document.body.appendChild(wrap);
}

async function renderBankQuickAddList() {
  const list = document.getElementById('bqList');
  if (!list) return;
  // Said before the read, not after: loadAllBankAccounts() is a round trip
  // and an empty box for the length of it reads as "you have no accounts".
  list.innerHTML = '<p class="text-muted-sm">Loading&hellip;</p>';
  const rows = await loadAllBankAccounts();
  if (rows === null) {
    list.innerHTML = '<p class="text-danger fs-12">Could not load your bank accounts. Check the connection and reopen this window.</p>';
    _bankQuickAddRows = [];
    return;
  }
  _bankQuickAddRows = rows;
  if (!rows.length) {
    list.innerHTML = '<p class="text-muted-sm">No bank accounts yet. Add the first one below — a bank transfer or cheque cannot be recorded without one.</p>';
    return;
  }
  list.innerHTML = rows.map((r) => `
      <div class="mini-list-row">
        <span${r.is_active === false ? ' class="text-muted-sm"' : ''}>
          <b>${escItemHtml(r.nickname)}</b> &middot; ${escItemHtml(r.bank_name)}
          &middot; ${escItemHtml(maskAccountNumber(r.account_number))}${r.is_active === false ? ' &middot; inactive' : ''}
        </span>
        <a href="javascript:void(0)" class="fs-11" onclick="editBankQuickAdd('${escItemHtml(r.id)}')">Edit</a>
      </div>`).join('');
}

function onBankQuickAddIfscInput(el) {
  el.value = el.value.toUpperCase();
  const note = document.getElementById('bqIfscNote');
  if (!note) return;
  const v = el.value.trim();
  if (!v) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; return; }
  const ok = BANK_IFSC_RE.test(v);
  note.textContent = ok ? '✓ Format looks right' : 'Expected 4 letters, a 0, then 6 more (e.g. SBIN0001234)';
  note.className = ok ? 'fs-11 text-muted-sm' : 'fs-11 text-danger';
}

let _bankQuickAddEditId = null;

function editBankQuickAdd(id) {
  const row = _bankQuickAddRows.find((r) => r.id === id);
  if (!row) return;
  _bankQuickAddEditId = id;
  const set = (k, v) => { const el = document.getElementById(k); if (el) el.value = v || ''; };
  set('bqNickname', row.nickname); set('bqBankName', row.bank_name);
  set('bqHolder', row.account_holder); set('bqNumber', row.account_number);
  set('bqIfsc', row.ifsc); set('bqBranch', row.branch);
  const t = document.getElementById('bqFormTitle'); if (t) t.textContent = 'Edit Bank Account';
  const b = document.getElementById('bqSaveBtn'); if (b) b.innerHTML = '<i class="fas fa-save"></i> Update Account';
  document.getElementById('bqNickname')?.focus();
}

function resetBankQuickAddForm() {
  ['bqNickname', 'bqBankName', 'bqHolder', 'bqNumber', 'bqIfsc', 'bqBranch']
    .forEach((k) => { const el = document.getElementById(k); if (el) el.value = ''; });
  const note = document.getElementById('bqIfscNote');
  if (note) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; }
  _bankQuickAddEditId = null;
  const t = document.getElementById('bqFormTitle'); if (t) t.textContent = 'Add Bank Account';
  const b = document.getElementById('bqSaveBtn'); if (b) b.innerHTML = '<i class="fas fa-save"></i> Save Account';
}

// Spaces and dashes out, everything else as typed — the same rule
// bank-accounts.html uses, or the duplicate checks below would not bite on
// the same account entered with spaces.
function normaliseBankAccountNumber(v) { return String(v || '').replace(/[\s-]+/g, ''); }

async function saveBankQuickAdd() {
  const user = await getCurrentUser();
  if (!user) return;
  const val = (k) => document.getElementById(k)?.value?.trim() || '';
  const nickname = val('bqNickname');
  const bankName = val('bqBankName');
  const holder = val('bqHolder');
  const number = normaliseBankAccountNumber(val('bqNumber'));
  const ifsc = val('bqIfsc').toUpperCase();
  const branch = val('bqBranch');

  if (!nickname) { showToast('Give the account a nickname — it is what the payment pickers show.', 'error'); document.getElementById('bqNickname')?.focus(); return; }
  if (!bankName) { showToast('Bank name is required.', 'error'); document.getElementById('bqBankName')?.focus(); return; }
  if (!holder) { showToast('Account holder is required.', 'error'); document.getElementById('bqHolder')?.focus(); return; }
  if (!number) { showToast('Account number is required.', 'error'); document.getElementById('bqNumber')?.focus(); return; }
  if (ifsc && !BANK_IFSC_RE.test(ifsc)) {
    showToast('That IFSC is not in the expected format — correct it (or clear it) before saving.', 'error');
    document.getElementById('bqIfsc')?.focus(); return;
  }

  // The database refuses a duplicate nickname outright. Checking here names
  // the account it clashes with, which the constraint error cannot.
  const key = nickname.toLowerCase();
  const clash = _bankQuickAddRows.find((r) => r.id !== _bankQuickAddEditId && (r.nickname || '').trim().toLowerCase() === key);
  if (clash) { showToast('You already have an account nicknamed "' + clash.nickname + '". Pick another nickname.', 'warning'); return; }
  const same = _bankQuickAddRows.find((r) => r.id !== _bankQuickAddEditId && normaliseBankAccountNumber(r.account_number) === number);
  if (same) { showToast('Account number already saved as "' + same.nickname + '". Edit that one instead of adding it twice.', 'warning'); return; }

  const payload = {
    user_id: user.id, nickname, bank_name: bankName, account_holder: holder,
    account_number: number, ifsc, branch
  };
  const wasEdit = !!_bankQuickAddEditId;
  const known = _bankQuickAddRows.map((r) => r.id);
  let error;
  if (wasEdit) ({ error } = await _supabase.from('bank_accounts').update(payload).eq('id', _bankQuickAddEditId));
  else ({ error } = await _supabase.from('bank_accounts').insert({ ...payload, is_active: true }));
  if (error) { handleApiError(error, 'Could not save the bank account'); return; }

  showToast(wasEdit ? 'Bank account updated!' : 'Bank account saved!');
  resetBankQuickAddForm();
  await renderBankQuickAddList();
  const added = wasEdit ? null : _bankQuickAddRows.find((r) => !known.includes(r.id));
  if (typeof _bankQuickAddOnSaved === 'function') await _bankQuickAddOnSaved(added);
}
