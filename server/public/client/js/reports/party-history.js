// =============================================
// Party-wise Transaction History — every document a vendor or a customer
// is on, with its product lines, and the trend behind them
// =============================================
//
// Three tabs over five read-only endpoints under /api/reports/party/*.
// Like js/reports/product-sales.js, the browser aggregates nothing: it
// asks for a party and a date range and draws what Postgres returns. That
// is what keeps this page the same speed for a vendor with four purchases
// and one with four thousand.
//
// WHY THE TOTALS ON THIS PAGE COME FROM THE SERVER'S `summary` AND NEVER
// FROM THE ROWS ON SCREEN. transport_charge and transport_gst_amount are
// stored on the purchase/invoice HEADER and have no equivalent column in
// purchase_items or invoice_items, and round_off is not stored at all. So
// adding up the line rows gives less than the document was actually billed
// for the moment any delivery was charged. The rows are the detail; the
// header is the money. Totalling the visible rows would also change the
// answer as you turned the page, which is how a party balance becomes
// something nobody trusts.
//
// The transport row inside each document group exists so that what is on
// screen reconciles to the document total a user is holding in their hand.
// It is drawn from the header's own two columns and is labelled, so it
// cannot be mistaken for a product that was never sold.

let phTab = 'purchase';

// Per-tab state. `party` is whatever identifies the selected party for the
// endpoint: a vendor id or name, or a customer name + phone.
const phState = {
  purchase: { parties: [], party: null, payload: null, page: 1 },
  sales:    { parties: [], party: null, payload: null, page: 1 },
  trend:    { payload: null, chart: null },
  category: { payload: null, chart: null }
};

const PH_PAGE_SIZE = 25;

function phEsc(v) { return (v || '').toString().replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function phMoney(n) { return '&#8377;' + formatNum(Number(n) || 0); }
function phNum(n) {
  const v = Number(n) || 0;
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
}
function phVal(id) { return (document.getElementById(id)?.value || '').trim(); }
function phSet(id, html) { const el = document.getElementById(id); if (el) el.innerHTML = html; }

async function initPartyHistory() {
  const user = await requireAuth();
  if (!user) return;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);
  // No applyAccessControl() call here: requireAuth() above already ran it
  // and returned null if this account may not open the page, so calling it
  // again would only repeat the sidebar walk.
  phTabClick('purchase');
}

function phTabClick(tab) {
  phTab = tab;
  const order = ['purchase', 'sales', 'trend', 'category'];
  const i = order.indexOf(tab);
  document.querySelectorAll('.tab-btn').forEach((b, n) => b.classList.toggle('active', n === i));
  document.querySelectorAll('.tab-pane').forEach((p, n) => p.classList.toggle('active', n === i));
  // Loaded on first view rather than all three up front: a page that fires
  // five queries before the user has chosen anything is slower for nobody's
  // benefit.
  if (tab === 'trend' && !phState.trend.payload) phLoadTrend();
  if (tab === 'category' && !phState.category.payload) phLoadCategory();
}

// ── The date range, shared by all three tabs ─────────────────────────
//
// Sent only when set. An empty range means "everything", which is what a
// history page should open on.
function phRangeQuery(fromId, toId) {
  const q = [];
  const from = phVal(fromId);
  const to = phVal(toId);
  if (from) q.push('from=' + encodeURIComponent(from));
  if (to) q.push('to=' + encodeURIComponent(to));
  return q;
}

function phRangeInvalid(fromId, toId) {
  const from = phVal(fromId);
  const to = phVal(toId);
  if (from && to && from > to) {
    showToast('The "from" date is after the "to" date.', 'error');
    return true;
  }
  return false;
}

// ── Purchase tab ─────────────────────────────────────────────────────

async function phSearchVendors() {
  if (phRangeInvalid('phPFrom', 'phPTo')) return;
  const q = phRangeQuery('phPFrom', 'phPTo');
  const search = phVal('phPSearch');
  if (search) q.push('search=' + encodeURIComponent(search));
  phSet('phPParties', '<p class="text-muted-sm"><i class="fas fa-spinner fa-spin"></i> Searching vendors&hellip;</p>');
  try {
    const res = await apiFetch('/reports/party/vendors' + (q.length ? '?' + q.join('&') : ''));
    phState.purchase.parties = res.parties || [];
    phRenderParties('purchase');
  } catch (e) { handleApiError(e, 'Could not search vendors'); phSet('phPParties', ''); }
}

