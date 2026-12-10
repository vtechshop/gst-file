// =============================================
// Cheque Calendar
// =============================================
// Every cheque this business has written or received, placed on the day it
// can be presented at the bank.
//
// The date that matters is cheque_date, NOT the day the cheque changed
// hands. A cheque handed over on 1 March and dated 20 May is money on 20
// May; putting it on 1 March would tell the owner they have funds they
// cannot touch for eleven weeks. Everything here — the grid, the totals,
// the overdue warning — is keyed on cheque_date for that reason.
//
// The server computes the totals (GET /api/reports/cheques) so this page
// and the ledger cannot arrive at different answers from the same rows.
// What is computed here is only what the server has no opinion about:
// which day is selected, and which cheques are overdue as of today.
//
// A cheque with no cheque_date is deliberately absent. Those are the rows
// recorded before cheque tracking existed, and guessing them onto the
// payment date would invent a promise nobody made.

let ccUserId = null;
let ccMonth = null;          // Date fixed at the 1st of the month on screen
let ccRows = [];
let ccTotals = null;
let ccSelectedDay = null;    // 'YYYY-MM-DD', or null for the whole month
let ccStatusFilter = '';     // '' | pending | cleared | bounced
let ccDirFilter = '';        // '' | in | out
let ccLoadFailed = false;

const CC_DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const CC_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

function ccEl(id) { return document.getElementById(id); }

// Dates are handled as 'YYYY-MM-DD' strings throughout, never as Date
// objects crossing a timezone. The server sends DATE columns as strings
// (pool.js keeps oid 1082 raw), and a cheque dated the 10th must read as
// the 10th in every timezone the owner's accountant might sit in.
function ccYmd(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}
function ccTodayYmd() { return ccYmd(new Date()); }
function ccDayOf(value) { return String(value || '').slice(0, 10); }

async function initChequeCalendar() {
  const user = await requireAuth();
  if (!user) return;
  ccUserId = user.id;
  initNavUser(user);
  setupLogoutBtn();
  setupMobileMenu();
  await loadUserProfile(user.id);

  const now = new Date();
  ccMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  await loadChequeCalendar();
}

function ccMonthStart() { return ccYmd(ccMonth); }
function ccMonthEnd() {
  return ccYmd(new Date(ccMonth.getFullYear(), ccMonth.getMonth() + 1, 0));
}

async function loadChequeCalendar() {
  if (!ccUserId) return;
  const body = ccEl('ccGrid');
  if (body) body.innerHTML = '<div class="cc-loading">Loading…</div>';
  ccLoadFailed = false;

  try {
    const data = await apiFetch('/reports/cheques?from=' + ccMonthStart() + '&to=' + ccMonthEnd());
    ccRows = Array.isArray(data && data.cheques) ? data.cheques : [];
    ccTotals = (data && data.totals) || null;
  } catch (error) {
    // A failed read must not be drawn as an empty month: "no cheques due"
    // and "we could not find out" are different answers, and only one of
    // them is safe to act on.
    ccLoadFailed = true;
    ccRows = [];
    ccTotals = null;
    showToast((error && error.message) || 'Could not load the cheque calendar.', 'error');
  }

  // The selected day only makes sense inside the month on screen.
  if (ccSelectedDay && ccSelectedDay.slice(0, 7) !== ccMonthStart().slice(0, 7)) {
    ccSelectedDay = null;
  }
  renderChequeCalendar();
}

function ccShiftMonth(delta) {
  ccMonth = new Date(ccMonth.getFullYear(), ccMonth.getMonth() + delta, 1);
  ccSelectedDay = null;
  loadChequeCalendar();
}

function ccGoToday() {
  const now = new Date();
  ccMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  ccSelectedDay = ccTodayYmd();
  loadChequeCalendar();
}

function ccApplyFilters() {
  ccStatusFilter = (ccEl('ccStatus') && ccEl('ccStatus').value) || '';
  ccDirFilter = (ccEl('ccDirection') && ccEl('ccDirection').value) || '';
  renderChequeCalendar();
}

