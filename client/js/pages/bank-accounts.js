// =============================================
// Bank Accounts (bank-accounts.html) — the accounts the business pays
// suppliers FROM, so a payment can say which account the money left.
//
// NOT the account printed on an invoice so a customer can pay US: that is
// profiles.bank_name/bank_account/bank_ifsc, edited in Business Profile,
// and nothing here touches it.
//
// There is no field on this page, and no column in `bank_accounts`, for an
// internet-banking password, a PIN, an OTP or a UPI PIN, and there must
// never be one. Recording which account money left is bookkeeping; holding
// the credentials to move it is not something this system has any business
// doing.
//
// Deactivating, not deleting, is how an account that is no longer used goes
// away: the payments that name it have to keep naming it. The foreign key
// is ON DELETE RESTRICT for exactly that reason, and deleteBankAccount()
// below checks the ledger first so the refusal says why.
// =============================================
let bankEditId = null;
let bankAllData = [];

async function initBankAccounts() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  loadUserProfile(user.id);
  setupBankSearch();
  await loadBankAccountsList(user.id);
}

// 4 letters, a 0, then 6 more — the Reserve Bank's format. Checked offline
// and only when something was typed: a blank IFSC is allowed (a payment
// does not need one to be recorded), a wrong one is worth saying so before
// it is filed against twenty payments.
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
function ifscLooksValid(v) { return IFSC_RE.test(String(v || '').trim().toUpperCase()); }

function onBankIfscInput(el) {
  el.value = el.value.toUpperCase();
  const note = document.getElementById('bankIfscNote');
  if (!note) return;
  const v = el.value.trim();
  if (!v) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; return; }
  const ok = ifscLooksValid(v);
  note.textContent = ok ? '✓ Format looks right' : 'Expected 4 letters, a 0, then 6 more (e.g. SBIN0001234)';
  note.className = ok ? 'fs-11 text-muted-sm' : 'fs-11 text-danger';
}

function bankFieldValue(id) { return document.getElementById(id)?.value?.trim() || ''; }

// Spaces out, everything else as typed. A bank account number is not always
// digits only, so it is not reduced to them — only the separators people
// read it back with are dropped, so the same account entered twice does not
// read as two.
function normaliseAccountNumber(v) { return String(v || '').replace(/[\s-]+/g, ''); }

async function saveBankAccount() {
  const user = await getCurrentUser();
  if (!user) return;

  const nickname = bankFieldValue('bankNickname');
  const bankName = bankFieldValue('bankName');
  const holder = bankFieldValue('bankHolder');
  const number = normaliseAccountNumber(bankFieldValue('bankNumber'));
  const ifsc = bankFieldValue('bankIfsc').toUpperCase();
  const branch = bankFieldValue('bankBranch');
  const isActive = (document.getElementById('bankActive')?.value || '1') === '1';

  if (!nickname) { showToast('Give the account a nickname — it is what the payment pickers show.', 'error'); document.getElementById('bankNickname')?.focus(); return; }
  if (!bankName) { showToast('Bank name is required.', 'error'); document.getElementById('bankName')?.focus(); return; }
  if (!holder) { showToast('Account holder is required.', 'error'); document.getElementById('bankHolder')?.focus(); return; }
  if (!number) { showToast('Account number is required.', 'error'); document.getElementById('bankNumber')?.focus(); return; }
  if (ifsc && !ifscLooksValid(ifsc)) {
    showToast('That IFSC is not in the expected format — correct it (or clear it) before saving.', 'error');
    document.getElementById('bankIfsc')?.focus();
    return;
  }

  // The database refuses a duplicate nickname for this user outright
  // (idx_bank_accounts_user_nickname). Saying so here names the account it
  // clashes with, which the constraint error cannot.
  const key = nickname.toLowerCase();
  const clash = bankAllData.find(r => r.id !== bankEditId && (r.nickname || '').trim().toLowerCase() === key);
  if (clash) { showToast('You already have an account nicknamed "' + clash.nickname + '". Pick another nickname.', 'warning'); return; }
  const sameNumber = bankAllData.find(r => r.id !== bankEditId && normaliseAccountNumber(r.account_number) === number);
  if (sameNumber) {
    showToast('Account number already saved as "' + sameNumber.nickname + '". Edit that one instead of adding it twice.', 'warning');
    return;
  }

  const payload = {
    user_id: user.id,
    nickname, bank_name: bankName, account_holder: holder,
    account_number: number, ifsc, branch, is_active: isActive
  };

  let error;
  if (bankEditId) {
    ({ error } = await _supabase.from('bank_accounts').update(payload).eq('id', bankEditId));
  } else {
    ({ error } = await _supabase.from('bank_accounts').insert(payload));
  }
  if (error) { handleApiError(error, 'Could not save the bank account'); return; }

  showToast(bankEditId ? 'Bank account updated!' : 'Bank account saved!');
  resetBankAccountForm();
  await loadBankAccountsList(user.id);
}

