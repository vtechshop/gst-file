// =============================================
// Asset Register — the list, its filters, and the create/edit form
// =============================================
// What this business OWNS and uses rather than sells. Each asset carries
// its own AST number, issued by the server inside the save transaction —
// never chosen here, and never previewed as if it were settled.
//
// The server does the filtering (GET /api/assets/search) so this page and
// any later report cannot arrive at different answers from the same rows,
// and so a match is found whether or not its row happens to be on the
// page currently drawn. What is computed here is only what the server has
// no opinion about: which page of the result is on screen.
//
// Phase 1 only. There is deliberately no depreciation, no maintenance, no
// capitalising a stock item and no staff assignment on this page — each
// arrives with the phase that owns it, and a disabled control promising
// otherwise would be worse than its absence.

// WHOSE data this page reads. /auth/me returns BOTH ids: `id` is the
// person signed in, `account_owner_id` is the company they are signed in
// to. They are the same value for an Admin and different for an employee,
// and every tenant-scoped read has to use the company one. The generic
// table router scopes each read to the company already and then ANDs on
// whatever eq_ filter arrives, so sending the person's id asks for rows
// where user_id is the company AND the employee at once - which nothing
// can satisfy. An employee would get an empty category and vendor picker
// and never be told why.
let asOwnerId = null;
let asRows = [];
let asTotals = null;
let asPage = 1;
const AS_PAGE_SIZE = 15;
let asLoadFailed = false;
let asCategories = [];
let asLocations = [];
let asVendors = [];
let asEditingId = null;
let asSaving = false;

// 'active' and 'idle' are Phase 1's to set. The other three are set by
// the phase that owns the record justifying them, and are shown read-only
// so a register that already holds them stays readable.
const AS_STATUS_LABEL = {
  active: 'Active',
  idle: 'Idle',
  under_repair: 'Under repair',
  transferred: 'Transferred',
  disposed: 'Disposed'
};
const AS_STATUS_BADGE = {
  active: 'badge-success',
  idle: 'badge-warning',
  under_repair: 'badge-orange',
  transferred: 'badge-secondary',
  disposed: 'badge-secondary'
};

function asEl(id) { return document.getElementById(id); }
function asVal(id) { const el = asEl(id); return el ? el.value : ''; }
function asSet(id, v) { const el = asEl(id); if (el) el.value = v == null ? '' : v; }
function asEsc(v) { return typeof escItemHtml === 'function' ? escItemHtml(v) : String(v == null ? '' : v); }

// Dates are 'YYYY-MM-DD' strings throughout, never Date objects crossing a
// timezone. The server sends DATE columns as raw strings (pool.js keeps oid
// 1082 unparsed), and an asset bought on the 10th must read as the 10th
// wherever the owner's accountant sits.
function asDay(v) { return String(v || '').slice(0, 10); }
function asShowDate(v) {
  const d = asDay(v);
  return d && typeof formatDate === 'function' ? formatDate(d) : (d || '—');
}
function asMoney(n) {
  const v = Number(n) || 0;
  return typeof formatCurrency === 'function' ? formatCurrency(v) : v.toFixed(2);
}

// Permission gating is presentation only — the server refuses the same
// requests whether or not this ran. It exists so a person is not shown a
// button that will answer 403.
function asMay(action) {
  return typeof canAccess === 'function' ? canAccess('assets', action) : true;
}

async function initAssetRegister() {
  const user = await requireAuth();
  if (!user) return;
  asOwnerId = user.account_owner_id || user.id;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);

  if (asMay('create')) asEl('asNewBtn')?.classList.remove('d-none');

  // The pickers first, because a row shows a category and a location name
  // and the filters are built from the same lists.
  await loadAssetPickers();
  await loadAssets();

  // asset.html's Edit button sends the person here with ?edit=<id> rather
  // than carrying a second copy of this form. Opening it is the other
  // half of that: one form, one set of rules, in one place.
  const wanted = new URLSearchParams(window.location.search).get('edit');
  if (wanted && asRows.some(r => r.id === wanted)) await openAssetForm(wanted);
}

