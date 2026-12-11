// =============================================
// One asset — its details and its audit history
// =============================================
// Reached from the register (assets.html) as asset.html?id=<uuid>.
//
// The audit trail is read from document_audit_log through the generic
// table router, which serves it READ-ONLY (routes/generic.js,
// `document_audit_log: { readOnly: true }`). That is the whole reason this
// page can show a trail at all: a log the browser could edit or delete
// would not be one.
//
// The trail outlives the asset on purpose — document_audit_log holds no
// foreign key to it — so a deleted asset's history is still answerable.
//
// Editing does NOT happen here. The Edit button sends the person back to
// the register with ?edit=<id>, which opens the one form that already
// exists there. Putting a second copy of that form's markup on this page
// would be a second place for its fields and rules to drift, which is the
// duplication this module was designed to avoid.

let adId = null;
// WHOSE data this page reads. /auth/me returns BOTH ids: `id` is the
// person signed in, `account_owner_id` is the company they are signed in
// to. They are the same value for an Admin and different for an employee,
// and every tenant-scoped read has to use the company one. The generic
// table router scopes each read to the company already and then ANDs on
// whatever eq_ filter arrives, so sending the person's id asks for rows
// where user_id is the company AND the employee at once - which nothing
// can satisfy. An employee would get an empty category and vendor picker
// and never be told why.
let adOwnerId = null;
let adAsset = null;

function adEl(id) { return document.getElementById(id); }
function adEsc(v) { return typeof escItemHtml === 'function' ? escItemHtml(v) : String(v == null ? '' : v); }
function adDay(v) { return String(v || '').slice(0, 10); }
function adShowDate(v) {
  const d = adDay(v);
  return d && typeof formatDate === 'function' ? formatDate(d) : (d || '—');
}
function adMoney(n) {
  const v = Number(n) || 0;
  return typeof formatCurrency === 'function' ? formatCurrency(v) : v.toFixed(2);
}
function adText(id, value) {
  const el = adEl(id);
  if (!el) return;
  const v = value == null || value === '' ? '' : String(value);
  el.innerHTML = v ? adEsc(v) : '<span class="text-muted">—</span>';
}

// The same five states the register shows, labelled and badged the same
// way. Declared here rather than borrowed from assets.js, which this page
// does not load: five strings is a smaller cost than pulling in another
// page's whole controller for one function.
const AD_STATUS_LABEL = {
  active: 'Active',
  idle: 'Idle',
  under_repair: 'Under repair',
  transferred: 'Transferred',
  disposed: 'Disposed'
};
const AD_STATUS_BADGE = {
  active: 'badge-success',
  idle: 'badge-warning',
  under_repair: 'badge-orange',
  transferred: 'badge-secondary',
  disposed: 'badge-secondary'
};
function adStatusBadge(status) {
  const key = String(status || '').toLowerCase();
  return '<span class="badge ' + (AD_STATUS_BADGE[key] || 'badge-secondary') + '">'
    + adEsc(AD_STATUS_LABEL[key] || key || '\u2014') + '</span>';
}

function adQueryId() {
  const raw = new URLSearchParams(window.location.search).get('id') || '';
  // Checked here so a malformed link fails as a clear message rather than
  // as a 400 from the API. The server checks it again regardless.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}

function adFail(message) {
  const box = adEl('adMissing');
  if (box) { box.textContent = message; box.classList.remove('d-none'); }
  adEl('adBody')?.classList.add('d-none');
}

async function initAssetDetail() {
  const user = await requireAuth();
  if (!user) return;
  adOwnerId = user.account_owner_id || user.id;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);

  adId = adQueryId();
  if (!adId) {
    adFail('No asset was named in this link. Open one from the Asset Register.');
    return;
  }
  await loadAssetDetail();
}

async function loadAssetDetail() {
  try {
    adAsset = await apiFetch('/assets/' + encodeURIComponent(adId));
  } catch (error) {
    // 404 is an ordinary answer here — a deleted asset, or one belonging
    // to another company — and says so plainly rather than as an error
    // toast on an empty page.
    const status = error && error.status;
    if (status === 404) {
      adFail('That asset was not found. It may have been deleted, '
        + 'or it belongs to a different account.');
      return;
    }
    adFail('Could not load this asset. Reload the page to try again.');
    if (typeof handleApiError === 'function') handleApiError(error, 'loading the asset');
    return;
  }
  renderAssetDetail();
  await loadAssetTrail();
}