// Filtering is a view, not a reload: the month's rows are already here.
function ccVisibleRows() {
  return ccRows.filter((r) => {
    if (ccStatusFilter && chequeStatusKey(r.cheque_status) !== ccStatusFilter) return false;
    if (ccDirFilter && r.direction !== ccDirFilter) return false;
    return true;
  });
}

// A pending cheque whose date has passed should have cleared by now. The
// bank has not said so, so the owner needs to chase it — that is the one
// thing this page knows that the ledger does not.
function ccIsOverdue(row) {
  return chequeStatusKey(row.cheque_status) === 'pending'
    && ccDayOf(row.cheque_date) < ccTodayYmd();
}

function renderChequeCalendar() {
  renderChequeTotals();
  renderChequeGrid();
  renderChequeList();
}

function ccMoney(n) { return formatCurrency(Number(n) || 0); }

function renderChequeTotals() {
  const label = ccEl('ccMonthLabel');
  if (label) label.textContent = CC_MONTHS[ccMonth.getMonth()] + ' ' + ccMonth.getFullYear();

  const box = ccEl('ccTotals');
  if (!box) return;
  if (ccLoadFailed) {
    box.innerHTML = '<div class="cc-warn">The totals are not reliable until the month loads. '
      + '<button type="button" class="btn btn-secondary btn-sm" onclick="loadChequeCalendar()">Try again</button></div>';
    return;
  }
  const t = ccTotals || { pending: { in: 0, out: 0, count: 0 }, cleared: { in: 0, out: 0, count: 0 }, bounced: { in: 0, out: 0, count: 0 } };
  const overdue = ccRows.filter(ccIsOverdue);
  const overdueIn = overdue.filter(r => r.direction === 'in').reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const overdueOut = overdue.filter(r => r.direction === 'out').reduce((s, r) => s + (Number(r.amount) || 0), 0);

  const tile = (key, title, icon, data) => `
    <div class="cc-tile cc-tile-${key}">
      <div class="cc-tile-head"><i class="fas ${icon}"></i> ${title}
        <span class="cc-tile-count">${data.count} cheque${data.count === 1 ? '' : 's'}</span></div>
      <div class="cc-tile-rows">
        <div><span class="cc-in">Coming in</span><strong>${ccMoney(data.in)}</strong></div>
        <div><span class="cc-out-l">Going out</span><strong>${ccMoney(data.out)}</strong></div>
      </div>
    </div>`;

  box.innerHTML =
    tile('pending', 'Pending', 'fa-hourglass-half', t.pending || { in: 0, out: 0, count: 0 }) +
    tile('cleared', 'Cleared', 'fa-circle-check', t.cleared || { in: 0, out: 0, count: 0 }) +
    tile('bounced', 'Bounced', 'fa-circle-xmark', t.bounced || { in: 0, out: 0, count: 0 }) +
    (overdue.length ? `
    <div class="cc-tile cc-tile-overdue">
      <div class="cc-tile-head"><i class="fas fa-triangle-exclamation"></i> Should have cleared
        <span class="cc-tile-count">${overdue.length} cheque${overdue.length === 1 ? '' : 's'}</span></div>
      <div class="cc-tile-rows">
        <div><span class="cc-in">Coming in</span><strong>${ccMoney(overdueIn)}</strong></div>
        <div><span class="cc-out-l">Going out</span><strong>${ccMoney(overdueOut)}</strong></div>
      </div>
    </div>` : '');
}