// ── The pickers ──────────────────────────────────────────────────────
//
// Categories are read through the generic table router. That endpoint is
// Admin-only for writes and readable by anyone who can view this module
// (API_READ_EXCEPTIONS in shared/access-modules.js), which is exactly what
// a picker needs: an employee granted the register can file an asset
// without being able to invent a depreciation block.
//
// Locations and vendors come from GET /assets/locations and
// GET /assets/vendors - this module's own read-only lists of names - NOT
// from /stock/locations or /vendors. Those paths belong to the Stock and
// Vendors modules, so an employee granted only the register is refused
// them, and the cure cannot be to hand over the stock ledger and every
// vendor's GSTIN to fill two dropdowns. See routes/assets.js.
//
// allSettled, not all: a picker that cannot be filled must leave the form
// usable - every one of these three fields is optional on an asset - so
// one refused list cannot take the other two down with it.
async function loadAssetPickers() {
  const results = await Promise.allSettled([
    _supabase.from('asset_categories').select('*').eq('user_id', asOwnerId).order('name', { ascending: true }),
    apiFetch('/assets/locations'),
    apiFetch('/assets/vendors')
  ]);

  asCategories = results[0].status === 'fulfilled' && !results[0].value.error
    ? (results[0].value.data || []) : [];
  asLocations = results[1].status === 'fulfilled'
    ? ((results[1].value && results[1].value.rows) || []) : [];
  asVendors = results[2].status === 'fulfilled'
    ? ((results[2].value && results[2].value.rows) || []) : [];

  asFillSelect('asCategory', asCategories, 'Any category');
  asFillSelect('asLocation', asLocations.filter(l => l.active), 'Any location');
}

function asFillSelect(id, rows, blankLabel, selected) {
  const el = asEl(id);
  if (!el) return;
  const opts = ['<option value="">' + asEsc(blankLabel) + '</option>'];
  rows.forEach((r) => {
    const label = r.code ? r.name + ' (' + r.code + ')' : r.name;
    opts.push('<option value="' + asEsc(r.id) + '">' + asEsc(label) + '</option>');
  });
  el.innerHTML = opts.join('');
  if (selected) el.value = selected;
}

// ── The list ─────────────────────────────────────────────────────────
let asSearchTimer = null;
const AS_SEARCH_DEBOUNCE_MS = 250;
function onAssetSearchInput() {
  clearTimeout(asSearchTimer);
  asSearchTimer = setTimeout(() => { asPage = 1; loadAssets(); }, AS_SEARCH_DEBOUNCE_MS);
}

function clearAssetFilters() {
  ['asSearch', 'asStatus', 'asCategory', 'asLocation', 'asFrom', 'asTo'].forEach(id => asSet(id, ''));
  asPage = 1;
  loadAssets();
}

function asQueryString() {
  const p = new URLSearchParams();
  const q = asVal('asSearch').trim();
  if (q) p.set('q', q);
  for (const [id, key] of [['asStatus', 'status'], ['asCategory', 'category_id'],
    ['asLocation', 'location_id'], ['asFrom', 'from'], ['asTo', 'to']]) {
    const v = asVal(id).trim();
    if (v) p.set(key, v);
  }
  const s = p.toString();
  return s ? '?' + s : '';
}

async function loadAssets() {
  if (!asOwnerId) return;
  const body = asEl('asListBody');
  if (body) body.innerHTML = '<tr><td colspan="9" class="text-center text-muted">Loading&hellip;</td></tr>';
  asLoadFailed = false;
  try {
    const data = await apiFetch('/assets/search' + asQueryString());
    asRows = Array.isArray(data && data.rows) ? data.rows : [];
    asTotals = (data && data.totals) || null;
  } catch (error) {
    // A failed read must not be drawn as an empty register: "you own
    // nothing" and "we could not find out" are different answers and only
    // one of them is true.
    asLoadFailed = true;
    asRows = [];
    asTotals = null;
    if (typeof handleApiError === 'function') handleApiError(error, 'loading the asset register');
  }
  asPage = 1;
  renderAssetTotals();
  renderAssetList();
}