function resetBankAccountForm() {
  ['bankNickname','bankName','bankHolder','bankNumber','bankIfsc','bankBranch'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const act = document.getElementById('bankActive'); if (act) act.value = '1';
  const note = document.getElementById('bankIfscNote'); if (note) { note.textContent = ''; note.className = 'fs-11 text-muted-sm'; }
  bankEditId = null;
  const title = document.getElementById('bankFormTitle');
  if (title) title.textContent = 'Add Bank Account';
  const btn = document.getElementById('bankSaveBtn');
  if (btn) btn.innerHTML = '<i class="fas fa-save"></i> Save Account';
}

async function loadBankAccountsList(userId) {
  const { data, error } = await _supabase.from('bank_accounts').select('*').eq('user_id', userId).order('nickname', { ascending: true });
  // Reported and abandoned rather than rendered as an empty list — an empty
  // table is indistinguishable from having no accounts at all, and someone
  // looking at that would add the ones they already have a second time.
  if (error) { handleApiError(error, 'Could not load your bank accounts'); return; }
  bankAllData = data || [];
  renderBankTable(bankAllData);
}

// The account number is masked here, and only here is it ever listed. The
// full value stays in the database (a ledger has to be able to identify the
// account) and in the edit form, which is this account's own record rather
// than a list anyone walking past a screen can read.
function renderBankTable(rows) {
  const tbody = document.getElementById('bankTableBody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state"><i class="fas fa-building-columns" style="display:block;font-size:40px;margin-bottom:10px;"></i>'
      + 'No bank accounts yet. Add the accounts you pay suppliers from.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((r, i) => {
    const active = r.is_active !== false;
    return `
    <tr>
      <td>${i + 1}</td>
      <td><b>${escBankHtml(r.nickname)}</b></td>
      <td>${escBankHtml(r.bank_name) || '&mdash;'}</td>
      <td>${escBankHtml(r.account_holder) || '&mdash;'}</td>
      <td style="font-family:monospace;">${escBankHtml(maskAccountNumber(r.account_number)) || '&mdash;'}</td>
      <td style="font-family:monospace;">${escBankHtml(r.ifsc) || '&mdash;'}</td>
      <td>${escBankHtml(r.branch) || '&mdash;'}</td>
      <td><span class="badge ${active ? 'badge-green' : 'badge-red'}">${active ? 'ACTIVE' : 'INACTIVE'}</span></td>
      <td>
        <div class="action-btns">
          <button class="btn btn-secondary btn-sm btn-icon" onclick="editBankAccount('${r.id}')" title="Edit"><i class="fas fa-edit"></i></button>
          <button class="btn btn-secondary btn-sm btn-icon" onclick="toggleBankAccountActive('${r.id}')" title="${active ? 'Deactivate' : 'Reactivate'}"><i class="fas ${active ? 'fa-ban' : 'fa-rotate-left'}"></i></button>
          <button class="btn btn-danger btn-sm btn-icon" onclick="deleteBankAccount('${r.id}')" title="Delete"><i class="fas fa-trash"></i></button>
        </div>
      </td>
    </tr>`;
  }).join('');
}

