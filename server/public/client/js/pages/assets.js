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
// Phases 1 and 2. Phase 2 added capitalisation - a purchase line or goods
// off the shelf become an asset here - and with it the ITC filter and the
// review export, because the tax position is recorded at the moment of
// capitalisation and reviewed from this list.
//
// There is still deliberately no depreciation, no maintenance and no
// staff assignment on this page. Each arrives with the phase that owns
// the record justifying it, and a disabled control promising otherwise
// would be worse than its absence.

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
  const params = new URLSearchParams(window.location.search);
  const wanted = params.get('edit');
  if (wanted && asRows.some(r => r.id === wanted)) { await openAssetForm(wanted); return; }

  // The Purchase List's Capitalise button lands here with the bill named,
  // for the same reason: one capitalisation form, in one place, with one
  // set of rules. Gated on the create permission - the button that sent
  // them is gated too, but a typed URL is not a permission.
  const bill = params.get('capitalise');
  if (bill && asMay('create')) { await openCapitaliseForm('purchase', bill); return; }

  // Stock Summary's "Issue for company use" sends the person here with no
  // bill named, because it has none to name: the form asks for the
  // purchase the units came from, and it has to, since the only honest
  // cost for a capitalised unit is the bill that brought it in
  // (routes/assets.js, decision 2A).
  if (params.get('issue') === 'stock' && asMay('create')) await openCapitaliseForm('stock');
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
  ['asSearch', 'asStatus', 'asCategory', 'asLocation', 'asFrom', 'asTo', 'asItc']
    .forEach(id => asSet(id, ''));
  asPage = 1;
  loadAssets();
}

