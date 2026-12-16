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

  renderAssetSource();
}

// ── Where it came from ───────────────────────────────────────────────
//
// The provenance of a capitalised asset, in words. Shown ONLY when
// capitalised_from is set: a hand-typed asset has no bill, no product
// and no unit behind it, and a card full of dashes would invite the
// reader to believe the link exists and is simply empty.
//
// None of these figures is re-derived here. purchase_taxable_value,
// purchase_gst_amount and the ITC fields were written once, at the
// moment of capitalisation, from the purchase line as it then stood.
// That is the point of storing them: a bill edited afterwards must not
// silently rewrite what this asset says it was capitalised at.
const AD_CAP_FROM_LABEL = {
  purchase: 'A purchase bill',
  stock: 'Issued out of stock'
};
// The same five words the API accepts (ITC_TREATMENTS in
// routes/assets.js) and the same four uses (INTENDED_USES), spelled as a
// person would read them. The vocabulary is validated on the server and
// is still before the CA, so this map is kept deliberately thin: an
// unknown value falls through to the stored word rather than being
// silently relabelled.
const AD_ITC_LABEL = {
  claimed_as_input: 'ITC claimed as an input',
  claimed_as_capital_goods: 'ITC claimed as capital goods',
  not_claimed_gst_in_cost: 'Not claimed — GST added to the cost',
  blocked_17_5: 'Blocked under s.17(5)',
  for_review: 'Still to be reviewed'
};
const AD_USE_LABEL = {
  wholly_taxable: 'Wholly for taxable supplies',
  mixed: 'Taxable and exempt (Rule 43)',
  exempt: 'Exempt supplies',
  non_business: 'Non-business / personal'
};

function renderAssetSource() {
  const a = adAsset;
  const card = adEl('adSourceCard');
  if (!card || !a) return;
  if (!a.capitalised_from) { card.classList.add('d-none'); return; }
  card.classList.remove('d-none');

  const fromStock = a.capitalised_from === 'stock';
  adText('adSourceNote', fromStock
    ? 'This asset was issued out of inventory for the company’s own use. '
      + 'The quantity left stock as a consumption movement; the figures below are '
      + 'the ones recorded at that moment and are not re-read from the bill.'
    : 'This asset was capitalised off a purchase bill. The figures below are the '
      + 'ones recorded at that moment and are not re-read from the bill, so '
      + 'editing the purchase later cannot change what this asset says it cost.');

  adText('adfCapFrom', AD_CAP_FROM_LABEL[a.capitalised_from] || a.capitalised_from);
  // The bill number links back to the purchase it came from when there is
  // one. purchase_id is ON DELETE SET NULL, so a deleted bill leaves the
  // asset standing with its figures intact and nothing to link to - which
  // is why the link is drawn from the id and not from the number.
  const billEl = adEl('adfSourceBill');
  if (billEl) {
    billEl.innerHTML = a.purchase_number
      ? (a.purchase_id
        ? '<a href="purchases.html?id=' + encodeURIComponent(a.purchase_id) + '">'
          + adEsc(a.purchase_number) + '</a>'
        : adEsc(a.purchase_number))
      : '<span class="text-muted">—</span>';
  }
  adText('adfSourceBillDate', adDay(a.source_bill_date) ? adShowDate(a.source_bill_date) : '');
  adText('adfSourceProduct', a.product_name);
  // The unit that left the shelf. A serialised product names the serial;
  // a counted one has no unit identity, and says so rather than leaving
  // a dash a reader would read as missing data.
  adText('adfSourceSerial', a.serial_no
    ? a.serial_no + (a.serial_status === 'IN_USE' ? '' : ' (' + String(a.serial_status || '').toLowerCase() + ')')
    : (a.product_name ? 'Counted stock — no serial' : ''));

  adText('adfTaxable', a.purchase_taxable_value == null ? '' : adMoney(a.purchase_taxable_value));
  const gstPct = a.purchase_gst_percentage;
  adText('adfGst', a.purchase_gst_amount == null
    ? ''
    : adMoney(a.purchase_gst_amount) + (gstPct == null ? '' : ' (' + Number(gstPct) + '%)'));

  adText('adfItc', AD_ITC_LABEL[a.itc_treatment] || a.itc_treatment);
  adText('adfItcPeriod', a.itc_claimed_period);
  adText('adfIntendedUse', AD_USE_LABEL[a.intended_use] || a.intended_use);
  adText('adfCapAt', a.capitalised_at ? new Date(a.capitalised_at).toLocaleString() : '');
  adText('adfCapBy', a.capitalised_by_name);

  const noteWrap = adEl('adItcNoteWrap');
  if (noteWrap) {
    if (a.itc_note) { noteWrap.classList.remove('d-none'); adText('adfItcNote', a.itc_note); }
    else noteWrap.classList.add('d-none');
  }

  // Reversal is the DELETE permission, not the edit one, because that is
  // literally what it does: the asset row goes, the stock comes back and
  // a unit in use returns to the shelf, in one transaction on the server.
  const mayDelete = typeof canAccess === 'function' ? canAccess('assets', 'delete') : true;
  const wrap = adEl('adReverseWrap');
  if (wrap && mayDelete) {
    wrap.classList.remove('d-none');
    adText('adReverseHint', fromStock
      ? 'The quantity goes back into stock.'
      : 'The quantity goes back into stock and the bill is left untouched.');
  }
}

// Undo a capitalisation. This calls the SAME endpoint as the register's
// delete, because the server already does the whole job there: it writes
// the reversing stock movement, releases a unit in use, audits both, and
// then removes the asset - in one transaction, so a half-done reversal
// is not a state this can reach.
async function adReverse() {
  const a = adAsset;
  if (!a) return;
  const ok = confirm('Reverse ' + a.asset_number + ' (' + a.name + ')?\n\n'
    + 'The quantity it took out of stock comes back, a unit in use returns to the '
    + 'shelf, and this asset is removed from the register.\n\n'
    + 'Its audit trail is kept. This cannot be undone.');
  if (!ok) return;

  const btn = document.querySelector('#adReverseWrap .btn');
  if (btn) btn.disabled = true;
  try {
    const out = await apiFetch('/assets/' + encodeURIComponent(a.id), { method: 'DELETE' });
    const back = out && out.reversed;
    if (typeof showToast === 'function') {
      showToast(a.asset_number + ' reversed'
        + (back && back.stock_returned ? ' — ' + back.stock_returned + ' back in stock.' : '.'));
    }
    window.location.href = 'assets.html';
  } catch (error) {
    if (btn) btn.disabled = false;
    if (typeof handleApiError === 'function') handleApiError(error, 'reversing the capitalisation');
  }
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