async function phSelectVendor(index) {
  const p = phState.purchase.parties[index];
  if (!p) return;
  phState.purchase.party = p;
  phState.purchase.page = 1;
  await phLoadPurchases(1);
}

async function phLoadPurchases(page) {
  const p = phState.purchase.party;
  if (!p) return;
  const q = phRangeQuery('phPFrom', 'phPTo');
  // The id when there is one, the name when there is not -- exactly the
  // same choice the server's own grouping made for this party.
  if (p.vendor_id) q.push('vendor_id=' + encodeURIComponent(p.vendor_id));
  else q.push('vendor_name=' + encodeURIComponent(p.vendor_name || ''));
  q.push('page=' + page, 'size=' + PH_PAGE_SIZE);
  phSet('phPBody', '<tr><td colspan="13" class="table-loading-row"><i class="fas fa-spinner fa-spin table-loading-icon"></i>Loading purchases&hellip;</td></tr>');
  try {
    const res = await apiFetch('/reports/party/purchases?' + q.join('&'));
    phState.purchase.payload = res;
    phState.purchase.page = page;
    phRenderHistory('purchase');
  } catch (e) { handleApiError(e, 'Could not load the vendor history'); }
}

// ── Sales tab ────────────────────────────────────────────────────────

async function phSearchCustomers() {
  if (phRangeInvalid('phSFrom', 'phSTo')) return;
  const q = phRangeQuery('phSFrom', 'phSTo');
  const search = phVal('phSSearch');
  if (search) q.push('search=' + encodeURIComponent(search));
  phSet('phSParties', '<p class="text-muted-sm"><i class="fas fa-spinner fa-spin"></i> Searching customers&hellip;</p>');
  try {
    const res = await apiFetch('/reports/party/customers' + (q.length ? '?' + q.join('&') : ''));
    phState.sales.parties = res.parties || [];
    phRenderParties('sales');
  } catch (e) { handleApiError(e, 'Could not search customers'); phSet('phSParties', ''); }
}

async function phSelectCustomer(index) {
  const p = phState.sales.parties[index];
  if (!p) return;
  phState.sales.party = p;
  phState.sales.page = 1;
  await phLoadSales(1);
}

async function phLoadSales(page) {
  const p = phState.sales.party;
  if (!p) return;
  const q = phRangeQuery('phSFrom', 'phSTo');
  // BOTH halves, ALWAYS -- including when one of them is empty. The pair is
  // the whole identity of a customer, because neither invoice table has a
  // customer_id. Omitting an empty half used to let the server read it as
  // "any value", so the blank-phone group opened every invoice under that
  // name and the totals here disagreed with the row that was clicked.
  // An empty string is a real answer: "billed with no number".
  q.push('name=' + encodeURIComponent(p.customer_name || ''));
  q.push('phone=' + encodeURIComponent(p.phone || ''));
  q.push('page=' + page, 'size=' + PH_PAGE_SIZE);
  phSet('phSBody', '<tr><td colspan="13" class="table-loading-row"><i class="fas fa-spinner fa-spin table-loading-icon"></i>Loading invoices&hellip;</td></tr>');
  try {
    const res = await apiFetch('/reports/party/sales?' + q.join('&'));
    phState.sales.payload = res;
    phState.sales.page = page;
    phRenderHistory('sales');
  } catch (e) { handleApiError(e, 'Could not load the customer history'); }
}

// ── The party picker, both tabs ──────────────────────────────────────