function asQueryString() {
  const p = new URLSearchParams();
  const q = asVal('asSearch').trim();
  if (q) p.set('q', q);
  for (const [id, key] of [['asStatus', 'status'], ['asCategory', 'category_id'],
    ['asLocation', 'location_id'], ['asFrom', 'from'], ['asTo', 'to'], ['asItc', 'itc']]) {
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
  // A capitalised asset is not simply deleted: the quantity it took out
  // of stock comes back and a unit in use returns to the shelf, in one
  // transaction on the server. Saying so here is the difference between
  // "delete" and "reverse", and the person is entitled to know which one
  // they are about to do.
  const reverses = !!row.capitalised_from;
  const ok = confirm(
    (reverses ? 'Reverse and delete ' : 'Delete ') + row.asset_number + ' (' + row.name + ')?\n\n'
    + (reverses
      ? 'The stock it was capitalised from comes back, and a unit in use returns to the shelf.\n'
      : '')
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

// ══ Capitalising: a purchase line, or goods off the shelf ═══════════
//
// One form for both. The questions are the same - which bill, which
// line, how many, and what is the asset called - and the only difference
// is where the goods were standing when someone decided to keep them.
//
// WHY A BILL IS ASKED FOR EITHER WAY. This application has no stock
// valuation engine: products.default_rate is a SELLING price, and
// nothing anywhere records what a unit on the shelf cost. The purchase
// line is the only honest answer, so it is required rather than guessed
// (approved decision 2A). The cost and tax shown below come straight
// from that line and are never typed by hand.
let ascMode = 'purchase';
let ascPurchases = null;
let ascView = null;
let ascSaving = false;

function ascEl(id) { return document.getElementById(id); }
function ascVal(id) { const el = ascEl(id); return el ? el.value : ''; }
function ascSet(id, v) { const el = ascEl(id); if (el) el.value = v == null ? '' : v; }
function ascShow(id, on) { ascEl(id)?.classList.toggle('d-none', !on); }

function closeCapitaliseForm() { asCloseModal('asCapModal'); }

function ascError(message) {
  const box = ascEl('asCapError');
  if (!box) return;
  if (!message) { box.classList.add('d-none'); box.textContent = ''; return; }
  box.textContent = message;
  box.classList.remove('d-none');
}

// `purchaseId` is optional and comes from the Purchase List's Capitalise
// button (assets.html?capitalise=<id>). The bill is CHOSEN, not assumed:
// the select is set to it and the ordinary change handler runs, so a
// linked-in bill goes through exactly the same read, the same refusals
// and the same line list as one picked by hand here.
async function openCapitaliseForm(mode, purchaseId) {
  ascMode = mode === 'stock' ? 'stock' : 'purchase';
  ascView = null;
  ascSaving = false;
  ascError('');

  ascEl('asCapTitle').textContent = ascMode === 'stock'
    ? 'Issue stock for company use' : 'Capitalise from a purchase';
  ascEl('asCapIntro').textContent = ascMode === 'stock'
    ? 'Takes goods off the shelf and records them as an asset. The stock balance falls, '
      + 'the purchase and its history stay exactly as they are.'
    : 'Records a line of a purchase bill as an asset. If the goods were taken into stock, '
      + 'the quantity comes back out of it.';

  asFillSelect('ascCategory', asCategories.filter(c => c.active), 'No category');
  asFillSelect('ascLocation', asLocations.filter(l => l.active), 'No location');
  ['ascName', 'ascTag', 'ascInService', 'ascNotes', 'ascPeriod', 'ascUnitCount'].forEach(f => ascSet(f, ''));
  ascSet('ascItc', 'for_review');
  ascSet('ascUse', '');
  ascShow('ascUnitsWrap', false);
  ascShow('ascQtyWrap', false);
  ascShow('ascFiguresWrap', false);
  ascEl('ascLine').innerHTML = '<option value="">Choose the bill first</option>';
  ascEl('ascLineHint').textContent = '';

  asOpenModal('asCapModal');
  await loadCapPurchases();

  if (purchaseId && ascMode === 'purchase') {
    const sel = ascEl('ascPurchase');
    // Only if the bill is actually in the list. A stale or another
    // company's id must fail as a visible message, not as a select that
    // silently shows the wrong bill or none.
    if (sel && Array.from(sel.options).some(o => o.value === purchaseId)) {
      sel.value = purchaseId;
      await onCapPurchaseChange();
    } else {
      ascError('That purchase could not be found in this account. Choose the bill below.');
    }
  }
}

// The bills, newest first. Read as the COMPANY, like everything else on
// this page: sending the signed-in person's id would ask for rows whose
// owner is the company and the employee at once, which nothing can
// satisfy.
async function loadCapPurchases() {
  const sel = ascEl('ascPurchase');
  if (!sel) return;
  if (!ascPurchases) {
    sel.innerHTML = '<option value="">Loading…</option>';
    try {
      const { data, error } = await _supabase.from('purchases').select('*').eq('user_id', asOwnerId);
      if (error) throw error;
      ascPurchases = (data || []).slice().sort(
        (a, b) => String(b.purchase_date || '').localeCompare(String(a.purchase_date || '')));
    } catch {
      ascPurchases = [];
      ascError('The purchase list could not be loaded. Reload the page and try again.');
    }
  }
  if (!ascPurchases.length) {
    sel.innerHTML = '<option value="">No purchases recorded yet</option>';
    return;
  }
  sel.innerHTML = '<option value="">Choose a bill…</option>' + ascPurchases.map(p =>
    '<option value="' + asEsc(p.id) + '">' + asEsc(p.purchase_number) + ' — '
    + asEsc(p.vendor_name || '') + ' — ' + asShowDate(p.purchase_date) + '</option>').join('');
}

async function onCapPurchaseChange() {
  ascError('');
  ascView = null;
  ascShow('ascUnitsWrap', false);
  ascShow('ascQtyWrap', false);
  ascShow('ascFiguresWrap', false);
  const id = ascVal('ascPurchase');
  const lineSel = ascEl('ascLine');
  if (!id) { lineSel.innerHTML = '<option value="">Choose the bill first</option>'; return; }

  lineSel.innerHTML = '<option value="">Loading…</option>';
  try {
    ascView = await apiFetch('/assets/capitalise/purchase/' + encodeURIComponent(id));
  } catch (error) {
    lineSel.innerHTML = '<option value="">Could not read that bill</option>';
    ascError((error && error.message) || 'That purchase could not be read.');
    return;
  }

  const lines = (ascView && ascView.lines) || [];
  if (!lines.length) { lineSel.innerHTML = '<option value="">This bill has no lines</option>'; return; }

  lineSel.innerHTML = '<option value="">Choose a line…</option>' + lines.map((l, i) => {
    // A line already capitalised off the bill is shown as taken rather
    // than hidden: "where did it go" is a fair question, and the answer
    // is the asset number.
    const taken = ascMode === 'purchase' && l.already_capitalised;
    return '<option value="' + i + '"' + (taken ? ' disabled' : '') + '>'
      + asEsc(l.product_name) + ' — ' + l.quantity + ' × ' + asMoney(l.rate)
      + (taken ? '  (already ' + asEsc(l.capitalised_as) + ')' : '') + '</option>';
  }).join('');
}

function ascCurrentLine() {
  const i = ascVal('ascLine');
  if (i === '' || !ascView) return null;
  return ascView.lines[Number(i)] || null;
}

function onCapLineChange() {
  ascError('');
  const line = ascCurrentLine();
  if (!line) {
    ascShow('ascUnitsWrap', false); ascShow('ascQtyWrap', false); ascShow('ascFiguresWrap', false);
    ascEl('ascLineHint').textContent = '';
    return;
  }

  if (!ascVal('ascName')) ascSet('ascName', line.product_name || '');

  const units = line.units || [];
  const tracked = units.length > 0;
  ascEl('ascLineHint').textContent = line.product_id
    ? (tracked ? 'Tracked unit by unit — choose which ones.' : 'Counted stock.')
    : 'No product on this line, so no stock moves. The cost is still recorded.';

  ascShow('ascUnitsWrap', tracked);
  ascShow('ascQtyWrap', !tracked && !!line.product_id);

  if (tracked) {
    ascEl('ascUnits').innerHTML = units.map(u => {
      const free = u.status === 'AVAILABLE';
      return '<label class="as-unit' + (free ? '' : ' as-unit-taken') + '">'
        + '<input type="checkbox" value="' + asEsc(u.id) + '"' + (free ? '' : ' disabled')
        + ' onchange="renderCapFigures()">'
        + '<span>' + asEsc(u.serial_no) + '</span>'
        + (free ? '' : '<span class="as-sub">'
          + (u.capitalised_as ? 'already ' + asEsc(u.capitalised_as) : asEsc(u.status.toLowerCase()))
          + '</span>')
        + '</label>';
    }).join('') || '<div class="text-muted">No units from this bill are on the shelf.</div>';
  } else {
    // Off a bill the whole line is the default, because "this line is a
    // machine" is what capitalising it means. Off the shelf there is no
    // sensible default, so the box starts empty.
    ascSet('ascUnitCount', ascMode === 'purchase' ? line.quantity : '');
    ascEl('ascQtyHint').textContent = 'The bill brought in ' + line.quantity + '.';
  }
  renderCapFigures();
}

function ascChosenUnits() {
  return Array.from(ascEl('ascUnits')?.querySelectorAll('input:checked') || []).map(i => i.value);
}

// What will be recorded, shown before it is. Every figure is a share of
// the purchase line; none of it is typed.
function renderCapFigures() {
  const line = ascCurrentLine();
  if (!line) { ascShow('ascFiguresWrap', false); return; }

  const tracked = (line.units || []).length > 0;
  const units = tracked ? ascChosenUnits().length : Number(ascVal('ascUnitCount') || 0);
  if (!units || units <= 0) { ascShow('ascFiguresWrap', false); return; }

  const share = line.quantity ? units / line.quantity : 0;
  const taxable = Math.round(line.taxable_value * share * 100) / 100;
  const gst = Math.round(line.gst_amount * share * 100) / 100;
  const inCost = ascVal('ascItc') === 'not_claimed_gst_in_cost';
  const cost = inCost ? Math.round((taxable + gst) * 100) / 100 : taxable;

  ascEl('ascFigures').innerHTML =
    '<span>Units: <b>' + units + '</b></span>'
    + '<span>Taxable value: <b>' + asMoney(taxable) + '</b></span>'
    + '<span>GST ' + line.gst_percentage + '%: <b>' + asMoney(gst) + '</b></span>'
    + '<span>Capitalised cost: <b>' + asMoney(cost) + '</b></span>'
    + (tracked && units > 1 ? '<span class="as-sub">' + units + ' separate assets, one per unit.</span>' : '')
    + (inCost ? '<span class="as-sub">The GST is in the cost because it was not claimed.</span>' : '');
  ascShow('ascFiguresWrap', true);
}

async function saveCapitaliseForm() {
  if (ascSaving) return;
  ascError('');

  const line = ascCurrentLine();
  if (!ascVal('ascPurchase')) return ascError('Choose the bill the goods came in on.');
  if (!line) return ascError('Choose which line of the bill.');
  if (!ascVal('ascName').trim()) return ascError('Give the asset a name.');

  const tracked = (line.units || []).length > 0;
  const serialIds = tracked ? ascChosenUnits() : [];
  if (tracked && !serialIds.length) return ascError('Choose at least one unit.');
  if (!tracked && line.product_id && !Number(ascVal('ascUnitCount'))) {
    return ascError('Say how many units.');
  }

  const body = {
    purchase_id: ascVal('ascPurchase'),
    line_key: line.line_key,
    name: ascVal('ascName').trim(),
    category_id: ascVal('ascCategory') || null,
    location_id: ascVal('ascLocation') || null,
    in_service_date: ascVal('ascInService') || null,
    asset_tag: ascVal('ascTag').trim() || null,
    notes: ascVal('ascNotes').trim() || null,
    itc_treatment: ascVal('ascItc') || 'for_review',
    intended_use: ascVal('ascUse') || null,
    itc_claimed_period: ascVal('ascPeriod') || null
  };
  if (tracked) body.serial_ids = serialIds;
  else if (line.product_id) body.units = Number(ascVal('ascUnitCount'));

  ascSaving = true;
  const btn = ascEl('ascSaveBtn');
  if (btn) btn.disabled = true;
  try {
    const path = ascMode === 'stock' ? '/assets/capitalise/stock' : '/assets/capitalise/purchase-line';
    const res = await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
    const made = (res && res.assets) || [];
    showToast(made.length === 1
      ? made[0].asset_number + ' created.'
      : made.length + ' assets created (' + made.map(a => a.asset_number).join(', ') + ').');
    closeCapitaliseForm();
    await loadAssets();
  } catch (error) {
    // Shown in the form, not as a toast: the refusals here say which line
    // or which unit, and that is the thing to read before trying again.
    ascError((error && error.message) || 'That could not be capitalised.');
  } finally {
    ascSaving = false;
    if (btn) btn.disabled = false;
  }
}

// ── The ITC review ───────────────────────────────────────────────────
//
// What a CA actually asks for: every capitalised asset with the figures
// recorded at capitalisation, so the input tax position can be decided
// and then recorded back here. Written as CSV on purpose - the register
// loads neither XLSX nor export.js, and pulling a spreadsheet library
// onto this page to write eleven columns would be a dependency bought
// for nothing. Every spreadsheet opens CSV.
//
// It exports the rows NOW LISTED, not the whole register: the filters
// above it are the report's parameters, which is why the ITC filter sits
// beside the button. Assets never capitalised are left out - they have
// no tax position to review - and the export says so when that empties
// the list.
const AS_ITC_EXPORT_LABEL = {
  claimed_as_input: 'Claimed as an input',
  claimed_as_capital_goods: 'Claimed as capital goods',
  not_claimed_gst_in_cost: 'Not claimed - GST added to cost',
  blocked_17_5: 'Blocked under s.17(5)',
  for_review: 'STILL TO BE REVIEWED'
};
const AS_USE_EXPORT_LABEL = {
  wholly_taxable: 'Wholly taxable',
  mixed: 'Taxable and exempt (Rule 43)',
  exempt: 'Exempt',
  non_business: 'Non-business / personal'
};

function asCsvCell(v) {
  const s = v == null ? '' : String(v);
  // Quoted whenever it could otherwise break a column, and a quote inside
  // is doubled, which is what CSV requires. A leading =, +, - or @ is
  // prefixed with a quote so a spreadsheet treats it as text rather than
  // as a formula - a vendor named "=HYPERLINK(...)" must not execute.
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}

function exportItcReview() {
  const rows = (asRows || []).filter(r => r.capitalised_from);
  if (!rows.length) {
    showToast('No capitalised assets in the current list. Clear the filters, or capitalise a purchase first.');
    return;
  }

  const head = ['Asset number', 'Name', 'Category', 'Capitalised from', 'Purchase date',
    'Vendor', 'Bill reference', 'Taxable value', 'GST %', 'GST amount',
    'Capitalised cost', 'ITC treatment', 'ITC claimed in', 'Intended use',
    'Note for the CA', 'In service from', 'Location', 'Status'];

  const body = rows.map(r => [
    r.asset_number, r.name, r.category_name || '',
    r.capitalised_from === 'stock' ? 'Issued out of stock' : 'Purchase bill',
    String(r.purchase_date || '').slice(0, 10),
    r.vendor_name || '', r.invoice_reference || '',
    r.purchase_taxable_value == null ? '' : Number(r.purchase_taxable_value).toFixed(2),
    r.purchase_gst_percentage == null ? '' : Number(r.purchase_gst_percentage),
    r.purchase_gst_amount == null ? '' : Number(r.purchase_gst_amount).toFixed(2),
    // The cost as the register holds it. NOT recomputed here: whether the
    // GST was added to the cost was decided at capitalisation, and a
    // second opinion from the browser is how two numbers start to differ.
    Number(r.purchase_cost || 0).toFixed(2),
    AS_ITC_EXPORT_LABEL[r.itc_treatment] || r.itc_treatment || '',
    r.itc_claimed_period || '',
    AS_USE_EXPORT_LABEL[r.intended_use] || r.intended_use || '',
    r.itc_note || '',
    String(r.in_service_date || '').slice(0, 10),
    r.location_code ? r.location_name + ' (' + r.location_code + ')' : (r.location_name || ''),
    r.status || ''
  ]);

  const csv = [head, ...body].map(line => line.map(asCsvCell).join(',')).join('\r\n');
  // The BOM is what makes Excel read this as UTF-8 rather than as the
  // local codepage, which is the difference between ₹ and a pair of
  // mojibake characters in every row.
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ITC-review-assets-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast(rows.length + ' capitalised asset' + (rows.length === 1 ? '' : 's') + ' exported.');
}