function renderAssetDetail() {
  const a = adAsset;
  if (!a) return;
  adEl('adBody')?.classList.remove('d-none');
  adEl('adMissing')?.classList.add('d-none');

  document.title = a.asset_number + ' ' + a.name + ' - GST Management System';
  adText('adPageTitle', a.asset_number);
  adText('adName', a.name);
  adText('adNumber', a.asset_number);
  const badge = adEl('adStatusBadge');
  if (badge) badge.innerHTML = adStatusBadge(a.status);

  adText('adfName', a.name);
  adText('adfNumber', a.asset_number);
  adText('adfCategory', a.category_name);
  adText('adfTag', a.asset_tag);
  adText('adfSerial', a.serial_number);
  adText('adfLocation', a.location_code ? a.location_name + ' (' + a.location_code + ')' : a.location_name);
  const statusEl = adEl('adfStatus');
  if (statusEl) statusEl.innerHTML = adStatusBadge(a.status);

  adText('adfPurchaseDate', adDay(a.purchase_date) ? adShowDate(a.purchase_date) : '');
  adText('adfCost', adMoney(a.purchase_cost));
  adText('adfVendor', a.vendor_name);
  adText('adfInvoiceRef', a.invoice_reference);
  adText('adfInService', adDay(a.in_service_date) ? adShowDate(a.in_service_date) : '');
  adText('adfNotes', a.notes);

  const mayEdit = typeof canAccess === 'function' ? canAccess('assets', 'edit') : true;
  if (mayEdit) adEl('adEditBtn')?.classList.remove('d-none');
}

// Back to the register, with this asset's form already open. The register
// owns the form; this page owns the view.
function adEdit() {
  if (!adAsset) return;
  window.location.href = 'assets.html?edit=' + encodeURIComponent(adAsset.id);
}

// ── The audit trail ──────────────────────────────────────────────────
const AD_ACTION_LABEL = {
  created: 'Added to the register',
  updated: 'Edited',
  cancelled: 'Cancelled',
  deleted: 'Deleted'
};

// Field names as a person would read them. Anything not listed falls back
// to the column name with its underscores removed, which is honest rather
// than blank.
const AD_FIELD_LABEL = {
  name: 'Asset name',
  category_id: 'Category',
  category_name: 'Category',
  asset_tag: 'Asset tag',
  serial_number: 'Serial number',
  purchase_date: 'Purchase date',
  purchase_cost: 'Purchase cost',
  vendor_id: 'Vendor',
  vendor_name: 'Vendor name',
  invoice_reference: 'Bill reference',
  in_service_date: 'In service from',
  location_id: 'Location',
  status: 'Status',
  notes: 'Notes'
};

function adFieldLabel(col) {
  return AD_FIELD_LABEL[col] || String(col || '').replace(/_/g, ' ');
}

function adShowValue(col, v) {
  if (v === null || v === undefined || v === '') return '—';
  if (col.endsWith('_date')) return adShowDate(v);
  if (col === 'purchase_cost') return adMoney(v);
  if (col === 'status') return AD_STATUS_LABEL[String(v)] || String(v).replace(/_/g, ' ');
  // An id on its own tells a person nothing, so it is named as a change
  // without pretending the raw uuid is readable.
  if (col.endsWith('_id')) return 'changed';
  return String(v);
}

async function loadAssetTrail() {
  const host = adEl('adTrail');
  if (!host) return;
  host.innerHTML = '<li class="text-muted">Loading&hellip;</li>';

  // Filtered on BOTH the table and the id. The id alone would be enough
  // today because a uuid is unique, but the table is what says these rows
  // are about an asset rather than something else that happened to share
  // an id, and the router scopes every read to this account regardless.
  const res = await _supabase.from('document_audit_log').select('*')
    .eq('user_id', adOwnerId)
    .eq('document_table', 'assets')
    .eq('document_id', adId)
    .order('created_at', { ascending: false });

  if (res.error) {
    host.innerHTML = '<li class="text-muted">Could not load the history.</li>';
    return;
  }
  const rows = res.data || [];
  if (!rows.length) {
    host.innerHTML = '<li class="text-muted">No history recorded for this asset.</li>';
    return;
  }

  host.innerHTML = rows.map((r) => {
    const action = String(r.action || '').toLowerCase();
    const when = r.created_at ? new Date(r.created_at).toLocaleString() : '';
    const changes = (r.changes && typeof r.changes === 'object') ? r.changes : {};
    const keys = Object.keys(changes);

    let detail = '';
    if (action === 'updated') {
      detail = keys.length
        ? '<div class="ad-change">' + keys.map((k) => {
          const c = changes[k] || {};
          return adEsc(adFieldLabel(k)) + ': <code>' + adEsc(adShowValue(k, c.from))
            + '</code> &rarr; <code>' + adEsc(adShowValue(k, c.to)) + '</code>';
        }).join('<br>') + '</div>'
        // An edit that changed nothing is recorded as one, with an empty
        // change set, so the trail does not claim a change that did not
        // happen.
        : '<div class="ad-change text-muted">Saved with no changes.</div>';
    } else if (keys.length) {
      detail = '<div class="ad-change text-muted">'
        + keys.map(k => adEsc(adFieldLabel(k)) + ': ' + adEsc(adShowValue(k, changes[k]))).join(' &middot; ')
        + '</div>';
    }

    return '<li class="ad-' + adEsc(action) + '">'
      + '<b>' + adEsc(AD_ACTION_LABEL[action] || action) + '</b>'
      + (r.document_number ? ' <span class="ad-when">' + adEsc(r.document_number) + '</span>' : '')
      + '<div class="ad-when">' + adEsc(when) + '</div>'
      + detail
      + '</li>';
  }).join('');
}