function phRenderParties(which) {
  const purchase = which === 'purchase';
  const target = purchase ? 'phPParties' : 'phSParties';
  const list = phState[which].parties;
  if (!list.length) {
    phSet(target, '<p class="text-muted-sm">No ' + (purchase ? 'vendor' : 'customer')
      + ' found for that search and date range.</p>');
    return;
  }
  const rows = list.map((p, i) => {
    const name = purchase
      ? (p.vendor_name || '(unnamed vendor)')
      : (p.customer_name || (p.phone ? 'Phone ' + p.phone : '(unnamed)'));
    const sub = [p.phone, purchase ? p.gstin : null].filter(Boolean).join(' &middot; ');
    // Two parties that share a name are two groups here and cannot be told
    // apart by name alone, because neither invoice table has a customer_id.
    // Said plainly rather than quietly merged.
    const warn = (!purchase && Number(p.same_name_groups) > 1)
      ? ' <span class="badge badge-orange" title="This name was billed under more than one phone number, and invoices carry no customer id - these may or may not be the same person.">same name &times;'
        + p.same_name_groups + '</span>'
      : '';
    const fn = purchase ? 'phSelectVendor' : 'phSelectCustomer';
    return '<tr>'
      + '<td class="fw-600">' + phEsc(name) + warn + '</td>'
      + '<td class="text-muted-sm">' + phEsc(sub) + '</td>'
      + '<td class="text-right">' + p.document_count + '</td>'
      + '<td class="text-right fw-700 text-primary-dark">' + phMoney(p.total_billed) + '</td>'
      + '<td class="text-right">' + phMoney(p.total_paid) + '</td>'
      + '<td class="text-right ' + (Number(p.outstanding) > 0 ? 'text-danger' : '') + '">' + phMoney(p.outstanding) + '</td>'
      + '<td>' + (p.last_date ? formatDate(p.last_date) : '&mdash;') + '</td>'
      + '<td><button type="button" class="btn btn-primary btn-sm" onclick="' + fn + '(' + i + ')">'
      + '<i class="fas fa-list"></i> History</button></td>'
      + '</tr>';
  }).join('');
  phSet(target,
    '<div class="table-wrapper" style="max-height:300px;overflow-y:auto">'
    + '<table class="data-table"><thead><tr>'
    + '<th>' + (purchase ? 'Vendor' : 'Customer') + '</th><th>Phone / GSTIN</th>'
    + '<th class="text-right">Docs</th><th class="text-right">Total Billed</th>'
    + '<th class="text-right">' + (purchase ? 'Paid' : 'Received') + '</th>'
    + '<th class="text-right">Outstanding</th><th>Last</th><th></th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table></div>');
}

// ── The history table, both tabs ─────────────────────────────────────

function phRenderHistory(which) {
  const purchase = which === 'purchase';
  const res = phState[which].payload;
  if (!res) return;
  const s = res.summary || {};
  const party = phState[which].party || {};
  const name = purchase
    ? (party.vendor_name || '(unnamed vendor)')
    : (party.customer_name || (party.phone ? 'Phone ' + party.phone : '(unnamed)'));

  phSet(purchase ? 'phPWho' : 'phSWho', phEsc(name)
    + (party.phone ? ' <span class="text-muted-sm">&middot; ' + phEsc(party.phone) + '</span>' : ''));

  // Every figure here is the server's, over the whole range, from document
  // headers. None of it is derived from the rows below.
  const cards = [
    ['Total ' + (purchase ? 'Purchases' : 'Sales'), s.total_billed, 'fa-file-invoice', 'blue'],
    [purchase ? 'Total Paid' : 'Total Received', s.total_paid, 'fa-hand-holding-dollar', 'green'],
    ['Outstanding', s.outstanding, 'fa-triangle-exclamation', Number(s.outstanding) > 0 ? 'red' : 'teal'],
    ['Transport + its GST',
      (Number(s.total_transport_charge) || 0) + (Number(s.total_transport_gst) || 0),
      'fa-truck', 'purple']
  ];
  phSet(purchase ? 'phPCards' : 'phSCards', cards.map(([label, value, icon, colour]) =>
    '<div class="stat-card border-' + colour + '">'
    + '<div class="stat-icon ' + colour + '"><i class="fas ' + icon + '"></i></div>'
    + '<div class="stat-info"><div class="stat-label">' + label + '</div>'
    + '<div class="stat-value">' + phMoney(value) + '</div></div></div>').join('')
    + '<div class="stat-card border-blue"><div class="stat-icon blue"><i class="fas fa-hashtag"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Documents</div>'
    + '<div class="stat-value">' + (s.document_count || 0) + '</div></div></div>');

  // The ledger cross-check, stated either way. Silence would mean the user
  // has to take the figure on trust.
  const led = res.ledger || {};
  phSet(purchase ? 'phPLedger' : 'phSLedger', led.paid_matches_ledger
    ? '<div class="banner-success"><i class="fas fa-check-circle"></i><div class="banner-text">'
      + (purchase ? 'Paid' : 'Received') + ' ' + phMoney(s.total_paid)
      + ' matches the payments ledger exactly (' + (led.payment_count || 0) + ' payment'
      + ((led.payment_count === 1) ? '' : 's') + ' recorded).</div></div>'
    : '<div class="banner-warning"><i class="fas fa-triangle-exclamation"></i><div class="banner-text">'
      + 'The document headers total ' + phMoney(s.total_paid) + ' but the payments ledger totals '
      + phMoney(led.ledger_paid) + ' &mdash; a difference of '
      + phMoney((led.difference_paise || 0) / 100)
      + '. The headers are shown above. Please report this.</div></div>');

  phRenderHistoryRows(which);
}

