// =============================================
// Expense Module — combined entry + history page, same shape as
// js/cdnotes.js (form + paginated table with totals footer). Category
// is a <select> populated from expense_categories, with a small "Manage
// Categories" link opening a lightweight add/edit/delete modal (same
// shape as js/invoice-items.js's Quick Add Product modal) — no separate
// categories page/nav entry, per the approved plan's scope decision.
// =============================================

const EXPENSE_PAYMENT_LABELS = {
  cash: 'Cash', upi: 'UPI', bank_transfer: 'Bank Transfer',
  cheque: 'Cheque', card: 'Card', other: 'Other'
};

let expEditId = null;
let expAllData = [];
// The rows the filters leave: the ONE view the table, the pagination, the
// summary tables and Export all read. Keeping it in a variable rather than
// passing a filtered array around is what stops page 2 of a filtered list
// quietly showing unfiltered rows.
let expFiltered = [];
let expCategories = [];
let expPage = 1;
const EXP_PAGE = 10;

// Offered to a brand-new account that has no categories of its own yet.
// Seeded once, never re-created: delete one and it stays deleted.
const EXP_DEFAULT_CATEGORIES = ['Tea', 'Transport', 'Petrol', 'Food',
  'Electricity', 'Rent', 'Salary', 'Maintenance', 'Office Expenses', 'Other'];

// expense_date is a DATE column, so it arrives as YYYY-MM-DD and sorts and
// compares correctly as text. Sliced defensively in case a driver ever
// hands back a full timestamp.
function expDateKey(v) { return v ? String(v).slice(0, 10) : ''; }

async function initExpenses() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  loadUserProfile(user.id);
  setupExpSearch();
  await loadExpCategories(user.id);
  // A new account starts with the common day-to-day heads rather than an
  // empty dropdown. Only ever when there are none at all.
  if (!expCategories.length) {
    await seedExpDefaultCategories(user.id);
    await loadExpCategories(user.id);
  }
  await loadExpenses(user.id);
  setExpValue('expDate', toISO(new Date()));
}

function setExpValue(id, v) { const el = document.getElementById(id); if (el) el.value = v ?? ''; }

// ── Categories ────────────────────────────────────────
async function loadExpCategories(userId) {
  const { data, error } = await _supabase.from('expense_categories').select('*').eq('user_id', userId).order('name', { ascending: true });
  // Reported and abandoned rather than rendered as an empty list — an
  // empty table is indistinguishable from having no records at all.
  if (error) { handleApiError(error, 'Could not load the expense categories'); return; }
  expCategories = (data || []);
  const sel = document.getElementById('expCategory');
  if (sel) {
    const current = sel.value;
    sel.innerHTML = '<option value="">Select Category</option>' + expCategories.map(c => `<option value="${c.id}">${escItemHtml(c.name)}</option>`).join('');
    if (current) sel.value = current;
  }
  // The filter matches on the recorded category NAME, not the id: deleting
  // a category leaves its expenses with the name they were saved under
  // (see deleteExpCategory), and those rows should still be findable.
  const filterSel = document.getElementById('expFilterCategory');
  if (filterSel) {
    const current = filterSel.value;
    filterSel.innerHTML = '<option value="">All Categories</option>'
      + expCategories.map(c => `<option value="${escItemHtml(c.name)}">${escItemHtml(c.name)}</option>`).join('');
    if (current) filterSel.value = current;
  }
  renderExpCategoryManagerList();
}

// Inserted one by one so a single duplicate cannot abandon the rest.
async function seedExpDefaultCategories(userId) {
  for (const name of EXP_DEFAULT_CATEGORIES) {
    const { error } = await _supabase.from('expense_categories').insert({ user_id: userId, name, description: null });
    if (error) { handleApiError(error, 'Could not create the default expense categories'); return; }
  }
  showToast('Added the default expense categories.');
}

function openExpCategoryManager() {
  document.getElementById('expCategoryModal')?.classList.add('open');
  setExpValue('ecName', '');
  setExpValue('ecDescription', '');
  ecEditId = null;
  renderExpCategoryManagerList();
}

function closeExpCategoryManager() {
  document.getElementById('expCategoryModal')?.classList.remove('open');
}

let ecEditId = null;