// The grid is always six weeks, starting on the Monday on or before the
// 1st. A fixed height stops the page jumping as the owner pages through
// months, which is the whole point of a calendar you scan rather than read.
function renderChequeGrid() {
  const box = ccEl('ccGrid');
  if (!box) return;
  if (ccLoadFailed) {
    box.innerHTML = '<div class="cc-warn">Could not load this month\'s cheques.</div>';
    return;
  }

  const rows = ccVisibleRows();
  const byDay = new Map();
  rows.forEach((r) => {
    const d = ccDayOf(r.cheque_date);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(r);
  });

  const first = new Date(ccMonth.getFullYear(), ccMonth.getMonth(), 1);
  // getDay() is Sunday-based; shift it so Monday is 0.
  const lead = (first.getDay() + 6) % 7;
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - lead);
  const today = ccTodayYmd();
  const thisMonth = ccMonthStart().slice(0, 7);

  let html = CC_DOW.map(d => `<div class="cc-dow">${d}</div>`).join('');

  for (let i = 0; i < 42; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const ymd = ccYmd(day);
    const list = byDay.get(ymd) || [];
    const classes = ['cc-day'];
    if (ymd.slice(0, 7) !== thisMonth) classes.push('cc-out');
    if (ymd === today) classes.push('cc-today');
    if (ymd === ccSelectedDay) classes.push('cc-sel');
    if (list.some(ccIsOverdue)) classes.push('cc-day-overdue');

    const shown = list.slice(0, 3).map((r) => {
      const status = chequeStatusKey(r.cheque_status);
      const arrow = r.direction === 'in' ? '&#8595;' : '&#8593;';
      const title = (r.direction === 'in' ? 'From ' : 'To ') + (r.party_name || 'unnamed party')
        + ' — cheque ' + (r.cheque_number || '?') + ' — ' + chequeStatusLabel(r.cheque_status);
      return `<span class="cc-chip cc-chip-${status}" title="${escHtmlAttr(title)}">`
        + `<span class="cc-arrow">${arrow}</span>${escItemHtml(ccMoney(r.amount))}`
        + `<span class="cc-chip-no"> &middot; ${escItemHtml(r.cheque_number || '')}</span></span>`;
    }).join('');
    const more = list.length > 3 ? `<span class="cc-more">+${list.length - 3} more</span>` : '';

    html += `<div class="${classes.join(' ')}" role="button" tabindex="0"`
      + ` onclick="ccSelectDay('${ymd}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();ccSelectDay('${ymd}');}"`
      + ` aria-label="${escHtmlAttr(ymd + ', ' + list.length + ' cheque(s)')}">`
      + `<div class="cc-daynum">${day.getDate()}</div>${shown}${more}</div>`;
  }

  box.innerHTML = html;
}

function ccSelectDay(ymd) {
  ccSelectedDay = (ccSelectedDay === ymd) ? null : ymd;
  renderChequeGrid();
  renderChequeList();
}

function ccClearDay() {
  ccSelectedDay = null;
  renderChequeGrid();
  renderChequeList();
}

function ccListRows() {
  const rows = ccVisibleRows();
  return ccSelectedDay ? rows.filter(r => ccDayOf(r.cheque_date) === ccSelectedDay) : rows;
}