function phRenderHistoryRows(which) {
  const purchase = which === 'purchase';
  const res = phState[which].payload;
  const rows = res.rows || [];
  const body = purchase ? 'phPBody' : 'phSBody';

  if (!rows.length) {
    phSet(body, '<tr><td colspan="13" class="empty-state">'
      + '<i class="fas fa-folder-open table-loading-icon"></i>'
      + 'No ' + (purchase ? 'purchases' : 'invoices') + ' for this party in the selected range.</td></tr>');
    phRenderHistoryPager(which);
    return;
  }

  const start = ((res.page?.page || 1) - 1) * (res.page?.size || PH_PAGE_SIZE);
  let lastDoc = null;
  let n = start;
  const html = [];

  rows.forEach((r) => {
    const newDoc = r.document_id !== lastDoc;
    // A document's transport line is emitted once, when its group ends --
    // tracked by looking ahead rather than by trusting the row order alone.
    if (newDoc && lastDoc !== null) html.push(phTransportRow(which, rows, lastDoc));
    lastDoc = r.document_id;
    n += 1;

    const kind = r.document_kind
      ? ' <span class="badge ' + (r.document_kind === 'b2b' ? 'badge-blue' : 'badge-green') + '">'
        + r.document_kind.toUpperCase() + '</span>'
      : '';
    const openHref = purchase
      ? 'purchases.html?id=' + encodeURIComponent(r.document_id)
      : 'invoice.html?id=' + encodeURIComponent(r.document_id);

    html.push('<tr' + (newDoc ? ' class="row-group-start"' : '') + '>'
      + '<td>' + n + '</td>'
      + '<td class="fw-600">' + (newDoc ? phEsc(r.document_number) + kind : '') + '</td>'
      + '<td>' + (newDoc ? formatDate(r.document_date) : '') + '</td>'
      + '<td>' + (r.product_name ? phEsc(r.product_name) : '<span class="text-muted-sm">(no line items)</span>')
      + (r.hsn_code ? ' <span class="text-muted-sm">' + phEsc(r.hsn_code) + '</span>' : '') + '</td>'
      + '<td class="text-right">' + (r.line_id ? phNum(r.quantity) + (r.unit ? ' ' + phEsc(r.unit) : '') : '&mdash;') + '</td>'
      + '<td class="text-right">' + (r.line_id ? phMoney(r.rate) : '&mdash;') + '</td>'
      + '<td class="text-right">' + (r.line_id ? (Number(r.gst_percentage) || 0) + '%' : '&mdash;') + '</td>'
      + '<td class="text-right">' + (r.line_id ? phMoney(r.gst_amount) : '&mdash;') + '</td>'
      + '<td class="text-right fw-600">' + (r.line_id ? phMoney(r.line_total) : '&mdash;') + '</td>'
      + '<td class="text-right fw-700 text-primary-dark">' + (newDoc ? phMoney(r.document_total) : '') + '</td>'
      + '<td class="text-right">' + (newDoc ? phMoney(r.document_paid) : '') + '</td>'
      + '<td>' + (newDoc ? '<span class="badge ' + paymentStatusBadge(r.payment_status) + '">'
        + paymentStatusLabel(r.payment_status) + '</span>' : '') + '</td>'
      + '<td>' + (newDoc ? '<a class="btn btn-secondary btn-sm btn-icon" href="' + openHref
        + '" title="Open the original document"><i class="fas fa-up-right-from-square"></i></a>' : '') + '</td>'
      + '</tr>');
  });
  if (lastDoc !== null) html.push(phTransportRow(which, rows, lastDoc));

  phSet(body, html.join(''));
  phRenderHistoryPager(which);
}

