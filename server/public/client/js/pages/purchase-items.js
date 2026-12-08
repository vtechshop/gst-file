// =============================================
// Purchase Line Items — Product Master driven.
// A close structural copy of js/invoice-items.js (same product
// autocomplete, GST calc, row add/remove, Quick Add Product modal),
// parameterized by `kind` ('purchase' | 'return') so BOTH Purchase
// Entry and Purchase Returns reuse this one module — the direction of
// stock adjustment is decided server-side by which kind the backend
// endpoint receives (server/routes/purchases.js's KIND_CONFIG), not by
// anything in this file.
// =============================================

let purchItems = [];
let purchProductsList = [];
let purchKind = null;         // 'purchase' | 'return'
let purchUserId = null;
let purchRowSeq = 0;
let purchQuickAddTargetRowId = null;
let purchUnitSelect = false;  // see initPurchaseItems()
let purchTransportOn = false; // see initPurchaseItems()

// ── Init ──────────────────────────────────────────
// options.unitSelect: render Unit as a <select> of the GST unit list rather
// than a free-text box. New Purchase asks for it; Purchase Order entry and
// Purchase Returns share this grid and keep the text field they have.
//
// options.transport: show the freight charge the vendor billed, and the GST
// rate they billed it at. New Purchase asks for it. Purchase Order entry
// does NOT - an order is a request, not a bill - and Purchase Returns does
// not either, so neither can show a field it has nowhere to store.
async function initPurchaseItems(userId, kind, options) {
  purchUserId = userId;
  purchKind = kind;
  purchUnitSelect = !!(options && options.unitSelect);
  purchTransportOn = !!(options && options.transport);
  // loadProductsList() returns null when the read failed. Keeping the
  // previous list (rather than replacing it with an empty one) is what
  // stops the Quick Add prompt from offering to create products that
  // are already in the master.
  purchProductsList = (await loadProductsList(userId)) || [];
  renderPurchItemsSectionShell('purchItemsSection');
  ensurePurchQuickAddProductModal();
  populatePurchProductDatalist();
  if (!purchItems.length) addPurchItemRow();
}

// ── Transport charge ───────────────────────
// Freight the VENDOR billed on this purchase, at the rate their document
// states. New Purchase only - see options.transport in initPurchaseItems().
//
// There is NO default rate, deliberately. A rate pre-picked for the person
// is a number they did not read on the vendor's bill, and it decides the
// input tax credit claimed - so the box opens on "Select GST Rate" and a
// charge cannot be saved until someone has actually chosen. 0% is a real
// choice and is offered like any other: freight is not always taxed.
const PURCH_TRANSPORT_RATE_PLACEHOLDER = 'Select GST Rate';

function purchTransportEnabled() { return purchTransportOn; }

// `selected` null/undefined/'' leaves the placeholder chosen.
function purchTransportRateOptionsHtml(selected) {
  const chosen = (selected === null || selected === undefined || selected === '');
  const sel = Number(selected);
  return `<option value=""${chosen ? ' selected' : ''}>${PURCH_TRANSPORT_RATE_PLACEHOLDER}</option>`
    + GST_RATE_SLABS.map(r =>
      `<option value="${r}"${!chosen && r === sel ? ' selected' : ''}>${r}%</option>`).join('');
}