function renderExpCategoryManagerList() {
  const list = document.getElementById('ecList');
  if (!list) return;
  list.innerHTML = expCategories.length
    ? expCategories.map(c => `
      <div class="mini-list-row">
        <span>${escItemHtml(c.name)}${c.description ? ' &middot; <span class="text-muted-sm">' + escItemHtml(c.description) + '</span>' : ''}</span>
        <span class="d-flex align-center gap-10">
          <button type="button" class="btn btn-secondary btn-sm btn-icon" onclick="editExpCategory('${c.id}')" title="Edit"><i class="fas fa-edit"></i></button>
          <button type="button" class="btn btn-danger btn-sm btn-icon" onclick="deleteExpCategory('${c.id}')" title="Delete"><i class="fas fa-trash"></i></button>
        </span>
      </div>`).join('')
    : '<p class="text-muted-sm">No categories yet — add one below.</p>';
}

function editExpCategory(id) {
  const c = expCategories.find(x => x.id === id);
  if (!c) return;
  ecEditId = id;
  setExpValue('ecName', c.name);
  setExpValue('ecDescription', c.description || '');
}

async function saveExpCategory() {
  const user = await getCurrentUser();
  if (!user) return;
  const name = document.getElementById('ecName')?.value?.trim();
  const description = document.getElementById('ecDescription')?.value?.trim();
  if (!name) { showToast('Category name is required.', 'error'); return; }

  let error;
  if (ecEditId) {
    ({ error } = await _supabase.from('expense_categories').update({ name, description }).eq('id', ecEditId));
  } else {
    const dup = expCategories.find(c => c.name.toLowerCase() === name.toLowerCase());
    if (dup) { showToast('Category already exists!', 'warning'); return; }
    ({ error } = await _supabase.from('expense_categories').insert({ user_id: user.id, name, description }));
  }
  if (error) { handleApiError(error, 'Could not save the category'); return; }
  showToast(ecEditId ? 'Category updated!' : 'Category added!');
  ecEditId = null;
  setExpValue('ecName', '');
  setExpValue('ecDescription', '');
  await loadExpCategories(user.id);
}

async function deleteExpCategory(id) {
  const ok = await showConfirm('Permanently delete this category? Existing expenses keep their recorded category name. This cannot be undone.');
  if (!ok) return;
  const { error } = await _supabase.from('expense_categories').delete().eq('id', id);
  if (error) { handleApiError(error, 'Could not delete the category'); return; }
  showToast('Category permanently deleted.');
  const user = await getCurrentUser();
  if (user) await loadExpCategories(user.id);
}

// ── Expense entry ─────────────────────────────────────
async function saveExpense() {
  const user = await getCurrentUser();
  if (!user) return;

  const categoryId = document.getElementById('expCategory')?.value || null;
  const category = expCategories.find(c => c.id === categoryId);
  const expenseDate = document.getElementById('expDate')?.value;
  const amount = parseFloat(document.getElementById('expAmount')?.value);
  const method = document.getElementById('expMethod')?.value || 'cash';
  const payee = document.getElementById('expPayee')?.value?.trim();
  const description = document.getElementById('expDescription')?.value?.trim();
  const notes = document.getElementById('expNotes')?.value?.trim() || null;

  if (!expenseDate) { showToast('Expense date is required.', 'error'); return; }
  if (!amount || amount <= 0) { showToast('Amount must be a positive number.', 'error'); return; }

  const payload = {
    user_id: user.id, category_id: categoryId, category_name: category?.name || null,
    expense_date: expenseDate, amount, payment_method: method, payee, description, notes
  };

  let error;
  if (expEditId) {
    ({ error } = await _supabase.from('expenses').update(payload).eq('id', expEditId));
  } else {
    ({ error } = await _supabase.from('expenses').insert(payload));
  }
  if (error) { handleApiError(error, 'Could not save the expense'); return; }
  showToast(expEditId ? 'Expense updated!' : 'Expense saved!');
  resetExpense();
  await loadExpenses(user.id);
}

function resetExpense() {
  setExpValue('expCategory', '');
  setExpValue('expDate', toISO(new Date()));
  setExpValue('expAmount', '');
  setExpValue('expMethod', 'cash');
  setExpValue('expPayee', '');
  setExpValue('expDescription', '');
  setExpValue('expNotes', '');
  expEditId = null;
  document.getElementById('expFormTitle').textContent = 'Add Expense';
  document.getElementById('expSaveBtn').innerHTML = '<i class="fas fa-save"></i> Save Expense';
}