// Requirement 4, made visible: the freight the header carries and the GST
// on it, shown as its own labelled row so the product lines plus this row
// reconcile to the document total in the column beside them. Drawn from
// the header's columns, never recomputed.
function phTransportRow(which, rows, documentId) {
  const r = rows.find((x) => x.document_id === documentId);
  if (!r) return '';
  const charge = Number(r.transport_charge) || 0;
  const gst = Number(r.transport_gst_amount) || 0;
  if (charge <= 0 && gst <= 0) return '';
  return '<tr class="row-subtle">'
    + '<td></td><td></td><td></td>'
    + '<td><span class="badge badge-purple">Transport</span> '
    + '<span class="text-muted-sm">charge on the document, not a product line</span></td>'
    + '<td class="text-right">&mdash;</td>'
    + '<td class="text-right">' + phMoney(charge) + '</td>'
    + '<td class="text-right">&mdash;</td>'
    + '<td class="text-right">' + phMoney(gst) + '</td>'
    + '<td class="text-right fw-600">' + phMoney(charge + gst) + '</td>'
    + '<td></td><td></td><td></td><td></td></tr>';
}

function phRenderHistoryPager(which) {
  const res = phState[which].payload;
  const container = document.getElementById(which === 'purchase' ? 'phPPager' : 'phSPager');
  if (!container || !res) return;
  container.replaceChildren();
  const pages = res.page?.page_count || 1;
  const current = res.page?.page || 1;
  if (pages <= 1) return;

  // Real nodes with real listeners, for the reason documented in
  // js/pages/customer-ledger.js: a handler rebuilt from Function.toString()
  // loses everything it closed over and throws on the second page.
  const load = which === 'purchase' ? phLoadPurchases : phLoadSales;
  const button = (label, target, { disabled = false, active = false } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'page-btn' + (active ? ' active' : '');
    b.textContent = label;
    b.disabled = disabled;
    if (active) b.setAttribute('aria-current', 'page');
    b.addEventListener('click', () => load(target));
    return b;
  };
  container.appendChild(button('‹', current - 1, { disabled: current === 1 }));
  for (let i = 1; i <= pages; i++) container.appendChild(button(String(i), i, { active: i === current }));
  container.appendChild(button('›', current + 1, { disabled: current === pages }));
}

// ── Trend tab ────────────────────────────────────────────────────────

async function phLoadTrend() {
  if (phRangeInvalid('phTFrom', 'phTTo')) return;
  const q = phRangeQuery('phTFrom', 'phTTo');
  q.push('mode=' + encodeURIComponent(phVal('phTMode') || 'vendor'));
  q.push('grain=' + encodeURIComponent(phVal('phTGrain') || 'month'));
  q.push('top=' + encodeURIComponent(phVal('phTTop') || '10'));
  phSet('phTLeaders', '<tr><td colspan="5" class="table-loading-row"><i class="fas fa-spinner fa-spin table-loading-icon"></i>Loading&hellip;</td></tr>');
  try {
    const res = await apiFetch('/reports/party/trend?' + q.join('&'));
    phState.trend.payload = res;
    phRenderTrend();
  } catch (e) { handleApiError(e, 'Could not load the trend'); }
}