function renderAssetTotals() {
  const host = asEl('asTotals');
  if (!host) return;
  if (!asTotals) { host.innerHTML = ''; return; }
  const by = asTotals.byStatus || {};
  const tile = (cls, head, value, sub) =>
    '<div class="as-tile ' + cls + '">'
    + '<div class="as-tile-head">' + asEsc(head) + '</div>'
    + '<div class="as-tile-value">' + value + '</div>'
    + (sub ? '<div class="as-tile-sub">' + sub + '</div>' : '')
    + '</div>';
  host.innerHTML = [
    tile('as-tile-total', 'Assets', asTotals.count, 'matching the filter'),
    tile('as-tile-active', 'Active', by.active || 0, 'in use'),
    tile('as-tile-idle', 'Idle', by.idle || 0, 'not currently in use'),
    tile('as-tile-cost', 'Purchase cost', asMoney(asTotals.cost), 'what these cost when bought')
  ].join('');
}

function asStatusBadge(status) {
  const key = String(status || '').toLowerCase();
  return '<span class="badge ' + (AS_STATUS_BADGE[key] || 'badge-secondary') + '">'
    + asEsc(AS_STATUS_LABEL[key] || key || '—') + '</span>';
}

function renderAssetList() {
  const body = asEl('asListBody');
  if (!body) return;

  if (asLoadFailed) {
    body.innerHTML = '<tr><td colspan="9" class="text-center text-muted">'
      + 'Could not load the asset register. Reload the page to try again.</td></tr>';
    asEl('asPagination').innerHTML = '';
    return;
  }
  if (!asRows.length) {
    const filtered = asQueryString() !== '';
    body.innerHTML = '<tr><td colspan="9" class="text-center text-muted">'
      + (filtered
        ? 'No asset matches these filters.'
        : 'No assets yet. Add the first one with <b>New Asset</b> &mdash; a machine, a vehicle, '
          + 'a computer, anything this business owns and uses rather than sells.')
      + '</td></tr>';
    asEl('asPagination').innerHTML = '';
    return;
  }

  const start = (asPage - 1) * AS_PAGE_SIZE;
  const page = asRows.slice(start, start + AS_PAGE_SIZE);
  const mayEdit = asMay('edit');
  const mayDelete = asMay('delete');

  body.innerHTML = page.map((r) => {
    // The tag reads first and the serial under it, because the tag is the
    // one this business chose and the one written on the thing itself.
    const tagCell = [
      r.asset_tag ? '<b>' + asEsc(r.asset_tag) + '</b>' : '',
      r.serial_number ? '<span class="as-sub">' + asEsc(r.serial_number) + '</span>' : ''
    ].filter(Boolean).join('');
    const href = 'asset.html?id=' + encodeURIComponent(r.id);
    return '<tr>'
      + '<td class="as-num"><a href="' + href + '"><b>' + asEsc(r.asset_number) + '</b></a></td>'
      + '<td><a href="' + href + '">' + asEsc(r.name) + '</a></td>'
      + '<td>' + (asEsc(r.category_name) || '<span class="text-muted">&mdash;</span>') + '</td>'
      + '<td>' + (tagCell || '<span class="text-muted">&mdash;</span>') + '</td>'
      + '<td>' + (asEsc(r.location_name) || '<span class="text-muted">&mdash;</span>') + '</td>'
      + '<td class="as-num">' + asShowDate(r.purchase_date) + '</td>'
      + '<td class="text-right as-num">' + asMoney(r.purchase_cost) + '</td>'
      + '<td>' + asStatusBadge(r.status) + '</td>'
      + '<td class="text-right">'
      + '<a class="btn btn-secondary btn-sm" href="' + href + '" title="Open"><i class="fas fa-up-right-from-square"></i></a>'
      + (mayEdit ? ' <button type="button" class="btn btn-secondary btn-sm" title="Edit"'
        + ' onclick="openAssetForm(\'' + asEsc(r.id) + '\')"><i class="fas fa-pen"></i></button>' : '')
      + (mayDelete ? ' <button type="button" class="btn btn-danger btn-sm" title="Delete"'
        + ' onclick="deleteAsset(\'' + asEsc(r.id) + '\')"><i class="fas fa-trash"></i></button>' : '')
      + '</td></tr>';
  }).join('');

  renderAssetPagination(asRows.length);
}