async function loadExpenses(userId) {
  const { data, error } = await _supabase.from('expenses').select('*').eq('user_id', userId).order('expense_date', { ascending: false });
  // Reported and abandoned rather than rendered as an empty list — an
  // empty table is indistinguishable from having no records at all.
  if (error) { handleApiError(error, 'Could not load the expenses'); return; }
  expAllData = (data || []);
  applyExpFilters();
}

// ── Filters ───────────────────────────────────────────────────────────
// The single place the view is decided. Every control calls this, and
// everything downstream reads expFiltered - so the table, its pagination,
// the summary and Export can never disagree about which rows are in view.
function applyExpFilters() {
  const q      = (document.getElementById('expSearch')?.value || '').trim().toLowerCase();
  const from   = document.getElementById('expFilterFrom')?.value || '';
  const to     = document.getElementById('expFilterTo')?.value || '';
  const cat    = document.getElementById('expFilterCategory')?.value || '';
  const method = document.getElementById('expFilterMethod')?.value || '';

  expFiltered = expAllData.filter(r => {
    const d = expDateKey(r.expense_date);
    if (from && d < from) return false;
    if (to   && d > to)   return false;
    if (cat    && (r.category_name || '') !== cat) return false;
    if (method && r.payment_method !== method) return false;
    if (q) {
      const hay = [r.category_name, r.payee, r.description, r.notes]
        .map(v => (v || '').toLowerCase()).join(' ');
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  expPage = 1;
  renderExpTable(expFiltered);
  renderExpSummary();
}

function clearExpFilters() {
  setExpValue('expSearch', '');
  setExpValue('expFilterFrom', '');
  setExpValue('expFilterTo', '');
  setExpValue('expFilterCategory', '');
  setExpValue('expFilterMethod', '');
  applyExpFilters();
}

// ── Summary ───────────────────────────────────────────────────────────
// Today and This Month are the REAL totals and ignore the filters - they
// answer "what have I spent", which a filter must not quietly change. The
// two breakdowns describe the filtered view, which is what Export writes.
function renderExpSummary() {
  const today = toISO(new Date());
  const month = today.slice(0, 7);
  const sum = rows => rows.reduce((t, r) => t + (+r.amount || 0), 0);

  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('expSumToday', '\u20B9' + formatNum(sum(expAllData.filter(r => expDateKey(r.expense_date) === today))));
  setTxt('expSumMonth', '\u20B9' + formatNum(sum(expAllData.filter(r => expDateKey(r.expense_date).slice(0, 7) === month))));
  setTxt('expSumFiltered', '\u20B9' + formatNum(sum(expFiltered)));

  const group = (rows, keyOf) => {
    const m = new Map();
    rows.forEach(r => {
      const k = keyOf(r);
      const e = m.get(k) || { count: 0, amount: 0 };
      e.count += 1; e.amount += (+r.amount || 0);
      m.set(k, e);
    });
    return [...m.entries()];
  };
  const row = (label, e) => `<tr><td>${label}</td><td class="text-right">${e.count}</td>`
    + `<td class="text-right fw-700">&#8377;${formatNum(e.amount)}</td></tr>`;
  const empty = '<tr><td colspan="3" class="text-muted-sm">Nothing in the current view.</td></tr>';

  const catBody = document.getElementById('expSumCategoryBody');
  if (catBody) {
    const cats = group(expFiltered, r => r.category_name || 'Uncategorised')
      .sort((a, b) => b[1].amount - a[1].amount);
    catBody.innerHTML = cats.length
      ? cats.map(([name, e]) => row(`<span class="badge badge-blue">${escItemHtml(name)}</span>`, e)).join('')
      : empty;
  }

  const dateBody = document.getElementById('expSumDateBody');
  if (dateBody) {
    const days = group(expFiltered, r => expDateKey(r.expense_date))
      .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
    dateBody.innerHTML = days.length
      ? days.map(([d, e]) => row(formatDate(d), e)).join('')
      : empty;
  }
}

// ── Excel export ──────────────────────────────────────────────────────
// Exactly the rows in view, in the order shown, with readable headings.
// Amount is written as a NUMBER so the spreadsheet can total the column.
function exportExpensesExcel() {
  if (!expFiltered.length) { showToast('No expenses in the current view to export.', 'warning'); return; }
  const rows = expFiltered.map(r => ({
    'Date': expDateKey(r.expense_date),
    'Category': r.category_name || '',
    'Description': r.description || '',
    'Paid To': r.payee || '',
    'Payment Mode': EXPENSE_PAYMENT_LABELS[r.payment_method] || r.payment_method || '',
    'Amount': +r.amount || 0,
    'Notes': r.notes || ''
  }));
  const from = document.getElementById('expFilterFrom')?.value || '';
  const to = document.getElementById('expFilterTo')?.value || '';
  const span = (from || to) ? `_${from || 'start'}_to_${to || toISO(new Date())}` : `_${toISO(new Date())}`;
  exportToExcel(rows, 'Expenses', 'Expenses' + span);
}

function renderExpTable(data) {
  const tbody = document.getElementById('expTableBody');
  const tfoot = document.getElementById('expTableTotal');
  if (!tbody) return;

  const start = (expPage - 1) * EXP_PAGE;
  const page  = data.slice(start, start + EXP_PAGE);

  if (!data.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty-state"><i class="fas fa-receipt" style="display:block;font-size:40px;margin-bottom:10px;"></i>No expenses match the current view</td></tr>';
    if (tfoot) tfoot.innerHTML = '';
    renderExpPagination(0);
    return;
  }

  tbody.innerHTML = page.map((r, i) => `
    <tr>
      <td>${start + i + 1}</td>
      <td>${formatDate(r.expense_date)}</td>
      <td>${r.category_name ? `<span class="badge badge-blue">${escItemHtml(r.category_name)}</span>` : '&mdash;'}</td>
      <td>${r.description ? escItemHtml(r.description) : '&mdash;'}</td>
      <td>${r.payee ? escItemHtml(r.payee) : '&mdash;'}</td>
      <td>${EXPENSE_PAYMENT_LABELS[r.payment_method] || r.payment_method}</td>
      <td class="text-right fw-700">&#8377;${formatNum(r.amount)}</td>
      <td>
        <div class="action-btns">
          <button class="btn btn-secondary btn-sm btn-icon" onclick="editExpense('${r.id}')" title="Edit"><i class="fas fa-edit"></i></button>
          <button class="btn btn-danger btn-sm btn-icon" onclick="deleteExpense('${r.id}')" title="Delete"><i class="fas fa-trash"></i></button>
        </div>
      </td>
    </tr>`).join('');

  const total = data.reduce((s, r) => s + (+r.amount || 0), 0);
  if (tfoot) tfoot.innerHTML = `<tr><td colspan="6" class="fw-700">TOTAL (${data.length} expenses)</td><td class="text-right fw-700">₹${formatNum(total)}</td><td></td></tr>`;

  renderExpPagination(data.length);
}

function renderExpPagination(total) {
  const c = document.getElementById('expPagination');
  if (!c) return;
  const pages = Math.ceil(total / EXP_PAGE);
  if (pages <= 1) { c.innerHTML = ''; return; }
  let html = `<button class="page-btn" onclick="expPage=${expPage-1};renderExpTable(expFiltered)" ${expPage===1?'disabled':''}>&#8249;</button>`;
  for (let i = 1; i <= pages; i++) {
    html += `<button class="page-btn ${i===expPage?'active':''}" onclick="expPage=${i};renderExpTable(expFiltered)">${i}</button>`;
  }
  html += `<button class="page-btn" onclick="expPage=${expPage+1};renderExpTable(expFiltered)" ${expPage===pages?'disabled':''}>&#8250;</button>`;
  c.innerHTML = html;
}

function editExpense(id) {
  const rec = expAllData.find(r => r.id === id);
  if (!rec) return;
  expEditId = id;
  setExpValue('expCategory', rec.category_id || '');
  setExpValue('expDate', rec.expense_date || '');
  setExpValue('expAmount', rec.amount || '');
  setExpValue('expMethod', rec.payment_method || 'cash');
  setExpValue('expPayee', rec.payee || '');
  setExpValue('expDescription', rec.description || '');
  setExpValue('expNotes', rec.notes || '');
  document.getElementById('expFormTitle').textContent = 'Edit Expense';
  document.getElementById('expSaveBtn').innerHTML = '<i class="fas fa-save"></i> Update Expense';
  document.getElementById('expAmount').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteExpense(id) {
  const ok = await showConfirm('Permanently delete this expense? This cannot be undone.');
  if (!ok) return;
  const { error } = await _supabase.from('expenses').delete().eq('id', id);
  if (error) { handleApiError(error, 'Could not delete the expense'); return; }
  showToast('Expense permanently deleted.');
  expAllData = expAllData.filter(r => r.id !== id);
  applyExpFilters();
}

function setupExpSearch() {
  document.getElementById('expSearch')?.addEventListener('input', applyExpFilters);
}