function phRenderTrend() {
  const res = phState.trend.payload;
  if (!res) return;
  const vendor = res.mode === 'vendor';

  phSet('phTTotals',
    '<div class="stat-card border-blue"><div class="stat-icon blue"><i class="fas fa-file-invoice"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Documents</div><div class="stat-value">'
    + (res.totals?.document_count || 0) + '</div></div></div>'
    + '<div class="stat-card border-green"><div class="stat-icon green"><i class="fas fa-indian-rupee-sign"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Total ' + (vendor ? 'Purchased' : 'Sold')
    + '</div><div class="stat-value">' + phMoney(res.totals?.total_billed) + '</div></div></div>'
    + '<div class="stat-card border-teal"><div class="stat-icon teal"><i class="fas fa-hand-holding-dollar"></i></div>'
    + '<div class="stat-info"><div class="stat-label">' + (vendor ? 'Paid' : 'Received')
    + '</div><div class="stat-value">' + phMoney(res.totals?.total_paid) + '</div></div></div>'
    + '<div class="stat-card border-purple"><div class="stat-icon purple"><i class="fas fa-chart-line"></i></div>'
    + '<div class="stat-info"><div class="stat-label">' + (res.grain === 'year' ? 'Years' : 'Months')
    + ' covered</div><div class="stat-value">' + (res.buckets || []).length + '</div></div></div>');

  const leaders = res.leaders || [];
  phSet('phTLeaders', leaders.length
    ? leaders.map((l, i) => '<tr>'
      + '<td>' + (i + 1) + '</td>'
      + '<td class="fw-600">' + phEsc(l.party_name || '(unnamed)') + '</td>'
      + '<td class="text-right">' + l.document_count + '</td>'
      + '<td class="text-right fw-700 text-primary-dark">' + phMoney(l.total_billed) + '</td>'
      + '<td class="text-right">' + phMoney(l.total_paid) + '</td>'
      + '</tr>').join('')
    : '<tr><td colspan="5" class="empty-state"><i class="fas fa-chart-simple table-loading-icon"></i>'
      + 'Nothing in this range.</td></tr>');
  phSet('phTLeaderHead', vendor ? 'Vendor' : 'Customer');

  phDrawTrendChart();
}

// Chart.js, already loaded by dashboard.html from jsDelivr -- which is on
// the app's own CSP script-src allowlist. cdn.sheetjs.com is NOT, which is
// why nothing here is loaded from it.
function phDrawTrendChart() {
  const res = phState.trend.payload;
  const canvas = document.getElementById('phTChart');
  if (!canvas || typeof Chart === 'undefined' || !res) return;
  // Destroyed before redrawing: Chart.js keeps a registry per canvas and
  // refuses to mount a second chart on one that is still in use.
  if (phState.trend.chart) { phState.trend.chart.destroy(); phState.trend.chart = null; }

  const buckets = res.buckets || [];
  phState.trend.chart = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      // The label is the string Postgres produced with to_char. No Date is
      // constructed anywhere on this page, so no bucket can slip a month.
      labels: buckets.map((b) => b.period),
      datasets: [
        {
          label: res.mode === 'vendor' ? 'Purchased' : 'Sold',
          data: buckets.map((b) => Number(b.total_billed) || 0),
          backgroundColor: 'rgba(37, 99, 235, 0.65)',
          borderColor: 'rgba(37, 99, 235, 1)',
          borderWidth: 1
        },
        {
          label: res.mode === 'vendor' ? 'Paid' : 'Received',
          data: buckets.map((b) => Number(b.total_paid) || 0),
          backgroundColor: 'rgba(16, 185, 129, 0.55)',
          borderColor: 'rgba(16, 185, 129, 1)',
          borderWidth: 1
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom' } },
      scales: {
        y: {
          beginAtZero: true,
          ticks: { callback: (v) => '₹' + Number(v).toLocaleString('en-IN') }
        }
      }
    }
  });
}


// ── Category-wise totals ─────────────────────────────────────────────
//
// Sales grouped by the customer GST category, purchases by the vendor one.
// Both read the category stored ON THE DOCUMENT, which is what the server
// returns -- not the category on the customer or vendor master. A category
// edited on the master later does not rewrite a document already filed.
//
// The vocabulary is the single GST_CUSTOMER_CATEGORIES list in utils.js: the
// customer master, the vendor master, the invoice form and the purchase form
// all populate their selects from it, so there is one set of names here and
// not two. gstCustomerCategoryLabel() turns a stored value into the label the
// rest of the app shows, and gstCustomerCategorySpec() carries the GSTR-1
// table each category feeds.