function renderChequeList() {
  const title = ccEl('ccListTitle');
  const body = ccEl('ccListBody');
  const clear = ccEl('ccClearDay');
  if (!body) return;

  const rows = ccListRows();
  if (title) {
    title.textContent = ccSelectedDay
      ? 'Cheques dated ' + formatDate(ccSelectedDay)
      : 'Every cheque in ' + CC_MONTHS[ccMonth.getMonth()];
  }
  if (clear) clear.classList.toggle('d-none', !ccSelectedDay);

  if (ccLoadFailed) {
    body.innerHTML = '<tr><td colspan="8" class="text-center text-muted">Could not load this month\'s cheques.</td></tr>';
    return;
  }
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="8" class="text-center text-muted">No cheques here.</td></tr>';
    return;
  }

  const admin = isAdminUser();
  body.innerHTML = rows.map((r) => {
    const status = chequeStatusKey(r.cheque_status);
    const bank = r.bank_nickname || r.bank_name || '—';
    const overdue = ccIsOverdue(r);
    // Only an Admin may move a cheque's status, and bounced is terminal —
    // the same three rules the server enforces, so a button is never
    // offered for a move that would be refused.
    const actions = (!admin || status === 'bounced') ? '' :
      (status === 'pending'
        ? `<button type="button" class="btn btn-secondary btn-sm" onclick="ccMark('${r.invoice_type}','${r.invoice_id}','${r.id}','cleared')">Cleared</button>
           <button type="button" class="btn btn-danger btn-sm" onclick="ccMark('${r.invoice_type}','${r.invoice_id}','${r.id}','bounced')">Bounced</button>`
        : `<button type="button" class="btn btn-danger btn-sm" onclick="ccMark('${r.invoice_type}','${r.invoice_id}','${r.id}','bounced')">Bounced</button>`);

    return `<tr${overdue ? ' class="cc-row-overdue"' : ''}>
      <td>${escItemHtml(formatDate(ccDayOf(r.cheque_date)))}${overdue ? ' <span class="badge badge-orange">OVERDUE</span>' : ''}</td>
      <td>${escItemHtml(r.cheque_number || '—')}</td>
      <td><span class="badge ${r.direction === 'in' ? 'badge-green' : 'badge-blue'}">${r.direction === 'in' ? 'IN' : 'OUT'}</span></td>
      <td>${escItemHtml(r.party_name || '—')}</td>
      <td>${escItemHtml(r.document_number || '—')}<div class="fs-11 text-muted">${escItemHtml(CC_DOC_LABELS[r.invoice_type] || r.invoice_type)}</div></td>
      <td>${escItemHtml(bank)}</td>
      <td class="text-right">${escItemHtml(ccMoney(r.amount))}</td>
      <td><span class="badge ${chequeStatusBadge(r.cheque_status)}">${chequeStatusLabel(r.cheque_status)}</span>
          <div class="cc-actions">${actions}</div></td>
    </tr>`;
  }).join('');
}

const CC_DOC_LABELS = {
  b2b: 'B2B invoice', b2c: 'B2C invoice',
  purchase: 'Purchase', purchase_order: 'Purchase order'
};

// setChequeStatus RETURNS a refusal, it does not throw one. A bare
// try/catch here would report every refused move as a success.
async function ccMark(type, invoiceId, paymentId, status) {
  const word = status === 'cleared' ? 'cleared at the bank' : 'bounced';
  if (!confirm('Mark this cheque as ' + word + '?'
    + (status === 'bounced' ? '\n\nA bounced cheque cannot be changed again.' : ''))) return;

  const res = await setChequeStatus(type, invoiceId, paymentId, status);
  if (!res || !res.ok) {
    showToast((res && res.reason) || 'Could not update the cheque.', 'error');
    return;
  }
  showToast('Cheque marked ' + chequeStatusLabel(status).toLowerCase() + '.');
  await loadChequeCalendar();
}

function ccExportCsv() {
  const rows = ccListRows();
  if (!rows.length) { showToast('There is nothing to export.', 'error'); return; }
  const cell = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const head = ['Cheque date', 'Cheque number', 'Direction', 'Party', 'Document',
    'Document type', 'Bank account', 'Amount', 'Status', 'Handed over on'];
  const lines = rows.map(r => [
    ccDayOf(r.cheque_date), r.cheque_number || '',
    r.direction === 'in' ? 'IN' : 'OUT', r.party_name || '',
    r.document_number || '', CC_DOC_LABELS[r.invoice_type] || r.invoice_type,
    r.bank_nickname || r.bank_name || '', Number(r.amount) || 0,
    chequeStatusLabel(r.cheque_status), ccDayOf(r.payment_date)
  ].map(cell).join(','));

  const blob = new Blob([head.map(cell).join(',') + '\n' + lines.join('\n')],
    { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'cheque-calendar-' + (ccSelectedDay || ccMonthStart().slice(0, 7)) + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}