function renderAssetPagination(total) {
  const host = asEl('asPagination');
  if (!host) return;
  const pages = Math.ceil(total / AS_PAGE_SIZE);
  if (pages <= 1) { host.innerHTML = ''; return; }
  const btn = (p, label, disabled) =>
    '<button type="button" class="btn btn-secondary btn-sm' + (p === asPage ? ' btn-primary' : '') + '"'
    + (disabled ? ' disabled' : '') + ' onclick="gotoAssetPage(' + p + ')">' + label + '</button>';
  const out = [btn(asPage - 1, '&laquo;', asPage === 1)];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - asPage) <= 2) out.push(btn(p, String(p), false));
    else if (out[out.length - 1] !== '<span class="px-6">&hellip;</span>') out.push('<span class="px-6">&hellip;</span>');
  }
  out.push(btn(asPage + 1, '&raquo;', asPage === pages));
  host.innerHTML = '<div class="d-flex gap-6 align-center mt-16 flex-wrap">' + out.join('') + '</div>';
}

function gotoAssetPage(p) { asPage = p; renderAssetList(); }

// ── The form ─────────────────────────────────────────────────────────
function asOpenModal(id) { asEl(id)?.classList.add('open'); }
function asCloseModal(id) { asEl(id)?.classList.remove('open'); }
function closeAssetForm() { asCloseModal('asFormModal'); }

function asFormError(message) {
  const box = asEl('asFormError');
  if (!box) return;
  if (!message) { box.classList.add('d-none'); box.textContent = ''; return; }
  box.textContent = message;
  box.classList.remove('d-none');
}

// The status select offers only what Phase 1 may set. An asset already
// carrying a later phase's status keeps it: the value is added read-only
// rather than silently rewritten to Active by the next save.
function asFillStatusSelect(current) {
  const el = asEl('asfStatus');
  if (!el) return;
  const key = String(current || 'active').toLowerCase();
  const opts = ['active', 'idle'].map(v =>
    '<option value="' + v + '">' + AS_STATUS_LABEL[v] + '</option>');
  if (key && !['active', 'idle'].includes(key)) {
    opts.push('<option value="' + asEsc(key) + '" disabled selected>'
      + asEsc(AS_STATUS_LABEL[key] || key) + ' (set by its own module)</option>');
  }
  el.innerHTML = opts.join('');
  el.value = key;
}

async function openAssetForm(id) {
  asFormError('');
  asEditingId = id || null;
  asSaving = false;

  const categoryOptions = asCategories.filter(c => c.active || (id && c.active === false));
  asFillSelect('asfCategory', categoryOptions, 'No category');
  asFillSelect('asfLocation', asLocations.filter(l => l.active), 'No location');
  asFillSelect('asfVendor', asVendors, 'Not from the vendor list');

  asEl('asfCategoryHint').textContent = asCategories.length
    ? 'Phase 3 depreciates by category.'
    : 'No categories yet — an Admin adds them.';

  if (!id) {
    asEl('asFormTitle').textContent = 'New Asset';
    ['asfName', 'asfTag', 'asfSerial', 'asfPurchaseDate', 'asfVendorName',
      'asfInvoiceRef', 'asfInService', 'asfNotes'].forEach(f => asSet(f, ''));
    asSet('asfCost', '0');
    asSet('asfCategory', '');
    asSet('asfLocation', '');
    asSet('asfVendor', '');
    asFillStatusSelect('active');
    // What the number WOULD be. A preview, drawn without consuming
    // anything: the real number is issued by the server in the save
    // transaction, so this is shown as a hint and never submitted.
    asSet('asfNumber', 'issued on save');
    try {
      const res = await apiFetch('/documents/asset/next-number');
      if (res && res.documentNumber) asSet('asfNumber', res.documentNumber + '  (preview)');
    } catch { /* a preview is a nicety; its absence must not block the form */ }
    asOpenModal('asFormModal');
    asEl('asfName')?.focus();
    return;
  }

  const row = asRows.find(r => r.id === id);
  if (!row) { showToast('That asset is no longer on screen. Reload the page.', 'error'); return; }
  asEl('asFormTitle').textContent = 'Edit ' + row.asset_number;
  asSet('asfNumber', row.asset_number);
  asSet('asfName', row.name);
  asSet('asfCategory', row.category_id || '');
  asSet('asfTag', row.asset_tag || '');
  asSet('asfSerial', row.serial_number || '');
  asSet('asfPurchaseDate', asDay(row.purchase_date));
  asSet('asfCost', Number(row.purchase_cost) || 0);
  asSet('asfVendor', row.vendor_id || '');
  asSet('asfVendorName', row.vendor_id ? '' : (row.vendor_name || ''));
  asSet('asfInvoiceRef', row.invoice_reference || '');
  asSet('asfInService', asDay(row.in_service_date));
  asSet('asfLocation', row.location_id || '');
  asSet('asfNotes', row.notes || '');
  asFillStatusSelect(row.status);
  onAssetVendorChange();
  asOpenModal('asFormModal');
  asEl('asfName')?.focus();
}