// A document may carry no category at all: purchases.gst_category and
// vendors.gst_category are nullable with no default, so everything recorded
// before the vendor-category migration has NULL. utils.js folds an unknown
// value into 'regular', which is right for the forms and for GSTR-1 and wrong
// in a report -- it would move those older purchases into Regular and
// overstate it. So a blank is named for what it is.
//
// The count travels INSIDE the label rather than being left to the Documents
// column beside it. A reader seeing "Not recorded" immediately wants to know
// how much is sitting in it -- that is the whole question the bucket raises
// -- and the chart legend has no column to look across to at all.
function phCategoryLabel(value, count) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return 'Not recorded';
    return 'Not recorded (' + n + (n === 1 ? ' document)' : ' documents)');
  }
  if (typeof gstCustomerCategoryLabel === 'function') return gstCustomerCategoryLabel(raw);
  return raw;
}

function phCategoryTable(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '\u2014';
  if (typeof gstCustomerCategorySpec === 'function') {
    const spec = gstCustomerCategorySpec(raw);
    if (spec && spec.table) return spec.table;
  }
  return '\u2014';
}

async function phLoadCategory() {
  if (phRangeInvalid('phCFrom', 'phCTo')) return;
  const q = phRangeQuery('phCFrom', 'phCTo');
  q.push('mode=' + encodeURIComponent(phVal('phCMode') || 'sales'));
  phSet('phCBody', '<tr><td colspan="11" class="table-loading-row"><i class="fas fa-spinner fa-spin table-loading-icon"></i>Loading&hellip;</td></tr>');
  try {
    const res = await apiFetch('/reports/category/summary?' + q.join('&'));
    phState.category.payload = res;
    phRenderCategory();
  } catch (e) { handleApiError(e, 'Could not load the category report'); }
}

function phRenderCategory() {
  const res = phState.category.payload;
  if (!res) return;
  const sales = res.mode === 'sales';
  // Read from the server's own totals, never re-added from the rows on
  // screen: the cards and the table then cannot disagree, and a filtered or
  // paginated view cannot quietly change a total.
  const t = res.totals || {};

  phSet('phCTotals',
    '<div class="stat-card border-blue"><div class="stat-icon blue"><i class="fas fa-file-invoice"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Documents</div><div class="stat-value">'
    + (t.document_count || 0) + '</div></div></div>'
    + '<div class="stat-card border-purple"><div class="stat-icon purple"><i class="fas fa-layer-group"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Categories used</div><div class="stat-value">'
    + (t.category_count || 0) + '</div></div></div>'
    + '<div class="stat-card border-green"><div class="stat-icon green"><i class="fas fa-indian-rupee-sign"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Total ' + (sales ? 'Sales' : 'Purchases')
    + '</div><div class="stat-value">' + phMoney(t.total_billed) + '</div></div></div>'
    + '<div class="stat-card border-teal"><div class="stat-icon teal"><i class="fas fa-hand-holding-dollar"></i></div>'
    + '<div class="stat-info"><div class="stat-label">' + (sales ? 'Received' : 'Paid')
    + '</div><div class="stat-value">' + phMoney(t.total_paid) + '</div></div></div>'
    + '<div class="stat-card border-orange"><div class="stat-icon orange"><i class="fas fa-hourglass-half"></i></div>'
    + '<div class="stat-info"><div class="stat-label">Outstanding</div><div class="stat-value">'
    + phMoney(t.outstanding) + '</div></div></div>');

  const led = res.ledger || {};
  phSet('phCLedger', led.paid_matches_ledger
    ? '<div class="banner-success"><i class="fas fa-check-circle"></i><div class="banner-text">'
      + (sales ? 'Received' : 'Paid') + ' ' + phMoney(t.total_paid)
      + ' matches the payments ledger exactly (' + (led.payment_count || 0) + ' payment'
      + ((led.payment_count === 1) ? '' : 's') + ' recorded).</div></div>'
    : '<div class="banner-warning"><i class="fas fa-triangle-exclamation"></i><div class="banner-text">'
      + 'The document headers total ' + phMoney(t.total_paid) + ' but the payments ledger totals '
      + phMoney(led.ledger_paid) + ' &mdash; a difference of '
      + phMoney((led.difference_paise || 0) / 100)
      + '. The headers are shown above. Please report this.</div></div>');

  const rows = res.rows || [];
  const grand = Number(t.total_billed) || 0;
  phSet('phCTableHead', sales ? 'GSTR-1 table' : 'GSTR-2 / ITC');
  phSet('phCBody', rows.length
    ? rows.map((r, i) => {
      const total = Number(r.total_billed) || 0;
      const share = grand > 0 ? (total / grand) * 100 : 0;
      const blank = !String(r.category || '').trim();
      return '<tr' + (blank ? ' class="row-subtle"' : '') + '>'
        + '<td>' + (i + 1) + '</td>'
        + '<td class="fw-600">' + phEsc(phCategoryLabel(r.category, r.document_count)) + '</td>'
        + '<td>' + phEsc(sales ? phCategoryTable(r.category) : '\u2014') + '</td>'
        + '<td class="text-right">' + (r.document_count || 0)
        + (sales && (r.b2b_count || r.b2c_count)
          ? ' <span class="text-muted-sm">(' + (r.b2b_count || 0) + ' B2B / ' + (r.b2c_count || 0) + ' B2C)</span>'
          : '')
        + '</td>'
        + '<td class="text-right">' + phMoney(r.total_taxable) + '</td>'
        + '<td class="text-right">' + phMoney(r.total_gst) + '</td>'
        + '<td class="text-right">'
        + phMoney((Number(r.total_transport_charge) || 0) + (Number(r.total_transport_gst) || 0))
        + '</td>'
        + '<td class="text-right fw-700 text-primary-dark">' + phMoney(r.total_billed) + '</td>'
        + '<td class="text-right">' + phMoney(r.total_paid) + '</td>'
        + '<td class="text-right">' + phMoney(r.outstanding) + '</td>'
        + '<td class="text-right">' + share.toFixed(1) + '%</td>'
        + '</tr>';
    }).join('')
    : '<tr><td colspan="11" class="empty-state"><i class="fas fa-layer-group table-loading-icon"></i>'
      + 'Nothing in this range.</td></tr>');

  // The footer is the server's totals, so the column visibly adds up to the
  // card above it.
  phSet('phCFoot', rows.length
    ? '<tr class="row-group-start"><td colspan="4" class="fw-700">Total</td>'
      + '<td class="text-right fw-700">' + phMoney(t.total_taxable) + '</td>'
      + '<td class="text-right fw-700">' + phMoney(t.total_gst) + '</td>'
      + '<td class="text-right fw-700">'
      + phMoney((Number(t.total_transport_charge) || 0) + (Number(t.total_transport_gst) || 0))
      + '</td>'
      + '<td class="text-right fw-700 text-primary-dark">' + phMoney(t.total_billed) + '</td>'
      + '<td class="text-right fw-700">' + phMoney(t.total_paid) + '</td>'
      + '<td class="text-right fw-700">' + phMoney(t.outstanding) + '</td>'
      + '<td class="text-right fw-700">100.0%</td></tr>'
    : '');

  phDrawCategoryChart();
}