// Blank is not zero. Blank means no freight was billed and stores NULL; a
// typed 0 means freight was billed and was free, and stores 0. Every
// purchase raised before this field existed means the first one.
function purchTransportCharge() {
  if (!purchTransportEnabled()) return null;
  const el = document.getElementById('purchItemsTransportCharge');
  if (!el) return null;
  const raw = String(el.value == null ? '' : el.value).trim();
  if (raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return round2(n);
}

function purchTransportRate() {
  if (!purchTransportEnabled()) return null;
  const el = document.getElementById('purchItemsTransportRate');
  if (!el) return null;
  // '' is the placeholder - "no rate chosen", not 0. Number('') is 0, and
  // treating that as a real zero-rated charge is exactly the mistake this
  // field exists to prevent: it would silently claim no credit on freight
  // the vendor did tax. Both this file and the server refuse a charge
  // that has no rate.
  const raw = String(el.value == null ? '' : el.value).trim();
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// The tax on it, split by THIS purchase's supply type - the same
// intrastate/interstate decision every product line makes, read from the
// same place (#purchSupply, set by detectPurchSupplyType() from the
// vendor's GSTIN and state). calcGST is the app's one GST engine, so
// freight cannot drift from the rest of the purchase and there is no
// second splitter here.
function purchTransportTax(charge, rate) {
  const c = charge === undefined ? purchTransportCharge() : charge;
  const r = rate === undefined ? purchTransportRate() : rate;
  if (c === null || r === null) {
    return { charge: c, rate: c === null ? null : r, gstAmount: 0, igst: 0, cgst: 0, sgst: 0 };
  }
  const split = calcGST(c, r, getPurchSupplyType());
  // The freight's tax is the SUM of its own split, not calcGST's gstAmount.
  // The two differ by a paisa when the combined tax has a half-paisa in it:
  // 55.40 at 12% is 3.32 of CGST and 3.32 of SGST, so the tax charged is
  // 6.64, while rounding 6.648 in one step says 6.65. Only the split
  // reaches the cgst/sgst/igst totals, so quoting 6.65 as "Transport GST"
  // would show - and store - a figure a paisa out of step with the tax
  // actually added. routes/purchases.js derives the stored column the same
  // way, so the screen, the row and the printed sheet all agree.
  const gstAmount = round2(split.igst + split.cgst + split.sgst);
  return { charge: c, rate: r, ...split, gstAmount };
}

// Typing in the box, or changing the rate, recomputes the purchase -
// exactly as editing a line does.
function onPurchTransportInput() {
  computePurchRollups();
}

// Reopening a saved purchase. NULL restores as an empty box, which is what
// it meant, and the rate falls back to the default - so a purchase saved
// before this field existed opens with no freight, contributes 0 to every
// total, and re-saves byte for byte as it was.
function restorePurchTransport(rec) {
  const el = document.getElementById('purchItemsTransportCharge');
  if (!el) return;
  const stored = rec && rec.transport_charge;
  // The RAW number, never formatNum(). This is an <input type="number">,
  // and en-IN grouping makes 1000 into "1,000.00" - which such an input
  // refuses, leaving the box empty. The charge would then look like it was
  // never billed, and re-saving would clear it.
  el.value = (stored === null || stored === undefined || stored === '')
    ? '' : String(Number(stored));
  const rateEl = document.getElementById('purchItemsTransportRate');
  if (rateEl) {
    const storedRate = rec && rec.transport_gst_rate;
    const none = (storedRate === null || storedRate === undefined || storedRate === '');
    const rate = none ? null : Number(storedRate);
    // A purchase saved before this field existed has no rate, and none is
    // invented for it: the placeholder stays chosen. A rate the slab list no
    // longer carries is kept rather than snapped to a neighbour - it is what
    // the vendor charged, and silently changing it would change the credit.
    rateEl.innerHTML = (none || GST_RATE_SLABS.includes(rate))
      ? purchTransportRateOptionsHtml(none ? null : rate)
      : purchTransportRateOptionsHtml(null).replace(' selected', '')
        + `<option value="${rate}" selected>${rate}%</option>`;
  }
  computePurchRollups();
}

// A blank form: no freight, and nothing chosen for its rate.
function resetPurchTransport() {
  const el = document.getElementById('purchItemsTransportCharge');
  if (el) el.value = '';
  const rateEl = document.getElementById('purchItemsTransportRate');
  if (rateEl) rateEl.innerHTML = purchTransportRateOptionsHtml(null);
}

function getPurchSupplyType() {
  return document.getElementById('purchSupply')?.value || 'intrastate';
}

// ── Shell markup ──────────────────────────────────
function renderPurchItemsSectionShell(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = `
    <div class="section-title mb-14">Products</div>
    <div class="table-wrapper mb-16">
      <table class="data-table" id="purchItemsTable">
        <thead>
          <tr>
            <th class="min-w-280">Product <span class="text-required">*</span></th>
            <th style="min-width:90px;">HSN</th>
            <th style="min-width:80px;">Unit</th>
            <th class="text-center" style="min-width:85px;">Qty</th>
            <th class="text-right" style="min-width:100px;">Rate (&#8377;)</th>
            <th class="text-center" style="min-width:90px;">Discount %</th>
            <th class="text-center" style="min-width:85px;">GST %</th>
            <th class="text-right" style="min-width:110px;">Taxable Value</th>
            <th class="text-right" style="min-width:110px;">Total</th>
            <th style="min-width:44px;"></th>
          </tr>
        </thead>
        <tbody id="purchItemsTableBody"></tbody>
      </table>
    </div>
    <button type="button" class="btn btn-secondary btn-sm mb-20" onclick="addPurchItemRow()"><i class="fas fa-plus"></i> Add Row</button>

    <div class="calc-box mb-20">
      <div class="calc-row">
        <span class="label">Subtotal (Taxable Value)</span>
        <span class="value"><input type="text" id="purchItemsSubtotal" class="form-control calc-input-sm" readonly aria-label="Subtotal"></span>
      </div>
      <div class="calc-row">
        <span class="label">GST Amount</span>
        <div class="calc-tax-row">
          <span class="text-muted-sm">IGST: <b id="purchItemsIGST">0.00</b></span>
          <span class="text-muted-sm">CGST: <b id="purchItemsCGST">0.00</b></span>
          <span class="text-muted-sm">SGST: <b id="purchItemsSGST">0.00</b></span>
        </div>
        <span class="value"><input type="text" id="purchItemsGstAmt" class="form-control calc-input-sm" readonly aria-label="GST Amount"></span>
      </div>
      ${purchTransportOn ? `
      <!-- Freight is a purchase-level charge, not a product. It lives in the
           totals box, below the product table, so it can never be mistaken
           for a line with a quantity, an HSN or a rate - and it never
           reaches purchase_items or the stock ledger. -->
      <div class="calc-row calc-row-transport">
        <span class="label">Transport Charge</span>
        <span class="value"><input type="number" id="purchItemsTransportCharge" class="form-control calc-input-sm"
               min="0" step="0.01" placeholder="0.00" aria-label="Transport Charge"
               oninput="onPurchTransportInput()"></span>
      </div>
      <div class="calc-row">
        <span class="label">Transport GST</span>
        <div class="calc-tax-row">
          <!-- The rate the VENDOR charged, copied from their bill. Chosen,
               not derived: on a tax invoice this business sets the rate, so
               it follows the principal supply - here the vendor already
               decided, and the credit claimed must match their document. -->
          <select id="purchItemsTransportRate" class="form-control calc-input-sm"
                  aria-label="Transport GST Rate" onchange="onPurchTransportInput()">
            ${purchTransportRateOptionsHtml(null)}
          </select>
        </div>
        <span class="value"><b id="purchItemsTransportGst">0.00</b></span>
      </div>
      ` : ''}
      <div class="calc-row">
        <span class="label">Round Off</span>
        <span class="value"><input type="text" id="purchItemsRoundOff" class="form-control calc-input-sm" readonly aria-label="Round Off"></span>
      </div>
      <div class="calc-row total">
        <span class="label">Grand Total</span>
        <span class="value"><input type="text" id="purchItemsGrandTotal" class="form-control calc-input-total" readonly aria-label="Grand Total"></span>
      </div>
      <div class="calc-row">
        <span class="label">Amount in Words</span>
        <span class="value fs-12 text-muted-sm text-right" id="purchItemsAmountWords"></span>
      </div>
    </div>

    <datalist id="purchItemsProductDatalist"></datalist>
  `;
  document.getElementById('purchSupply')?.addEventListener('change', recalcAllPurchRows);
}

function populatePurchProductDatalist() {
  const dl = document.getElementById('purchItemsProductDatalist');
  if (dl) dl.innerHTML = purchProductsList.map(p => `<option value="${escItemHtml(p.name)}"></option>`).join('');
}

// ── Row lifecycle ─────────────────────────────────
function purchBlankRow() {
  purchRowSeq++;
  return {
    rowId: 'prow' + purchRowSeq, product_id: null, product_name: '', hsn_code: '', unit: '',
    quantity: 1, rate: 0, discount_percentage: 0, gst_percentage: 0,
    taxable_value: 0, gst_amount: 0, igst: 0, cgst: 0, sgst: 0, total_amount: 0, locked: false
  };
}

function addPurchItemRow() {
  purchItems.push(purchBlankRow());
  renderPurchItemsTable();
}

function removePurchItemRow(rowId) {
  purchItems = purchItems.filter(r => r.rowId !== rowId);
  if (!purchItems.length) purchItems.push(purchBlankRow());
  renderPurchItemsTable();
  computePurchRollups();
}

function resetPurchaseItems() {
  purchItems = [purchBlankRow()];
  resetPurchTransport();
  renderPurchItemsTable();
  computePurchRollups();
}

function loadPurchItemsIntoTable(rows) {
  purchItems = rows.map(r => {
    purchRowSeq++;
    return {
      rowId: 'prow' + purchRowSeq, product_id: r.product_id || null, product_name: r.product_name || '',
      hsn_code: r.hsn_code || '', unit: r.unit || '', quantity: +r.quantity || 1, rate: +r.rate || 0,
      discount_percentage: +r.discount_percentage || 0, gst_percentage: +r.gst_percentage || 0,
      taxable_value: +r.taxable_value || 0, gst_amount: +r.gst_amount || 0, igst: +r.igst || 0,
      cgst: +r.cgst || 0, sgst: +r.sgst || 0, total_amount: +r.total_amount || 0,
      locked: !!(r.product_id || (r.hsn_code && findProductByName(purchProductsList, r.product_name)))
    };
  });
  if (!purchItems.length) purchItems.push(purchBlankRow());
  renderPurchItemsTable();
  computePurchRollups();
}

// ── Render ────────────────────────────────────────
function renderPurchItemsTable() {
  const tbody = document.getElementById('purchItemsTableBody');
  if (!tbody) return;
  tbody.innerHTML = purchItems.map(row => `
    <tr data-row="${row.rowId}">
      <td>
        <input type="text" class="form-control purch-product-input" autocomplete="off"
          value="${escItemHtml(row.product_name)}"
          oninput="if (!onPurchProductInput('${row.rowId}', this.value)) showPurchProductDropdown('${row.rowId}', this, this.value)"
          onfocus="showPurchProductDropdown('${row.rowId}', this, this.value)"
          onblur="onPurchProductBlur('${row.rowId}', this.value)"
          onkeydown="onPurchProductKeydown(event, '${row.rowId}')">
      </td>
      <td><input type="text" class="form-control" value="${escItemHtml(row.hsn_code)}" ${row.locked ? 'readonly' : ''}
          onchange="onPurchFieldChange('${row.rowId}','hsn_code',this.value)"></td>
      <td>${purchUnitCell(row)}</td>
      <td><input type="number" class="form-control text-center purch-qty-input" min="0.001" step="0.001" value="${row.quantity}"
          oninput="onPurchFieldChange('${row.rowId}','quantity',this.value)"></td>
      <td><input type="number" class="form-control text-right" min="0" step="0.01" value="${row.rate}"
          oninput="onPurchFieldChange('${row.rowId}','rate',this.value)"></td>
      <td><input type="number" class="form-control text-center" min="0" max="100" step="0.01" value="${row.discount_percentage}"
          oninput="onPurchFieldChange('${row.rowId}','discount_percentage',this.value)"></td>
      <td><input type="number" class="form-control text-center" min="0" max="100" step="0.01" value="${row.gst_percentage}"
          oninput="onPurchFieldChange('${row.rowId}','gst_percentage',this.value)"
          onblur="onPurchGstBlur('${row.rowId}', this)"
          title="Auto-filled from Product Master — editable for this line only"></td>
      <td class="text-right fw-600 purch-taxable-cell">&#8377;${formatNum(row.taxable_value)}</td>
      <td class="text-right fw-700 purch-total-cell">&#8377;${formatNum(row.total_amount)}</td>
      <td><button type="button" class="btn btn-danger btn-sm btn-icon" onclick="removePurchItemRow('${row.rowId}')" title="Remove row"><i class="fas fa-trash"></i></button></td>
    </tr>`).join('');
}

// The Unit cell. Without the option it is the free-text box it always was.
// With it, a <select> of GST_UQC_MASTER - js/utils.js's unit list, the same
// one Invoice Entry and the Product Master offer. Each option reads as its
// code alone ("PCS"): a closed select can only show the text its list shows,
// and this grid has no room for "PCS - PIECES" without scrolling sideways at
// desktop widths. The unit's full name is the option's title. Two things are
// carried over rather than changed:
//   - a row filled from the Product Master is locked, as before: the select
//     is disabled, the way the text box was readonly;
//   - a stored unit that is not a standard code (an older free-typed line,
//     say "Box of 10") stays selected as an extra option with its exact
//     value, so opening and re-saving a purchase never rewrites it.
// A code is matched regardless of case ("Nos" shows as NOS), but only
// choosing a different option changes what is stored.
function purchUnitCell(row) {
  const onchange = `onPurchFieldChange('${row.rowId}','unit',this.value)`;
  if (!purchUnitSelect) {
    return `<input type="text" class="form-control" value="${escItemHtml(row.unit)}" ${row.locked ? 'readonly' : ''}
          onchange="${onchange}">`;
  }
  const stored = row.unit || '';
  const code = stored.trim().toUpperCase();
  const known = GST_UQC_MASTER.some(u => u.code === code);
  const options = `<option value=""${stored ? '' : ' selected'}>Select Unit</option>`
    + GST_UQC_MASTER.map(u => `<option value="${u.code}" title="${u.label}"${u.code === code ? ' selected' : ''}>${u.code}</option>`).join('')
    + (stored && !known ? `<option value="${escItemHtml(stored)}" selected>${escItemHtml(stored)} (not a standard GST unit)</option>` : '');
  return `<select class="form-control purch-unit-select" aria-label="Unit"${row.locked
    ? ' disabled title="Filled from the Product Master for this product"' : ''}
          onchange="${onchange}">${options}</select>`;
}

// ── Product autocomplete / autofill / lock ─────────
let purchJustSelectedFromDropdown = null;

// Returns true when an exact match was applied and the row re-rendered —
// see the identical note on js/invoice-items.js's onItemProductInput()
// for why the caller must not reuse its old "this" reference afterward.
function onPurchProductInput(rowId, name) {
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return false;
  row.product_name = name;
  const match = findProductByName(purchProductsList, name);
  if (match) { applyProductToPurchRow(row, match); recalcPurchItemRow(rowId); hidePurchProductDropdown(); return true; }
  return false;
}

let purchActiveDropdownRowId = null;
let purchActiveDropdownIndex = -1;
let purchActiveDropdownInputEl = null;

function ensurePurchProductDropdownElement() {
  if (document.getElementById('purchItemProductDropdown')) return;
  const dd = document.createElement('div');
  dd.id = 'purchItemProductDropdown';
  dd.className = 'item-product-dropdown';
  document.body.appendChild(dd);
  window.addEventListener('scroll', (e) => {
    if (e.target === dd) return;
    if (dd.classList.contains('open') && purchActiveDropdownInputEl) positionPurchProductDropdown(purchActiveDropdownInputEl);
  }, true);
  window.addEventListener('resize', () => {
    if (dd.classList.contains('open') && purchActiveDropdownInputEl) positionPurchProductDropdown(purchActiveDropdownInputEl);
  });
}

function positionPurchProductDropdown(inputEl) {
  const dd = document.getElementById('purchItemProductDropdown');
  if (!dd) return;
  const rect = inputEl.getBoundingClientRect();
  const maxDropdownHeight = 280;
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  const openBelow = spaceBelow >= 150 || spaceBelow >= spaceAbove;
  const height = Math.max(80, Math.min(maxDropdownHeight, (openBelow ? spaceBelow : spaceAbove) - 10));

  dd.style.left = rect.left + 'px';
  dd.style.width = rect.width + 'px';
  dd.style.maxHeight = height + 'px';
  dd.style.top = openBelow ? (rect.bottom + 2) + 'px' : (rect.top - height - 2) + 'px';
}

function showPurchProductDropdown(rowId, inputEl, query) {
  ensurePurchProductDropdownElement();
  purchActiveDropdownRowId = rowId;
  purchActiveDropdownInputEl = inputEl;
  const dd = document.getElementById('purchItemProductDropdown');
  const q = (query || '').trim().toLowerCase();
  const matches = (q
    ? purchProductsList.filter(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q) ||
        (p.hsn_code || '').toLowerCase().includes(q))
    : purchProductsList
  ).slice(0, 30);

  if (!matches.length) { dd.classList.remove('open'); purchActiveDropdownIndex = -1; return; }

  purchActiveDropdownIndex = 0;
  dd.innerHTML = matches.map((p, i) => `
    <div class="item-product-option${i === 0 ? ' highlighted' : ''}" onmousedown="selectPurchProductFromDropdown('${rowId}', '${escItemHtml(String(p.id))}')" onmouseenter="setPurchProductDropdownHighlight(${i})">
      <div class="fw-600 fs-13">${escItemHtml(p.name)}</div>
      <div class="fs-11 text-muted-sm">${[p.sku ? 'SKU: ' + escItemHtml(p.sku) : '', p.hsn_code ? 'HSN: ' + escItemHtml(p.hsn_code) : ''].filter(Boolean).join(' &middot; ') || '&mdash;'}</div>
    </div>`).join('');

  positionPurchProductDropdown(inputEl);
  dd.classList.add('open');
}

function hidePurchProductDropdown() {
  const dd = document.getElementById('purchItemProductDropdown');
  if (dd) dd.classList.remove('open');
  purchActiveDropdownRowId = null;
  purchActiveDropdownIndex = -1;
  purchActiveDropdownInputEl = null;
}

function setPurchProductDropdownHighlight(index) {
  const dd = document.getElementById('purchItemProductDropdown');
  if (!dd) return;
  const options = dd.querySelectorAll('.item-product-option');
  if (!options.length) return;
  if (index < 0) index = 0;
  if (index >= options.length) index = options.length - 1;
  purchActiveDropdownIndex = index;
  options.forEach((opt, i) => opt.classList.toggle('highlighted', i === index));
  options[index].scrollIntoView({ block: 'nearest' });
}

function movePurchProductDropdownHighlight(delta) {
  const dd = document.getElementById('purchItemProductDropdown');
  if (!dd || !dd.classList.contains('open')) return;
  setPurchProductDropdownHighlight((purchActiveDropdownIndex < 0 ? 0 : purchActiveDropdownIndex) + delta);
}

function selectHighlightedPurchProductOption(rowId) {
  const dd = document.getElementById('purchItemProductDropdown');
  if (!dd || !dd.classList.contains('open')) return false;
  const options = dd.querySelectorAll('.item-product-option');
  if (!options.length) return false;
  const idx = purchActiveDropdownIndex >= 0 && purchActiveDropdownIndex < options.length ? purchActiveDropdownIndex : 0;
  options[idx].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  return true;
}

function onPurchProductKeydown(event, rowId) {
  if (event.key === 'Escape') { hidePurchProductDropdown(); return; }
  if (event.key === 'ArrowDown') { event.preventDefault(); movePurchProductDropdownHighlight(1); return; }
  if (event.key === 'ArrowUp') { event.preventDefault(); movePurchProductDropdownHighlight(-1); return; }
}

function selectPurchProductFromDropdown(rowId, productId) {
  const row = purchItems.find(r => r.rowId === rowId);
  const product = purchProductsList.find(p => String(p.id) === String(productId));
  if (!row || !product) return;
  purchJustSelectedFromDropdown = rowId;
  applyProductToPurchRow(row, product);
  recalcPurchItemRow(rowId);
  hidePurchProductDropdown();
  // Both calls above re-render the row (fresh DOM nodes), so Quantity is
  // looked up fresh. Matched by its own class rather than by "does the
  // oninput attribute's text contain 'quantity'": a copy of another
  // function's call text goes stale the moment that function is renamed,
  // silently, while a class on the element cannot. Invoice Entry uses
  // data-field-wrap for the same reason — see js/invoice-items.js.
  // .select() rather than .focus() so the default "1" is replaced by the
  // next digit typed instead of being prepended to.
  document.querySelector(`#purchItemsTableBody tr[data-row="${rowId}"] .purch-qty-input`)?.select();
}

async function onPurchProductBlur(rowId, name) {
  hidePurchProductDropdown();
  if (purchJustSelectedFromDropdown === rowId) { purchJustSelectedFromDropdown = null; return; }
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return;
  const trimmed = (name || '').trim();
  row.product_name = trimmed;

  if (!trimmed) {
    row.product_id = null; row.hsn_code = ''; row.unit = ''; row.gst_percentage = 0; row.locked = false;
    recalcPurchItemRow(rowId);
    return;
  }

  const match = findProductByName(purchProductsList, trimmed);
  if (match) {
    applyProductToPurchRow(row, match);
    recalcPurchItemRow(rowId);
    return;
  }

  row.product_id = null; row.locked = false;
  renderPurchItemsTable();

  const ok = await showYesNo(`"${trimmed}" does not exist in Product Master. Would you like to add it?`, 'Product Not Found');
  const stillThere = purchItems.find(r => r.rowId === rowId);
  if (!stillThere) return;

  if (ok) {
    openPurchQuickAddProductModal(rowId, trimmed);
  } else {
    stillThere.product_name = '';
    stillThere.hsn_code = ''; stillThere.unit = ''; stillThere.gst_percentage = 0; stillThere.locked = false;
    renderPurchItemsTable();
    recalcPurchItemRow(rowId);
  }
}

function applyProductToPurchRow(row, product) {
  row.product_id = product.id;
  row.product_name = product.name;
  row.hsn_code = product.hsn_code || '';
  row.unit = product.unit || '';
  row.gst_percentage = +product.gst_percentage || 0;
  // Purchases enter what the vendor charges, not the selling price —
  // default_rate (the Product Master's SELLING price) would be actively
  // wrong to pre-fill here, so this always starts at 0 and the user
  // types the actual purchase cost, unlike Invoice Entry's equivalent.
  row.rate = 0;
  row.locked = true;
  renderPurchItemsTable();
}

function onPurchFieldChange(rowId, field, value) {
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return;
  if (field === 'hsn_code' || field === 'unit') {
    row[field] = value;
  } else if (field === 'discount_percentage' || field === 'gst_percentage') {
    row[field] = Math.min(100, Math.max(0, parseFloat(value) || 0));
  } else {
    row[field] = Math.max(0, parseFloat(value) || 0);
  }
  recalcPurchItemRowLive(rowId);
}

function onPurchGstBlur(rowId, el) {
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return;
  const raw = el.value.trim();
  const parsed = parseFloat(raw);
  const wasInvalid = raw !== '' && (isNaN(parsed) || parsed < 0 || parsed > 100);
  if (wasInvalid) showToast('GST % must be a number between 0 and 100 — corrected to ' + row.gst_percentage + '%.', 'error');
  el.value = row.gst_percentage;
}

// ── Quick Add Product modal (separate DOM id from Invoice Entry's own,
// so both can theoretically be loaded without id collisions — writes to
// the same shared products table either way) ──────
function ensurePurchQuickAddProductModal() {
  if (document.getElementById('purchQuickAddProductModal')) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'purchQuickAddProductModal';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <span class="modal-title"><i class="fas fa-box"></i> Quick Add Product</span>
        <button type="button" class="modal-close" onclick="closePurchQuickAddProductModal()" aria-label="Close"><i class="fas fa-times"></i></button>
      </div>
      <div class="modal-body">
        <p class="text-muted-sm mb-16">This is added to your Product Master and selected on this purchase automatically.</p>
        <div class="form-grid cols-2 mb-16">
          <div class="form-group">
            <label for="pqapName">Product Name <span class="text-required">*</span></label>
            <input type="text" id="pqapName" class="form-control">
          </div>
          <div class="form-group">
            <label for="pqapHSN">HSN Code <span class="text-required">*</span></label>
            <input type="text" id="pqapHSN" class="form-control" inputmode="numeric" maxlength="8"
                   oninput="clearPurchQuickAddHsnError()" aria-describedby="pqapHSNError">
            <div class="item-field-error" id="pqapHSNError"></div>
          </div>
        </div>
        <div class="form-grid cols-3 mb-16">
          <div class="form-group">
            <label for="pqapGstPct">GST Percentage</label>
            <select id="pqapGstPct" class="form-control">
              <option value="0">0%</option>
              <option value="5">5%</option>
              <option value="12">12%</option>
              <option value="18" selected>18%</option>
              <option value="28">28%</option>
            </select>
          </div>
          <div class="form-group">
            <label for="pqapUnit">Unit</label>
            <input type="text" id="pqapUnit" class="form-control" list="pqapUnitDatalist">
            <datalist id="pqapUnitDatalist">${COMMON_UNITS.map(u => `<option value="${u}">`).join('')}</datalist>
          </div>
          <div class="form-group">
            <label for="pqapRate">Selling Price (&#8377;)</label>
            <input type="number" id="pqapRate" class="form-control" min="0" step="0.01">
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-secondary" onclick="closePurchQuickAddProductModal()">Cancel</button>
        <button type="button" class="btn btn-primary" onclick="savePurchQuickAddProduct()"><i class="fas fa-save"></i> Save &amp; Use</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
}

function openPurchQuickAddProductModal(rowId, prefillName) {
  ensurePurchQuickAddProductModal();
  purchQuickAddTargetRowId = rowId;
  document.getElementById('pqapName').value = prefillName || '';
  document.getElementById('pqapHSN').value = '';
  clearPurchQuickAddHsnError();   // fresh dialog starts without a stale warning
  document.getElementById('pqapGstPct').value = '18';
  document.getElementById('pqapUnit').value = '';
  document.getElementById('pqapRate').value = '';
  document.getElementById('purchQuickAddProductModal')?.classList.add('open');
}

function closePurchQuickAddProductModal() {
  document.getElementById('purchQuickAddProductModal')?.classList.remove('open');
  purchQuickAddTargetRowId = null;
}

// Mirrors showQuickAddHsnError()/clearQuickAddHsnError() in
// js/invoice-items.js — the two Quick Add dialogs are separate DOM trees
// with their own element ids, so each owns its display helper while the
// rule itself stays in hsnMandatoryError() (js/utils.js).
function showPurchQuickAddHsnError(message) {
  const input = document.getElementById('pqapHSN');
  const slot = document.getElementById('pqapHSNError');
  if (slot) slot.textContent = message;
  if (input) { input.classList.add('error'); input.focus(); input.select(); }
}

function clearPurchQuickAddHsnError() {
  document.getElementById('pqapHSN')?.classList.remove('error');
  const slot = document.getElementById('pqapHSNError');
  if (slot) slot.textContent = '';
}

async function savePurchQuickAddProduct() {
  const name = document.getElementById('pqapName')?.value?.trim();
  if (!name) { showToast('Product name is required.', 'error'); return; }
  const dup = purchProductsList.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (dup) { showToast('Product already exists — select it from the list instead.', 'warning'); return; }

  const hsn = document.getElementById('pqapHSN')?.value?.trim();
  // Same mandatory-HSN rule as Invoice Entry's Quick Add — validated before
  // the request, leaving every other entered value untouched.
  const hsnError = hsnMandatoryError(hsn);
  if (hsnError) { showPurchQuickAddHsnError(hsnError); return; }
  const gstPct = parseFloat(document.getElementById('pqapGstPct')?.value) || 0;
  const unit = document.getElementById('pqapUnit')?.value?.trim() || '';
  const rate = parseFloat(document.getElementById('pqapRate')?.value) || 0;

  const { error } = await _supabase.from('products').insert({
    user_id: purchUserId, name, hsn_code: hsn, type: 'goods',
    gst_percentage: gstPct, default_rate: rate, unit, source: 'local'
  });
  if (error) { handleApiError(error, 'Could not add the product'); return; }

  purchProductsList = (await loadProductsList(purchUserId)) || purchProductsList;
  populatePurchProductDatalist();
  if (typeof loadProducts === 'function' && document.getElementById('prodTableBody')) {
    loadProducts(purchUserId);
  }
  showToast('Product added to Product Master!', 'success');

  const rowId = purchQuickAddTargetRowId;
  closePurchQuickAddProductModal();
  if (rowId) {
    const row = purchItems.find(r => r.rowId === rowId);
    if (row) {
      const newProd = findProductByName(purchProductsList, name);
      if (newProd) applyProductToPurchRow(row, newProd);
      recalcPurchItemRow(rowId);
    }
  }
}

// ── Recalc / rollups ────────────────────────────────
function recalcPurchItemRow(rowId) {
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return;
  row.taxable_value = lineTaxableValue(row.quantity, row.rate, row.discount_percentage);
  const calc = calcGST(row.taxable_value, row.gst_percentage || 0, getPurchSupplyType());
  row.gst_amount = calc.gstAmount;
  row.igst = calc.igst; row.cgst = calc.cgst; row.sgst = calc.sgst;
  row.total_amount = round2(row.taxable_value + calc.gstAmount);
  renderPurchItemsTable();
  computePurchRollups();
}

function recalcPurchItemRowLive(rowId) {
  const row = purchItems.find(r => r.rowId === rowId);
  if (!row) return;
  row.taxable_value = lineTaxableValue(row.quantity, row.rate, row.discount_percentage);
  const calc = calcGST(row.taxable_value, row.gst_percentage || 0, getPurchSupplyType());
  row.gst_amount = calc.gstAmount;
  row.igst = calc.igst; row.cgst = calc.cgst; row.sgst = calc.sgst;
  row.total_amount = round2(row.taxable_value + calc.gstAmount);
  updatePurchRowComputedCells(row);
  computePurchRollups();
}

function updatePurchRowComputedCells(row) {
  const tr = document.querySelector(`#purchItemsTableBody tr[data-row="${row.rowId}"]`);
  if (!tr) return;
  const taxableCell = tr.querySelector('.purch-taxable-cell');
  const totalCell = tr.querySelector('.purch-total-cell');
  if (taxableCell) taxableCell.textContent = '₹' + formatNum(row.taxable_value);
  if (totalCell) totalCell.textContent = '₹' + formatNum(row.total_amount);
}

function recalcAllPurchRows() {
  purchItems.forEach(row => {
    row.taxable_value = lineTaxableValue(row.quantity, row.rate, row.discount_percentage);
    const calc = calcGST(row.taxable_value, row.gst_percentage || 0, getPurchSupplyType());
    row.gst_amount = calc.gstAmount;
    row.igst = calc.igst; row.cgst = calc.cgst; row.sgst = calc.sgst;
    row.total_amount = round2(row.taxable_value + calc.gstAmount);
  });
  renderPurchItemsTable();
  computePurchRollups();
}

function computePurchRollups() {
  const rows = purchItems.filter(r => r.product_name && r.taxable_value > 0);
  const productTaxable = round2(rows.reduce((s, r) => s + r.taxable_value, 0));
  const productIgst    = round2(rows.reduce((s, r) => s + r.igst, 0));
  const productCgst    = round2(rows.reduce((s, r) => s + r.cgst, 0));
  const productSgst    = round2(rows.reduce((s, r) => s + r.sgst, 0));

  // Freight joins the purchase ONCE, here: its charge is added to the
  // taxable base and its GST to the tax, and neither is added anywhere
  // else. The product figures above are computed before this and are not
  // touched by it - no line's Qty, Rate, Discount, GST% or Taxable Value
  // changes because the vendor billed for delivery. With no freight every
  // figure below is bit for bit the one this function has always produced.
  const transport = purchTransportTax();
  const transportGst = transport.gstAmount;

  const taxable = round2(productTaxable + (transport.charge || 0));
  const igst    = round2(productIgst + transport.igst);
  const cgst    = round2(productCgst + transport.cgst);
  const sgst    = round2(productSgst + transport.sgst);
  const gstAmt  = round2(igst + cgst + sgst);
  const rawTotal = taxable + gstAmt;
  const grandTotal = Math.round(rawTotal);
  const roundOff = round2(grandTotal - rawTotal);
  const gstPercentage = taxable > 0 ? round2(gstAmt / taxable * 100) : 0;

  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('purchItemsSubtotal', formatNum(taxable));
  set('purchItemsGstAmt', formatNum(gstAmt));
  set('purchItemsRoundOff', (roundOff >= 0 ? '+' : '') + formatNum(roundOff));
  set('purchItemsGrandTotal', formatNum(grandTotal));
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('purchItemsIGST', formatNum(igst));
  setTxt('purchItemsCGST', formatNum(cgst));
  setTxt('purchItemsSGST', formatNum(sgst));
  setTxt('purchItemsTransportGst', formatNum(transportGst));
  const wordsEl = document.getElementById('purchItemsAmountWords');
  if (wordsEl) wordsEl.textContent = numberToWordsINR(grandTotal);

  // Keep the Payment section's read-only balance preview in step with the
  // Grand Total — editing any item line changes what's owed, so the
  // remaining balance has to follow. Same wiring as Invoice Entry:
  // grandTotal is passed in explicitly because that function recomputes
  // from here when called on its own, so handing it the value avoids
  // recursing back into this one.
  if (typeof renderPurchPaymentPreview === 'function') renderPurchPaymentPreview(grandTotal);

  const header = { taxable_amount: taxable, gst_percentage: gstPercentage, gst_amount: gstAmt, igst, cgst, sgst, total_amount: grandTotal, round_off: roundOff };
  // Only the form that offers the field sends it. Purchase Order entry and
  // Purchase Returns share this grid and must not name columns their own
  // tables do not have - and an absent key means "not touching freight",
  // which the server reads as leave-it-alone rather than clear-it.
  //
  // transport_gst_amount travels with the charge so the caller has the
  // whole picture, but the SERVER re-derives it from the charge and rate
  // before storing - see routes/purchases.js. All three are null, never 0,
  // when nothing was billed.
  if (purchTransportEnabled()) {
    header.transport_charge = transport.charge;
    header.transport_gst_rate = transport.charge === null ? null : transport.rate;
    header.transport_gst_amount = transport.charge === null ? null : round2(transportGst);
  }
  return header;
}

function validatePurchaseItems() {
  const rows = purchItems.filter(r => r.product_name && r.quantity > 0 && r.rate >= 0);
  if (!rows.length) { showToast('Add at least one product with a quantity and rate.', 'error'); return false; }

  // Freight that was actually billed has to say what it was taxed at. The
  // rate decides the input tax credit claimed, so it is the person's to
  // choose and never guessed: an unchosen rate stops the save here rather
  // than storing freight with no rate behind it. The server refuses the
  // same combination, so this is the friendly half of one rule, not the
  // only half.
  //
  // A charge of 0 needs no rate - nothing was taxed - and neither does a
  // blank charge, which is every purchase saved before this field existed.
  if (purchTransportEnabled()) {
    const charge = purchTransportCharge();
    if (charge !== null && charge > 0 && purchTransportRate() === null) {
      showToast('Choose the GST rate the vendor charged on transport.', 'error');
      document.getElementById('purchItemsTransportRate')?.focus();
      return false;
    }
  }
  return true;
}

// ── Save orchestration ───────────────────────────────
// Header upsert + line-item replace + stock delta, one Postgres
// transaction (server/routes/purchases.js) — same shape as
// js/invoice-items.js's saveInvoiceWithItems(), generalized over `kind`.
async function savePurchaseWithItems(kind, headerBase, editId, userId) {
  if (!validatePurchaseItems()) return false;

  // A serial-tracked line must carry exactly one number per unit. Checked
  // here so the person is told which line is short while they can still
  // fix it, rather than after the save is refused.
  if (typeof serialLinesProblem === 'function') {
    const problem = await serialLinesProblem(purchItems);
    if (problem) { showToast(problem, 'error'); return false; }
  }

  const header = { ...headerBase, ...computePurchRollups() };
  const items = purchItems
    .filter(r => r.product_name && r.taxable_value >= 0)
    .map(r => ({
      product_id: r.product_id, product_name: r.product_name, hsn_code: r.hsn_code, unit: r.unit,
      quantity: r.quantity, rate: r.rate, discount_percentage: r.discount_percentage, gst_percentage: r.gst_percentage,
      taxable_value: r.taxable_value, gst_amount: r.gst_amount, igst: r.igst, cgst: r.cgst, sgst: r.sgst,
      total_amount: r.total_amount,
      // One serial per unit received, for a serial-tracked product. The
      // server refuses a count that does not match the quantity, so this
      // is sent exactly as entered rather than padded or trimmed here.
      serials: Array.isArray(r.serials) ? r.serials : undefined,
      purchase_order_item_id: r.purchase_order_item_id || undefined
    }));

  try {
    const { id } = await apiFetch(`/purchases/${kind}/save-with-items`, {
      method: 'POST',
      body: JSON.stringify({ editId, header, items })
    });
    return id;
  } catch (error) {
    handleApiError(error, 'Could not save the purchase');
    return false;
  }
}

// ── Cascade permanent delete (invoked from purchase-list.js,
// purchase-returns.js) ──────────────
async function cascadePurchaseItemsDelete(kind, id) {
  try {
    await apiFetch(`/purchases/${kind}/${id}/cascade-delete`, { method: 'POST' });
  } catch (error) {
    handleApiError(error, 'Could not delete the purchase items');
  }
}