// A vendor chosen from the list names itself; the free-text box is for a
// supplier who is not in the master at all. Offering both at once would
// leave two answers to one question.
function onAssetVendorChange() {
  const picked = asVal('asfVendor');
  const el = asEl('asfVendorName');
  if (!el) return;
  el.disabled = !!picked;
  if (picked) el.value = '';
}

async function saveAssetForm() {
  if (asSaving) return;
  asFormError('');

  const name = asVal('asfName').trim();
  if (!name) { asFormError('An asset name is required.'); asEl('asfName')?.focus(); return; }

  const purchaseDate = asVal('asfPurchaseDate');
  const inService = asVal('asfInService');
  // Checked here as well as on the server, so the answer is immediate.
  // The server and the database both hold the same rule; this is only the
  // friendly copy of it.
  if (inService && purchaseDate && inService < purchaseDate) {
    asFormError('In service from cannot be before the purchase date.');
    return;
  }
  const cost = asVal('asfCost');
  if (cost !== '' && Number(cost) < 0) { asFormError('Purchase cost cannot be negative.'); return; }

  const body = {
    name,
    category_id: asVal('asfCategory') || null,
    asset_tag: asVal('asfTag').trim() || null,
    serial_number: asVal('asfSerial').trim() || null,
    purchase_date: purchaseDate || null,
    purchase_cost: cost === '' ? 0 : Number(cost),
    vendor_id: asVal('asfVendor') || null,
    vendor_name: asVal('asfVendor') ? null : (asVal('asfVendorName').trim() || null),
    invoice_reference: asVal('asfInvoiceRef').trim() || null,
    in_service_date: inService || null,
    location_id: asVal('asfLocation') || null,
    notes: asVal('asfNotes').trim() || null
  };
  // A status the register cannot set is not sent at all, rather than sent
  // and refused: the select disables it, and this is the second half of
  // the same decision.
  const statusEl = asEl('asfStatus');
  if (statusEl && !statusEl.options[statusEl.selectedIndex]?.disabled) {
    body.status = statusEl.value;
  }

  asSaving = true;
  const btn = asEl('asfSaveBtn');
  if (btn) btn.disabled = true;
  try {
    if (asEditingId) {
      await apiFetch('/assets/' + encodeURIComponent(asEditingId),
        { method: 'PATCH', body: JSON.stringify(body) });
      showToast('Asset updated.');
    } else {
      const created = await apiFetch('/assets', { method: 'POST', body: JSON.stringify(body) });
      showToast('Asset ' + ((created && created.asset_number) || '') + ' added.');
    }
    closeAssetForm();
    await loadAssets();
  } catch (error) {
    // Shown in the form, not as a toast: the person is standing in the
    // form and the message is about what they typed.
    const msg = (error && (error.message || error.error)) || 'Could not save the asset.';
    asFormError(msg);
  } finally {
    asSaving = false;
    if (btn) btn.disabled = false;
  }
}

// ── Delete ───────────────────────────────────────────────────────────
//
// Offered in Phase 1 because nothing references an asset yet. From Phase 3
// (depreciation entries) and Phase 4 (maintenance) onward the server will
// refuse an asset with history, and this button must stop being offered
// for those — the same rule the Stock Locations page follows.
async function deleteAsset(id) {
  const row = asRows.find(r => r.id === id);
  if (!row) return;
  const ok = confirm('Delete ' + row.asset_number + ' (' + row.name + ')?\n\n'
    + 'Its audit trail is kept. This cannot be undone.');
  if (!ok) return;
  try {
    await apiFetch('/assets/' + encodeURIComponent(id), { method: 'DELETE' });
    showToast(row.asset_number + ' deleted.');
    await loadAssets();
  } catch (error) {
    if (typeof handleApiError === 'function') handleApiError(error, 'deleting the asset');
    else showToast('Could not delete the asset.', 'error');
  }
}