function phDrawCategoryChart() {
  const res = phState.category.payload;
  const canvas = document.getElementById('phCChart');
  if (!canvas || typeof Chart === 'undefined' || !res) return;
  if (phState.category.chart) { phState.category.chart.destroy(); phState.category.chart = null; }

  const rows = res.rows || [];
  // A doughnut, not a bar: the question a category report answers is what
  // share each kind of party is, and the categories are a small fixed set.
  phState.category.chart = new Chart(canvas.getContext('2d'), {
    type: 'doughnut',
    data: {
      labels: rows.map((r) => phCategoryLabel(r.category, r.document_count)),
      datasets: [{
        data: rows.map((r) => Number(r.total_billed) || 0),
        backgroundColor: [
          'rgba(37, 99, 235, 0.75)', 'rgba(16, 185, 129, 0.75)', 'rgba(139, 92, 246, 0.75)',
          'rgba(245, 158, 11, 0.75)', 'rgba(239, 68, 68, 0.75)', 'rgba(20, 184, 166, 0.75)',
          'rgba(99, 102, 241, 0.75)', 'rgba(236, 72, 153, 0.75)', 'rgba(132, 204, 22, 0.75)',
          'rgba(148, 163, 184, 0.75)', 'rgba(120, 113, 108, 0.75)'
        ],
        borderColor: '#fff',
        borderWidth: 2
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'right' },
        tooltip: {
          callbacks: {
            label: (c) => ' ' + c.label + ': \u20b9' + Number(c.parsed).toLocaleString('en-IN')
          }
        }
      }
    }
  });
}