function escBankHtml(v) { return (v || '').toString().replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'); }

function editBankAccount(id) {
  const rec = bankAllData.find(r => r.id === id);
  if (!rec) return;
  bankEditId = id;
  document.getElementById('bankNickname').value = rec.nickname || '';
  document.getElementById('bankName').value = rec.bank_name || '';
  document.getElementById('bankHolder').value = rec.account_holder || '';
  document.getElementById('bankNumber').value = rec.account_number || '';
  document.getElementById('bankIfsc').value = rec.ifsc || '';
  document.getElementById('bankBranch').value = rec.branch || '';
  const act = document.getElementById('bankActive'); if (act) act.value = (rec.is_active === false) ? '0' : '1';
  const ifscEl = document.getElementById('bankIfsc'); if (ifscEl) onBankIfscInput(ifscEl);
  document.getElementById('bankFormTitle').textContent = 'Edit Bank Account';
  document.getElementById('bankSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Account';
  document.getElementById('bankNickname').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Deactivating is reversible and keeps every payment that names the
// account. It only takes it out of the pickers.
async function toggleBankAccountActive(id) {
  const rec = bankAllData.find(r => r.id === id);
  if (!rec) return;
  const user = await getCurrentUser();
  if (!user) return;
  const active = rec.is_active !== false;
  const ok = await showConfirm(active
    ? 'Deactivate "' + rec.nickname + '"? It stops being offered when recording a payment. Every payment already made from it keeps naming it.'
    : 'Reactivate "' + rec.nickname + '"? It will be offered when recording a payment again.');
  if (!ok) return;
  const { error } = await _supabase.from('bank_accounts').update({ is_active: !active }).eq('id', id);
  if (error) { handleApiError(error, 'Could not change the account status'); return; }
  showToast(active ? 'Account deactivated.' : 'Account reactivated.');
  await loadBankAccountsList(user.id);
}

// Deleting is only for an account that was never paid from — a mistyped
// entry, say. The ledger is checked first so the refusal names the reason;
// the foreign key (ON DELETE RESTRICT) refuses it anyway, which is what
// makes this safe rather than merely polite.
async function deleteBankAccount(id) {
  const rec = bankAllData.find(r => r.id === id);
  if (!rec) return;
  const user = await getCurrentUser();
  if (!user) return;

  const used = await readAll([
    _supabase.from('payments').select('id').eq('bank_account_id', id)
  ], 'Could not check whether this account has payments against it');
  // The check itself failed — nothing is deleted. Deleting on the strength
  // of a failed read is how an account that IS referenced gets destroyed.
  if (!used) return;
  const count = used[0].length;
  if (count) {
    showToast(count === 1
      ? 'One payment was paid from this account, so it cannot be deleted. Deactivate it instead.'
      : count + ' payments were paid from this account, so it cannot be deleted. Deactivate it instead.', 'warning');
    return;
  }

  const ok = await showConfirm('Delete "' + rec.nickname + '"? No payment names it, so nothing in the ledger changes. This cannot be undone.');
  if (!ok) return;
  const { error } = await _supabase.from('bank_accounts').delete().eq('id', id);
  if (error) { handleApiError(error, 'Could not delete the bank account'); return; }
  showToast('Bank account deleted.');
  if (bankEditId === id) resetBankAccountForm();
  await loadBankAccountsList(user.id);
}

function setupBankSearch() {
  document.getElementById('bankSearch')?.addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase().trim();
    // Searching the last four digits works; searching the full number does
    // not, because the full number is not what is shown.
    const filtered = q ? bankAllData.filter(r =>
      (r.nickname || '').toLowerCase().includes(q) ||
      (r.bank_name || '').toLowerCase().includes(q) ||
      (r.account_holder || '').toLowerCase().includes(q) ||
      (r.ifsc || '').toLowerCase().includes(q) ||
      (r.branch || '').toLowerCase().includes(q) ||
      maskAccountNumber(r.account_number).includes(q)
    ) : bankAllData;
    renderBankTable(filtered);
  });
}
