// =============================================
// Invoice Line Items — Product Master driven
// Shared by B2B (gstr1.html) and B2C (b2c.html) invoice entry.
// Also safe to include (function-only, no DOM) on invoice-list.html
// for the cascade-delete helper.
// =============================================

let currentItems = [];
let itemsProductsList = [];
let itemsFormPrefix = null;   // 'b2b' | 'b2c'
let itemsUserId = null;
let itemsRowSeq = 0;
let quickAddTargetRowId = null;

// ── Init ──────────────────────────────────────────
// The invoice-level Warranty Period is the DEFAULT for every line. A line
// follows it until someone changes that line's own dropdown, after which the
// line is authoritative and a later change to the header leaves it alone.
//
// `warranty_overridden` is what separates the two, and it is set by an actual
// edit rather than inferred from the number - two rows can legitimately both
// read 12 Months, one because it inherited and one because it was chosen.
let itemsHeaderWarrantyMonths = null;

function setItemsHeaderWarrantyDefault(months) {
  const n = parseInt(months, 10);
  itemsHeaderWarrantyMonths = n > 0 ? n : null;
}

// Called when the header period changes. Only rows still following the header
// move; an explicit 6 Months or No Warranty stays exactly as chosen.
function applyHeaderWarrantyToItems(months) {
  setItemsHeaderWarrantyDefault(months);
  if (!itemsWarrantyEnabled()) return;
  let changed = 0;
  currentItems.forEach(row => {
    if (row.warranty_overridden) return;
    if (row.warranty_period_months !== itemsHeaderWarrantyMonths) changed++;
    row.warranty_period_months = itemsHeaderWarrantyMonths;
  });
  if (changed) { renderItemsTable(); persistItemsDraft(); }
}

// This grid is shared with Proforma Entry, which mounts it with the
// 'proforma' prefix. Warranty belongs to a sale, not to a quotation, so the
// column exists only on the tax invoice - the proforma grid keeps exactly
// the columns it had.
function itemsWarrantyEnabled() {
  return itemsFormPrefix === 'invoice';
}

// ── Transport charge ──────────────────────────────
// An optional delivery charge billed on the document, taxed at the
// principal supply's rate (invoicePrincipalGstRate, below).
//
// On the tax invoice, and on the proforma that quotes it: a quotation has
// to price delivery exactly the way the invoice will, or the customer is
// quoted one total and billed another. proforma_invoices carries the same
// two columns (migration_proforma_transport_charge.sql). Every other form
// sharing this grid stays without it, because a field that silently
// vanished on save would be worse than no field.
function itemsTransportEnabled() {
  return itemsFormPrefix === 'invoice' || itemsFormPrefix === 'proforma';
}

// Where a line falls back to PCS rather than to "Select Unit".
//
// Both forms this grid serves. A quotation is priced per piece far more
// often than not, and the invoice screen was asked for the same thing: a
// row that opened on PCS and then went blank the moment a product was
// picked read as the screen losing the value, and every line had to be set
// by hand again.
//
// THE TRADE-OFF, stated plainly because it is a real one. An invoice line's
// unit becomes the UQC on a GSTR-1 line. This function previously returned
// Proforma only, so that a product the Product Master records no unit for
// left the box empty and the person said what the goods were counted in,
// rather than PCS reaching a return unchosen. Defaulting here means a line
// can now file as PCS because nobody changed it. That was asked for
// deliberately; the Product Master still wins wherever it says anything, so
// the default only covers the master's silence.
function itemsUnitFallsBackToDefault() {
  return itemsFormPrefix === 'invoice' || itemsFormPrefix === 'proforma';
}

// Where a billed line has to NAME a unit before the document can be saved.
//
// On a tax invoice the unit becomes the UQC on a GSTR-1 line, so a line
// that names none cannot be filed - and the grid says so next to the box
// rather than letting the save fail at the server.
//
// What this does NOT do any more is demand a separate act of confirmation
// on top of a unit that is already there. It used to: a row carried a
// unit_confirmed flag, and PCS that arrived from the default was refused
// until somebody re-picked the same value from the dropdown. That read as
// a bug every time, because it is indistinguishable from one - the box
// plainly said PCS and the screen plainly said "Please select Unit (UQC)".
// The value in the dropdown is the decision; there is nothing else to ask.
//
// Invoice only. A quotation reaches no return, so the fallback stays pure
// convenience there and Save does not block on it - proforma-pdf.js prints
// a blank unit as '-' precisely because a quotation may have none.
function itemsUnitIsRequired() {
  return itemsFormPrefix === 'invoice';
}

// Has a unit actually been named on this row?
//
// The placeholder at the top of the dropdown carries value="" - that empty
// VALUE is the only thing the grid reads as "no unit", never the label next
// to it. The label is checked for too, so that the words "Select Unit"
// arriving as a value (a hand-built payload, a restored draft) cannot pass
// itself off as a UQC. Trimmed, because a value of nothing but spaces is
// not a unit either.
function itemsUnitIsChosen(unit) {
  const v = String(unit == null ? '' : unit).trim();
  return !!v && v.toUpperCase() !== 'SELECT UNIT';
}

// Is this exactly a unit the GST portal recognises?
//
// Exact: the dropdown's option values are already upper-case codes, so
// anything that differs in case or spacing came from somewhere else -
// a legacy free-typed unit on an old invoice - and has to be re-picked
// rather than quietly filed as a UQC the portal will reject.
function itemsUnitIsValidUqc(unit) {
  return typeof GST_UQC_MASTER !== 'undefined'
    && GST_UQC_MASTER.some(u => u.code === unit);
}

// The inline message under a row's Unit dropdown — '' when the row is
// fine, which is also what every other field's *Error() helper returns.
// Only a row that is actually being billed is ever complained about: an
// untouched spare row at the bottom of the grid is not an error.
//
// One condition, so the message cannot contradict the box: the dropdown is
// empty. Whether the value got there from the PCS default, the Product
// Master or the person's own hand makes no difference to whether the line
// names a unit, which is the only thing a GSTR-1 line needs. A unit that
// is present but not a real UQC is a different complaint with its own
// message - see validateInvoiceItems().
function unitError(row) {
  if (!row || !row.product_name) return '';
  if (!itemsUnitIsRequired()) return '';
  return itemsUnitIsChosen(row.unit) ? '' : 'Please select Unit (UQC)';
}

// The rate a delivery charge is taxed at: the rate of the PRINCIPAL SUPPLY
// on this invoice, never a rate of transport's own.
//
// Delivery billed alongside goods is part of the value of that supply, so
// it follows what is being delivered - 5% goods carry 5% delivery, 18%
// goods carry 18%. There is no fixed transport rate.
//
// Returns null when the invoice cannot say what the principal supply is:
//
//   no taxable line at all   nothing for the charge to follow
//   more than one rate       WHICH supply is principal is a fact about the
//                            goods, not something any rate can be read off.
//                            Nothing in this app records it (products
//                            .supply_bundle / .principal_gst_rate describe a
//                            bundle INSIDE one product and are Product
//                            Master validation only - no invoice reads
//                            them), so it is refused rather than guessed.
//                            Save blocks; see validateInvoiceItems().
//
// Only TAXABLE lines are considered: a nil-rated or exempt line is not a
// taxable supply, and counting its 0% would make every invoice carrying one
// look mixed.
function invoicePrincipalGstRate() {
  const rates = [...new Set(currentItems
    .filter(r => r.product_name && +r.taxable_value > 0
      && gstIsTaxableTreatment(gstTreatmentOf(r)))
    .map(r => +r.gst_percentage || 0))];
  return rates.length === 1 ? rates[0] : null;
}

// What is in the box, as a number or null.
//
// Blank is null, NOT 0: "no transport was charged" and "transport was
// charged and it was free" are different facts, and only the first one
// leaves the invoice exactly as it would have been without this feature.
// A negative or unparseable entry also reads as null here so the on-screen
// total never runs away while someone is mid-keystroke; the server is what
// refuses it (utils/validation.js), and validateInvoiceItems() is what stops
// the save.
// ── The currency this invoice is billed in ────────────
// Null is rupees, and rupees is every invoice this page has ever written.
// An export can be billed in the buyer's currency instead: the grid then
// reads and shows the foreign figures, because that is what the exporter
// types and what the buyer is charged. The rupee value is derived from it
// at save time (invoiceHeaderInInr / invoiceLinesInInr) and never the other
// way round, so the typed amount is never rounded through a conversion.
//
// Invoice Entry owns the choice and calls setInvoiceCurrency(); Proforma
// Entry loads this same grid and never calls it, so nothing there changes.
let invoiceCurrency = null;      // { code: 'USD', symbol: '$' }
let invoiceExchangeRate = 0;     // rupees per ONE unit of that currency

function setInvoiceCurrency(currency, exchangeRate) {
  invoiceCurrency = (currency && currency.code) ? { code: currency.code, symbol: currency.symbol || currency.code } : null;
  invoiceExchangeRate = invoiceCurrency ? (parseFloat(exchangeRate) || 0) : 0;
  // The rows are untouched: the same numbers, now read in a different
  // currency. Only how they are LABELLED changes, so switching back and
  // forth cannot alter what was typed.
  paintItemsCurrencyLabels();
  renderItemsTable();
  computeInvoiceRollups();
}

function invoiceCurrencyCode() { return invoiceCurrency ? invoiceCurrency.code : 'INR'; }
function invoiceCurrencySymbol() { return invoiceCurrency ? invoiceCurrency.symbol : '₹'; }
function invoiceIsForeignCurrency() { return !!invoiceCurrency && invoiceExchangeRate > 0; }

// One figure, converted once. Rounded to the paise, because that is what
// the rupee columns and every return built on them hold.
function toInvoiceInr(amount) { return round2((+amount || 0) * invoiceExchangeRate); }

function invoiceTransportCharge() {
  if (!itemsTransportEnabled()) return null;
  const el = document.getElementById('itemsTransportCharge');
  if (!el) return null;
  const raw = String(el.value == null ? '' : el.value).trim();
  if (raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return round2(n);
}

// The tax on it, at the principal supply's rate and split by the invoice's
// own supply type. calcGST is the app's one GST engine - the same call every
// product line makes - so transport cannot drift from the rest of the
// invoice, and there is no second splitter here.
//
// An undeterminable principal rate yields no tax and `rate: null`. The
// running total then shows the charge untaxed, which is visibly incomplete
// on purpose - and Save refuses it, so nothing incomplete can be stored.
function invoiceTransportTax(charge) {
  const rate = invoicePrincipalGstRate();
  if (charge === null || rate === null) {
    return { gstAmount: 0, igst: 0, cgst: 0, sgst: 0, rate };
  }
  const split = calcGST(charge, rate, getInvoiceSupplyType());
  // The delivery's tax is the SUM of its own split, not calcGST's
  // gstAmount. The two differ by a paisa when the combined tax has a
  // half-paisa in it: an intra-state 55.40 at 12% is 3.32 of CGST and 3.32
  // of SGST, so the tax charged is 6.64, while rounding 6.648 in one step
  // says 6.65. Only the split reaches the IGST/CGST/SGST totals - here, in
  // rollupFigures(), and in the proforma's own rollup - so quoting 6.65 as
  // "Transport GST" showed, and stored, a figure a paisa out of step with
  // the tax actually charged, which left the printed totals column failing
  // to add up to the Grand Total. routes/invoices.js and routes/
  // documents.js derive the stored column the same way.
  //
  // No total moves: every figure below this line already came from the
  // split. This brings the quoted figure into line with them.
  const gstAmount = round2(split.igst + split.cgst + split.sgst);
  return { ...split, gstAmount, rate };
}

// Typing in the box recomputes the invoice, exactly as editing a line does.
function onTransportChargeInput() {
  computeInvoiceRollups();
}

// Reopening a saved invoice. NULL restores as an empty box, which is what it
// meant; 0 restores as "0" because a zero charge was a real decision.
function restoreInvoiceTransport(rec) {
  const el = document.getElementById('itemsTransportCharge');
  if (!el) return;
  const stored = rec && rec.transport_charge;
  // The RAW number, never formatNum(). This is an <input type="number">,
  // and en-IN grouping makes 1000 into "1,000.00" - which such an input
  // refuses, leaving the box empty. The charge would then look like it was
  // never billed, and re-saving would clear it.
  el.value = (stored === null || stored === undefined || stored === '')
    ? '' : String(Number(stored));
  computeInvoiceRollups();
}

// Blank first: warranty is optional and must never be implied by a default.
function warrantyOptionsHtml(selected) {
  const sel = parseInt(selected, 10) || '';
  return '<option value="">-</option>' + WARRANTY_PERIOD_OPTIONS.map(o =>
    `<option value="${o.months}"${String(sel) === String(o.months) ? ' selected' : ''}>${escItemHtml(o.label)}</option>`).join('');
}

async function initInvoiceItems(userId, formPrefix) {
  itemsUserId = userId;
  itemsFormPrefix = formPrefix;
  // Reading the product list is a local DB read (or a local-storage
  // read in demo mode) — never a network call, so this always succeeds
  // instantly even if the website/internet is down (requirement 7).
  // loadProductsList() returns null when the read failed. Keeping the
  // previous list (rather than replacing it with an empty one) is what
  // stops the Quick Add prompt from offering to create products that
  // are already in the master.
  itemsProductsList = (await loadProductsList(userId)) || [];
  renderItemsSectionShell('itemsSection');
  ensureQuickAddProductModal();
  populateItemsProductDatalist();
  if (!currentItems.length) addItemRow();
  setupItemsDraftAutosave(formPrefix + '_invoice');
  renderProductSyncNotice();
  window.addEventListener('productSyncUpdated', async () => {
    itemsProductsList = (await loadProductsList(itemsUserId)) || itemsProductsList;
    populateItemsProductDatalist();
    renderProductSyncNotice();
  });
}

// A calm, always-present line — never an error toast — telling the
// user where their product list came from. Purely informational and
// computed from what's already in localStorage; never waits on or is
// affected by whether a background sync is in flight or has failed
// (requirements 2, 4, 6).
function renderProductSyncNotice() {
  const el = document.getElementById('productSyncNotice');
  if (!el) return;
  if (typeof getProductSyncMeta !== 'function') { el.innerHTML = ''; return; }

  const meta = getProductSyncMeta();
  const rel = typeof formatRelativeTime === 'function' ? formatRelativeTime(meta.lastSyncAt) : '';
  const stale = typeof isProductSyncStale === 'function' ? isProductSyncStale(meta) : false;
  const whenText = meta.lastSyncAt ? `last synced ${rel}` : 'not yet synced';

  const usingCached = meta.status === 'error' || meta.status === 'not_configured' || stale;
  const text = usingCached ? `Using cached products (${whenText})` : `Products ${whenText}`;

  el.innerHTML = `<i class="fas fa-${usingCached ? 'database' : 'check-circle'}"></i> ${text}`;
}

function getInvoiceSupplyType() {
  // invoice.html's unified form uses one #invSupply select regardless of
  // B2B/B2C classification; gstr1.html/b2c.html (kept as redirect stubs)
  // still use their original per-page ids.
  const generic = document.getElementById('invSupply');
  if (generic) return generic.value || 'intrastate';
  const id = itemsFormPrefix === 'b2b' ? 'b2bSupply' : 'b2cSupply';
  return document.getElementById(id)?.value || 'intrastate';
}

// ── Shell markup ──────────────────────────────────
function renderItemsSectionShell(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = `
    <div class="section-title mb-14">Products</div>
    <div id="productSyncNotice" class="fs-12 text-muted-sm mb-10"></div>
    <div class="table-wrapper items-table-wrapper mb-16">
      <table class="data-table items-table-fixed${itemsWarrantyEnabled() ? ' items-table-warranty' : ''}" id="itemsTable">
        <thead>
          <tr>
            <th>Product <span class="text-required">*</span></th>
            <th>HSN</th>
            <th>Unit</th>
            <th>GST Treatment</th>
            <th class="text-center">Qty</th>
            <th class="text-right" id="itemsRateHeader">Rate (&#8377;)</th>
            <th class="text-center">Discount %</th>
            <th class="text-center">GST %</th>
            <th class="text-center">Cess %</th>
            <th class="text-right">Taxable Value</th>
            ${itemsWarrantyEnabled() ? '<th class="text-center">Warranty</th>' : ''}
            <th class="text-right">Total</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="itemsTableBody"></tbody>
      </table>
    </div>
    <button type="button" class="btn btn-secondary btn-sm mb-20" onclick="addItemRow()"><i class="fas fa-plus"></i> Add Row</button>

    <div class="calc-box mb-20">
      <!-- Shown ONLY when a machine taken in exchange actually reduced the
           taxable value, which under the production default never happens.
           It sits above the Subtotal because the Subtotal already has the
           credit taken off: the lines carry it, not the header. -->
      <div class="calc-row" id="itemsExchangeRow" style="display:none;">
        <span class="label" id="itemsExchangeLabel">Less: Machine Received in Exchange</span>
        <span class="value"><input type="text" id="itemsExchangeCredit" class="form-control calc-input-sm" readonly aria-label="Less: Machine Received in Exchange"></span>
      </div>
      <div class="calc-row">
        <span class="label">Subtotal (Taxable Value)</span>
        <span class="value"><input type="text" id="itemsSubtotal" class="form-control calc-input-sm" readonly aria-label="Subtotal"></span>
      </div>
      <div class="calc-row">
        <span class="label">GST Amount</span>
        <div class="calc-tax-row">
          <span class="text-muted-sm">IGST: <b id="itemsIGST">0.00</b></span>
          <span class="text-muted-sm">CGST: <b id="itemsCGST">0.00</b></span>
          <span class="text-muted-sm">SGST: <b id="itemsSGST">0.00</b></span>
        </div>
        <span class="value"><input type="text" id="itemsGstAmt" class="form-control calc-input-sm" readonly aria-label="GST Amount"></span>
      </div>
      <div class="calc-row d-none" id="itemsCessRow">
        <span class="label">Compensation Cess</span>
        <span class="value"><b id="itemsCess">0.00</b></span>
      </div>
      ${itemsTransportEnabled() ? `
      <!-- Transport is an invoice-level charge, not a product. It lives in
           the totals box, below the product table, so it can never be
           mistaken for a line with a quantity, an HSN or a rate. -->
      <div class="calc-row calc-row-transport">
        <span class="label">Transport Charge</span>
        <span class="value"><input type="number" id="itemsTransportCharge" class="form-control calc-input-sm"
               min="0" step="0.01" placeholder="0.00" aria-label="Transport Charge"
               oninput="onTransportChargeInput()"></span>
      </div>
      <div class="calc-row">
        <span class="label">Transport GST</span>
        <div class="calc-tax-row">
          <!-- The principal supply's rate, filled in by the rollup. Not a
               fixed number: delivery follows what is being delivered. -->
          <span class="text-muted-sm" id="itemsTransportRate">&ndash;</span>
        </div>
        <span class="value"><b id="itemsTransportGst">0.00</b></span>
      </div>
      <div class="calc-row d-none" id="itemsTransportNoteRow">
        <span class="label"></span>
        <span class="value fs-12 text-danger text-right" id="itemsTransportNote"></span>
      </div>
      ` : ''}
      <div class="calc-row">
        <span class="label">Round Off</span>
        <span class="value"><input type="text" id="itemsRoundOff" class="form-control calc-input-sm" readonly aria-label="Round Off"></span>
      </div>
      <div class="calc-row total">
        <span class="label">Grand Total</span>
        <span class="value"><input type="text" id="itemsGrandTotal" class="form-control calc-input-total" readonly aria-label="Grand Total"></span>
      </div>
      <div class="calc-row">
        <span class="label">Amount in Words</span>
        <span class="value fs-12 text-muted-sm text-right" id="itemsAmountWords"></span>
      </div>
      <!-- An old machine taken in part exchange does NOT reduce the tax, so
           the Grand Total above is the full value of the supply and stays
           that way: Rule 27, consideration not wholly in money. What it does
           reduce is what the customer still has to hand over.
           Shown here because the screen otherwise looks like it did nothing
           with the machine that was just recorded. Both rows are hidden on
           every invoice without a trade-in. -->
      <div class="calc-row" id="itemsPartExchangeRow" style="display:none;">
        <span class="label">Less: Old Machine Received</span>
        <span class="value"><b id="itemsPartExchangeValue" class="text-danger">0.00</b></span>
      </div>
      <div class="calc-row total" id="itemsBalancePayableRow" style="display:none;">
        <span class="label">Payable After Exchange</span>
        <span class="value"><b id="itemsBalancePayable"></b></span>
      </div>
      <div class="calc-row" id="itemsPartExchangeNoteRow" style="display:none;">
        <span class="label"></span>
        <span class="value fs-12 text-muted-sm text-right">
          GST is charged on the full &#8377;<span id="itemsPartExchangeGross"></span>.
          Any cash payment entered below reduces this further.
        </span>
      </div>
      <!-- Both figures, on an invoice billed abroad: what the buyer pays and
           what the return reports. Hidden on every rupee invoice, so the
           summary above is untouched for domestic work. -->
      <div id="invFxSummary" class="d-none">
        <div class="calc-row">
          <span class="label" id="invFxTotalLabel">Invoice Total</span>
          <span class="value fw-700 text-right" id="invFxTotal"></span>
        </div>
        <div class="calc-row">
          <span class="label">Exchange Rate</span>
          <span class="value fs-12 text-muted-sm text-right" id="invFxRate"></span>
        </div>
        <div class="calc-row">
          <span class="label">INR Equivalent</span>
          <span class="value fw-700 text-right" id="invFxInr"></span>
        </div>
      </div>
    </div>

    <datalist id="itemsProductDatalist"></datalist>
  `;
  paintItemsCurrencyLabels();
  ['b2bSupply','b2cSupply','invSupply'].forEach(id => document.getElementById(id)?.addEventListener('change', recalcAllRows));
}

function populateItemsProductDatalist() {
  const dl = document.getElementById('itemsProductDatalist');
  if (dl) dl.innerHTML = itemsProductsList.map(p => `<option value="${escItemHtml(p.name)}"></option>`).join('');
}

// The unit a fresh line starts on. Typing an invoice is the common case and
// almost every line is counted in pieces, so the row opens on PCS instead of
// on "Select Unit" and the user changes it only when it is something else.
//
// It applies to NEW BLANK rows only. A row loaded from a saved invoice keeps
// whatever it was saved with - including nothing - and a row filled from the
// Product Master takes that product's unit, empty or not: the master is what
// says how a product is counted, and defaulting over its silence would put a
// unit on a GSTR-1 line that nobody chose.
//
// PCS is one of the UQCs the GSTR-1 export can emit (GSTR1_UQC_MAP), so a
// line left on the default still files.
const DEFAULT_ITEM_UNIT = 'PCS';

// ── Row lifecycle ─────────────────────────────────
function blankRow() {
  itemsRowSeq++;
  return {
    rowId: 'row' + itemsRowSeq, product_id: null, product_name: '', hsn_code: '', unit: DEFAULT_ITEM_UNIT,
    // Set the moment the person picks a unit from the dropdown themselves.
    // From then on nothing else writes to row.unit - picking a product,
    // clearing the name, re-rendering - so a hand-chosen BOX survives
    // everything that happens afterwards on that line. Client-side only:
    // the save payload names its columns explicitly, so this never reaches
    // the server.
    unit_touched: false,
    quantity: 1, rate: 0, discount_percentage: 0, gst_percentage: 0,
    // Nil-rated / exempt / non-GST lines are reported in GSTR-1 table 8,
    // not as taxable supplies. 'taxable' is every line raised before this.
    gst_treatment: 'taxable',
    // Compensation cess, charged on top of GST on a short list of goods.
    // The rate comes from the product master and is editable per line, the
    // same arrangement the GST rate has.
    cess_rate: 0, cess_amount: 0,
    // A row added after the header was set inherits it, and is still
    // following it until the user says otherwise.
    warranty_period_months: itemsHeaderWarrantyMonths, warranty_overridden: false,
    taxable_value: 0, gst_amount: 0, igst: 0, cgst: 0, sgst: 0, total_amount: 0, locked: false
  };
}

function addItemRow() {
  currentItems.push(blankRow());
  renderItemsTable();
  // The totals have to be drawn even though a blank row adds nothing to
  // them. This is the FIRST thing that runs on a new invoice
  // (initInvoiceItems opens one empty row), and every box the rollup
  // fills - Subtotal, GST, Round Off, Grand Total, and the payment
  // preview's Grand Total / Amount Received / Remaining Balance / Status -
  // is an input with no value in the markup. Without this they stay
  // literally empty until the user happens to type into a line, which
  // reads as a broken page rather than an invoice worth zero.
  //
  // removeItemRow() has always done this; addItemRow() never did.
  computeInvoiceRollups();
  persistItemsDraft();
}

function removeItemRow(rowId) {
  currentItems = currentItems.filter(r => r.rowId !== rowId);
  if (!currentItems.length) currentItems.push(blankRow());
  renderItemsTable();
  computeInvoiceRollups();
  persistItemsDraft();
}

function resetInvoiceItems() {
  currentItems = [blankRow()];
  renderItemsTable();
  computeInvoiceRollups();
}

function loadItemsIntoTable(rows) {
  // An invoice billed abroad is reopened in the currency it was billed in.
  // The stored rupee columns were DERIVED from these at save time, so
  // reading them back would put 83,250 in a box that says $ - and re-saving
  // would then convert it again. Invoice Entry sets the currency before it
  // loads the lines (restoreExportFields runs first), so by here the answer
  // is already known.
  const foreign = invoiceIsForeignCurrency();
  const billed = (r, fx, inr) => (foreign && r[fx] !== null && r[fx] !== undefined ? +r[fx] : (+r[inr] || 0));
  currentItems = rows.map(r => {
    itemsRowSeq++;
    return {
      rowId: 'row' + itemsRowSeq, product_id: r.product_id || null, product_name: r.product_name || '',
      hsn_code: r.hsn_code || '', unit: r.unit || '',
        // Saved as it stands: whatever unit this line was filed with is the
        // unit of that line, so reopening it does not ask again and picking
        // a different product will not overwrite it. A line saved with NO
        // unit (an old invoice) stays empty and is the one case re-saving
        // will ask about.
        unit_touched: !!r.unit,
        quantity: +r.quantity || 1,
      rate: billed(r, 'fx_rate', 'rate'),
      discount_percentage: +r.discount_percentage || 0, gst_percentage: +r.gst_percentage || 0,
      cess_rate: +r.cess_rate || 0, cess_amount: +r.cess_amount || 0,
      taxable_value: billed(r, 'fx_taxable_value', 'taxable_value'),
      gst_amount: +r.gst_amount || 0, igst: +r.igst || 0,
      cgst: +r.cgst || 0, sgst: +r.sgst || 0,
      total_amount: billed(r, 'fx_total_amount', 'total_amount'),
      // Reopening an invoice must not drop the cover each line was sold with.
      // NULL stays null rather than becoming 0, so the row reads as 'no
      // warranty' rather than a warranty of zero months.
      warranty_period_months: parseInt(r.warranty_period_months, 10) > 0
        ? parseInt(r.warranty_period_months, 10) : null,
      // The database records what each line WAS, not whether it was following
      // the header. The one honest reading is that a line matching the header
      // was inheriting and any other value was deliberate - so changing the
      // header still moves the followers and leaves a 6-month or No-Warranty
      // line alone. Within a session it is a real edit, never this inference,
      // that marks a row overridden.
      warranty_overridden:
        (parseInt(r.warranty_period_months, 10) > 0
          ? parseInt(r.warranty_period_months, 10) : null) !== itemsHeaderWarrantyMonths,
      // A line saved before treatments existed is taxable, which is what
      // it was reported as.
      gst_treatment: gstTreatmentOf(r),
      locked: !!(r.product_id || (r.hsn_code && findProductByName(itemsProductsList, r.product_name)))
    };
  });
  if (!currentItems.length) currentItems.push(blankRow());
  // The tax on a foreign line is not stored in that currency - only the
  // rate, the value and the total are - so it is recomputed from the rate
  // and the GST%, exactly as it would be if the line had just been typed.
  if (foreign) { recalcAllRows(); return; }
  renderItemsTable();
  computeInvoiceRollups();
}

// Legacy invoices (pre-existing single flat-amount rows, no line items):
// synthesize one in-memory, fully-editable row from the old header fields.
// Nothing is written until the user hits Save — opening Edit alone never
// touches the database.
function synthesizeLegacyItemRow(rec) {
  itemsRowSeq++;
  currentItems = [{
    rowId: 'row' + itemsRowSeq, product_id: null, product_name: 'Legacy Entry',
    hsn_code: '', unit: '', quantity: 1, rate: +rec.taxable_amount || 0,
    discount_percentage: 0, gst_percentage: +rec.gst_percentage || 0,
    taxable_value: +rec.taxable_amount || 0, gst_amount: +rec.gst_amount || 0,
    igst: +rec.igst || 0, cgst: +rec.cgst || 0, sgst: +rec.sgst || 0,
    total_amount: +rec.total_amount || 0, locked: false
  }];
  renderItemsTable();
  computeInvoiceRollups();
}

// ── Render ────────────────────────────────────────
function renderItemsTable() {
  const tbody = document.getElementById('itemsTableBody');
  if (!tbody) return;
  tbody.innerHTML = currentItems.map(row => `
    <tr data-row="${row.rowId}">
      <td>
        <input type="text" class="form-control item-product-input" autocomplete="off"
          title="${escItemHtml(row.product_name)}"
          value="${escItemHtml(row.product_name)}"
          oninput="if (!onItemProductInput('${row.rowId}', this.value)) showProductDropdown('${row.rowId}', this, this.value)"
          onfocus="showProductDropdown('${row.rowId}', this, this.value)"
          onblur="onItemProductBlur('${row.rowId}', this.value)"
          onkeydown="onItemProductKeydown(event, '${row.rowId}')">
      </td>
      <td>
        <div data-field-wrap="hsn">
          <input type="text" class="form-control${hsnCodeError(row.hsn_code) ? ' error' : ''}" inputmode="numeric" maxlength="8"
            value="${escItemHtml(row.hsn_code)}"
            title="Auto-filled from Product Master — editable for this invoice line only. Digits only, 4/6/8 digits."
            oninput="onItemHsnInput('${row.rowId}', this)">
          <div class="item-field-error">${hsnCodeError(row.hsn_code)}</div>
        </div>
      </td>
      <td>
        <div data-field-wrap="unit">
          <select class="form-control${unitError(row) ? ' error' : ''}"
            onchange="onItemFieldChange('${row.rowId}','unit',this.value)">${unitSelectOptions(row.unit)}</select>
          <div class="item-field-error">${unitError(row)}</div>
        </div>
      </td>
      <td><select class="form-control" title="Nil-rated, exempt and non-GST supplies are reported in GSTR-1 table 8, not as taxable supplies"
            onchange="onItemTreatmentChange('${row.rowId}', this.value)">${treatmentSelectOptions(row.gst_treatment)}</select></td>
      <td>
        <div data-field-wrap="qty">
          <input type="number" class="form-control text-center" min="0.001" step="0.001" value="${row.quantity}"
            oninput="onItemQtyInput('${row.rowId}', this)">
          <div class="item-field-error">${qtyError(row)}</div>
        </div>
      </td>
      <td><input type="number" class="form-control text-right" min="0" step="0.01" value="${row.rate}"
          oninput="onItemFieldChange('${row.rowId}','rate',this.value)"
          onblur="onItemRateBlur('${row.rowId}', this)"></td>
      <td><input type="number" class="form-control text-center" min="0" max="100" step="0.01" value="${row.discount_percentage}"
          oninput="onItemFieldChange('${row.rowId}','discount_percentage',this.value)"></td>
      <td><select class="form-control" onchange="onItemFieldChange('${row.rowId}','gst_percentage',this.value)"
          title="Auto-filled from Product Master — editable for this invoice line only">${gstRateSelectOptions(row.gst_percentage)}</select></td>
      <td><input type="number" class="form-control text-center" min="0" max="500" step="0.001" value="${row.cess_rate || 0}"
          title="Compensation cess — auto-filled from Product Master. Charged on the taxable value, not on the GST."
          oninput="onItemFieldChange('${row.rowId}','cess_rate',this.value)"></td>
      <td class="text-right fw-600 item-taxable-cell">${invoiceCurrencySymbol()}${formatNum(row.taxable_value)}</td>
      ${itemsWarrantyEnabled() ? `<td><select class="form-control text-center item-warranty-cell" onchange="onItemFieldChange('${row.rowId}','warranty_period_months',this.value)">${warrantyOptionsHtml(row.warranty_period_months)}</select></td>` : ''}
      <td class="text-right fw-700 item-total-cell">${invoiceCurrencySymbol()}${formatNum(row.total_amount)}</td>
      <td><button type="button" class="btn btn-danger btn-sm btn-icon" onclick="removeItemRow('${row.rowId}')" title="Remove row"><i class="fas fa-trash"></i></button></td>
    </tr>`).join('');
}

// ── Field-level validation helpers (pure functions — used both to
// render the initial error state and to re-check live on every
// keystroke via updateItemFieldValidationUI()) ──
function hsnCodeError(hsn) {
  const trimmed = (hsn || '').trim();
  if (!trimmed) return ''; // blank is allowed — not every line item tracks HSN
  return isValidHsnFormat(trimmed) ? '' : 'HSN must be 4, 6, or 8 digits.';
}
function qtyError(row) {
  if (!row.product_name) return ''; // an unused blank row has nothing to complain about yet
  const q = +row.quantity;
  return (isNaN(q) || q <= 0) ? 'Quantity must be greater than zero.' : '';
}

// GST_UQC_MASTER/GST_RATE_SLABS live in js/utils.js (shared source of
// truth — also usable by any future line-item table in the app). Both
// select-builders below preserve an existing row's non-standard value
// (e.g. a legacy free-typed unit, or a pre-GST-slab-dropdown invoice's
// odd rate) as one extra, clearly-flagged option instead of silently
// discarding it — so opening an old invoice never shows something
// different from what's actually stored. validateInvoiceItems() still
// requires a real value before Save; this is display-only.
function unitSelectOptions(currentUnit) {
  const norm = (currentUnit || '').trim().toUpperCase();
  const known = GST_UQC_MASTER.some(u => u.code === norm);
  let html = `<option value="">Select Unit</option>` +
    GST_UQC_MASTER.map(u => `<option value="${u.code}"${u.code === norm ? ' selected' : ''}>${u.code} - ${u.label}</option>`).join('');
  if (norm && !known) html += `<option value="${escItemHtml(norm)}" selected>${escItemHtml(norm)} (not a standard GST unit)</option>`;
  return html;
}
function gstRateSelectOptions(currentRate) {
  const rate = +currentRate || 0;
  const known = GST_RATE_SLABS.includes(rate);
  let html = GST_RATE_SLABS.map(r => `<option value="${r}"${r === rate ? ' selected' : ''}>${r}%</option>`).join('');
  if (!known) html += `<option value="${rate}" selected>${rate}% (non-standard)</option>`;
  return html;
}

// Patches just one field's validity styling/message in place — never
// calls renderItemsTable() (same reason recalcItemRowLive() doesn't:
// that would replace every <input> in the row and drop focus/cursor
// mid-keystroke).
function updateItemFieldValidationUI(rowId, field, errorMsg) {
  const tr = document.querySelector(`#itemsTableBody tr[data-row="${rowId}"]`);
  const wrap = tr?.querySelector(`[data-field-wrap="${field}"]`);
  if (!wrap) return;
  // input, select or textarea - whatever control this field is. Unit is a
  // <select>, so an 'input'-only lookup found nothing and left its red
  // border to whatever the last full re-render had decided: the message
  // under the box updated on the keystroke while the box itself stayed
  // one state behind, marked when it was now fine and unmarked when it
  // was not. hsn and qty are inputs and are unaffected.
  wrap.querySelector('input, select, textarea')?.classList.toggle('error', !!errorMsg);
  const errEl = wrap.querySelector('.item-field-error');
  if (errEl) errEl.textContent = errorMsg || '';
}

// HSN: digits only, capped at 8 — sanitized on every keystroke (an
// invalid character can never even stay typed, not just get flagged
// after the fact), with the cursor position preserved across the strip
// so typing mid-string doesn't jump to the end (same technique already
// used by the Vehicle Number uppercase-on-type field).
function onItemHsnInput(rowId, el) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  const cursorPos = el.selectionStart;
  const before = el.value;
  const digitsOnly = before.replace(/\D/g, '').slice(0, 8);
  if (before !== digitsOnly) {
    const keptBeforeCursor = before.slice(0, cursorPos).replace(/\D/g, '').length;
    el.value = digitsOnly;
    el.setSelectionRange(keptBeforeCursor, keptBeforeCursor);
  }
  row.hsn_code = digitsOnly;
  updateItemFieldValidationUI(rowId, 'hsn', hsnCodeError(digitsOnly));
  persistItemsDraft();
}

// Quantity: stores exactly what's typed (even 0/negative/blank) rather
// than silently clamping it, so the inline error always matches what's
// actually in the field — Save is what actually blocks on it
// (validateInvoiceItems()), this is just live feedback.
function onItemQtyInput(rowId, el) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  const parsed = parseFloat(el.value);
  row.quantity = isNaN(parsed) ? 0 : parsed;
  updateItemFieldValidationUI(rowId, 'qty', qtyError(row));
  recalcItemRowLive(rowId);
}

// Rate: snapped to 2 decimals on blur only — never while typing, so a
// user mid-keystroke on "10.5" typing toward "10.55" never has the
// field rewritten out from under their cursor (same reasoning as
// onItemGstBlur used to apply to the old free-typed GST % field).
function onItemRateBlur(rowId, el) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  row.rate = round2(Math.max(0, parseFloat(el.value) || 0));
  el.value = row.rate;
  recalcItemRowLive(rowId);
}

// ── Product autocomplete / autofill / lock ─────────
// Set briefly by selectProductFromDropdown() so the blur event that
// inevitably follows a dropdown click (fired on the now-replaced OLD
// input, carrying its stale in-progress search text like "Vegetable"
// rather than the just-selected full product name) doesn't misfire the
// "product not found" flow right after a valid selection was made.
let justSelectedFromDropdown = null;

// Returns true when an exact match was applied — applyProductToRow()
// calls renderItemsTable(), which replaces every row's <input> with a
// fresh DOM node, so the caller (the inline oninput handler, which also
// wants to open the search dropdown using the SAME "this" it already
// has a reference to) must not go on to use that same "this" afterward:
// it's now a detached node. getBoundingClientRect() on a detached
// element returns an all-zero rect, which showProductDropdown() was
// still happily positioning the dropdown against — a ~0×0 box pinned to
// the page's top-left corner. Chromium's click-retry logic occasionally
// muddled through it; Firefox correctly refused to click something that
// wasn't really there, which is how this was actually caught.
function onItemProductInput(rowId, name) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return false;
  row.product_name = name;
  const match = findProductByName(itemsProductsList, name);
  // An exact-name match while typing is still "a product was selected" —
  // same as a dropdown click or blur match, it must refresh every
  // auto-filled field (Rate included) and recalculate immediately.
  if (match) { applyProductToRow(row, match); recalcItemRow(rowId); hideProductDropdown(); return true; }
  return false;
}

// ── Product search dropdown (name + SKU + HSN) ─────
// A native <datalist> can only match against its <option value>, which
// only ever holds the product name — there's no way for it to match on
// SKU or HSN. This is a small custom dropdown searching all three, and
// is rendered on document.body (position:fixed) rather than nested
// inside the <td> so it's never clipped/misplaced by the item table's
// own horizontal-scroll wrapper.
let activeDropdownRowId = null;
let activeDropdownIndex = -1; // which option Arrow keys have highlighted; Enter selects this one
let activeDropdownInputEl = null;

function ensureProductDropdownElement() {
  if (document.getElementById('itemProductDropdown')) return;
  const dd = document.createElement('div');
  dd.id = 'itemProductDropdown';
  dd.className = 'item-product-dropdown';
  document.body.appendChild(dd);
  // Reposition — not close — on scroll, so the dropdown keeps tracking
  // its input's on-screen position instead of going stale. This used to
  // close on any scroll, but that included the browser's OWN
  // scroll-into-view firing right as the input gains focus, which raced
  // with opening the dropdown and could close it an instant after it
  // opened. Capture-phase so ancestor scroll containers are heard too;
  // scroll events on the dropdown's own list (wheel/scrollbar) are
  // excluded so scrolling the results doesn't fight itself.
  window.addEventListener('scroll', (e) => {
    if (e.target === dd) return;
    if (dd.classList.contains('open') && activeDropdownInputEl) positionProductDropdown(activeDropdownInputEl);
  }, true);
  window.addEventListener('resize', () => {
    if (dd.classList.contains('open') && activeDropdownInputEl) positionProductDropdown(activeDropdownInputEl);
  });
}

// Flip above the input when there isn't room below (the Products section
// can sit well down the page, especially on shorter screens) — otherwise
// the dropdown renders past the viewport and becomes unreachable.
function positionProductDropdown(inputEl) {
  const dd = document.getElementById('itemProductDropdown');
  if (!dd) return;
  const rect = inputEl.getBoundingClientRect();
  const maxDropdownHeight = 280; // keep in sync with .item-product-dropdown max-height
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  const openBelow = spaceBelow >= 150 || spaceBelow >= spaceAbove;
  const height = Math.max(80, Math.min(maxDropdownHeight, (openBelow ? spaceBelow : spaceAbove) - 10));

  dd.style.left = rect.left + 'px';
  dd.style.width = rect.width + 'px';
  dd.style.maxHeight = height + 'px';
  dd.style.top = openBelow ? (rect.bottom + 2) + 'px' : (rect.top - height - 2) + 'px';
}

function showProductDropdown(rowId, inputEl, query) {
  ensureProductDropdownElement();
  activeDropdownRowId = rowId;
  activeDropdownInputEl = inputEl;
  const dd = document.getElementById('itemProductDropdown');
  const q = (query || '').trim().toLowerCase();
  const matches = (q
    ? itemsProductsList.filter(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q) ||
        (p.hsn_code || '').toLowerCase().includes(q))
    : itemsProductsList
  ).slice(0, 30);

  if (!matches.length) { dd.classList.remove('open'); activeDropdownIndex = -1; return; }

  activeDropdownIndex = 0; // highlight the top match by default — Enter with no arrow-key use still picks it
  dd.innerHTML = matches.map((p, i) => `
    <div class="item-product-option${i === 0 ? ' highlighted' : ''}" onmousedown="selectProductFromDropdown('${rowId}', '${escItemHtml(String(p.id))}')" onmouseenter="setProductDropdownHighlight(${i})">
      <div class="fw-600 fs-13">${escItemHtml(p.name)}</div>
      <div class="fs-11 text-muted-sm">${[p.sku ? 'SKU: ' + escItemHtml(p.sku) : '', p.hsn_code ? 'HSN: ' + escItemHtml(p.hsn_code) : ''].filter(Boolean).join(' &middot; ') || '&mdash;'}</div>
    </div>`).join('');

  positionProductDropdown(inputEl);
  dd.classList.add('open');
}

function hideProductDropdown() {
  const dd = document.getElementById('itemProductDropdown');
  if (dd) dd.classList.remove('open');
  activeDropdownRowId = null;
  activeDropdownIndex = -1;
  activeDropdownInputEl = null;
}

// Arrow-key navigation, and hover keeping the keyboard highlight in
// sync with the mouse so the two never disagree about which option
// Enter/click would pick.
function setProductDropdownHighlight(index) {
  const dd = document.getElementById('itemProductDropdown');
  if (!dd) return;
  const options = dd.querySelectorAll('.item-product-option');
  if (!options.length) return;
  if (index < 0) index = 0;
  if (index >= options.length) index = options.length - 1;
  activeDropdownIndex = index;
  options.forEach((opt, i) => opt.classList.toggle('highlighted', i === index));
  options[index].scrollIntoView({ block: 'nearest' });
}

function moveProductDropdownHighlight(delta) {
  const dd = document.getElementById('itemProductDropdown');
  if (!dd || !dd.classList.contains('open')) return;
  setProductDropdownHighlight((activeDropdownIndex < 0 ? 0 : activeDropdownIndex) + delta);
}

// Invoked by Enter (see js/invoice-entry.js's document keydown handler)
// — picks whichever option Arrow keys (or mouse hover) last highlighted,
// defaulting to the top match if the user never touched Arrow/hover.
function selectHighlightedProductOption(rowId) {
  const dd = document.getElementById('itemProductDropdown');
  if (!dd || !dd.classList.contains('open')) return false;
  const options = dd.querySelectorAll('.item-product-option');
  if (!options.length) return false;
  const idx = activeDropdownIndex >= 0 && activeDropdownIndex < options.length ? activeDropdownIndex : 0;
  options[idx].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  return true;
}

function onItemProductKeydown(event, rowId) {
  if (event.key === 'Escape') { hideProductDropdown(); return; }
  if (event.key === 'ArrowDown') { event.preventDefault(); moveProductDropdownHighlight(1); return; }
  if (event.key === 'ArrowUp') { event.preventDefault(); moveProductDropdownHighlight(-1); return; }
  // Enter is handled by the document-level keydown listener in
  // js/invoice-entry.js, which calls selectHighlightedProductOption().
}

function selectProductFromDropdown(rowId, productId) {
  const row = currentItems.find(r => r.rowId === rowId);
  const product = itemsProductsList.find(p => String(p.id) === String(productId));
  if (!row || !product) return;
  justSelectedFromDropdown = rowId;
  applyProductToRow(row, product);
  recalcItemRow(rowId);
  hideProductDropdown();
  // Both calls above re-render the row (fresh DOM nodes), so the
  // Quantity input has to be looked up fresh rather than reused from
  // before selection — keyboard-friendly entry: product chosen -> focus
  // jumps straight to Qty without touching the mouse.
  // .select() so the default "1" is fully selected, not just focused —
  // otherwise the next digit typed inserts at whatever cursor position
  // the browser happens to place it (often position 0), silently
  // corrupting the quantity (e.g. typing "3" over "1" becoming "31").
  document.querySelector(`#itemsTableBody tr[data-row="${rowId}"] [data-field-wrap="qty"] input`)?.select();
}

async function onItemProductBlur(rowId, name) {
  hideProductDropdown();
  if (justSelectedFromDropdown === rowId) { justSelectedFromDropdown = null; return; }
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  const trimmed = (name || '').trim();
  row.product_name = trimmed;

  if (!trimmed) {
    // The unit is deliberately left alone. Clearing the product name says
    // nothing about how the goods are counted, and emptying the box here
    // was half of the reported bug - the person would retype the name and
    // find the unit gone.
    row.product_id = null; row.hsn_code = ''; row.gst_percentage = 0; row.locked = false;
    recalcItemRow(rowId);
    return;
  }

  const match = findProductByName(itemsProductsList, trimmed);
  if (match) {
    applyProductToRow(row, match);
    recalcItemRow(rowId);
    return;
  }

  // No match — never silently accept a hand-typed HSN for an unknown name.
  row.product_id = null; row.locked = false;
  renderItemsTable();

  const ok = await showYesNo(`"${trimmed}" does not exist in Product Master. Would you like to add it?`, 'Product Not Found');
  const stillThere = currentItems.find(r => r.rowId === rowId);
  if (!stillThere) return; // row was removed while the popup was open

  if (ok) {
    openQuickAddProductModal(rowId, trimmed);
  } else {
    stillThere.product_name = '';
    // Same as above: declining to add an unknown product empties the name,
    // not the unit.
    stillThere.hsn_code = ''; stillThere.gst_percentage = 0; stillThere.locked = false;
    renderItemsTable();
    recalcItemRow(rowId);
  }
}

// Every field here must fully replace whatever the row previously held —
// including Rate, which used to only fill in if the row's rate was still
// 0 (`if (!row.rate) row.rate = ...`). That left a manually-edited or
// previously-selected-product's Rate stuck in place when switching to a
// different product on the same row, since the row's rate was already
// non-zero by then. Rate must always come from the newly selected
// product's own Product Master value, same as HSN/Unit/GST % already do.
function applyProductToRow(row, product) {
  // Read through the effective view: a unit or HSN corrected in the
  // Product Master lives in gst_overrides, which sync cannot overwrite,
  // and must be what lands on the invoice line. Reading the raw row here
  // would put the stale synced value on the invoice and the correction
  // would never reach a return.
  const p = productEffective(product);
  row.product_id = p.id;
  row.product_name = p.name;
  row.hsn_code = p.hsn_code || '';
  // The Product Master stays authoritative wherever it actually says
  // something (item-unit-default.test.js U7) - but only until the person
  // has picked a unit themselves. A hand-chosen unit is the most specific
  // statement anyone has made about this line, so switching the product
  // underneath it must not overwrite it.
  //
  // Where the master is silent the row keeps the default rather than going
  // blank. That blanking was the reported bug: a row opened on PCS, the
  // product was picked, and the unit emptied itself.
  if (!row.unit_touched) {
    row.unit = p.unit || (itemsUnitFallsBackToDefault() ? DEFAULT_ITEM_UNIT : '');
  }
  row.gst_percentage = +p.gst_percentage || 0;
  row.cess_rate = +p.cess_rate || 0;
  row.rate = +p.default_rate || 0;
  // The line inherits the product's GST classification, and keeps its
  // own copy from then on.
  row.gst_treatment = gstTreatmentOf(p);
  if (!gstIsTaxableTreatment(row.gst_treatment)) row.gst_percentage = 0;
  row.locked = true;
  renderItemsTable();
}

function onItemFieldChange(rowId, field, value) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  if (field === 'unit') {
    row[field] = value;
    // Chosen by hand from now on. Nothing else writes row.unit after this -
    // see applyProductToRow().
    row.unit_touched = true;
    // The message under the box is repainted on every change, so a unit
    // that has just been picked clears the error there and then, and
    // picking the blank placeholder back brings it straight back.
    updateItemFieldValidationUI(rowId, 'unit', unitError(row));
  } else if (field === 'warranty_period_months') {
    // Chosen by hand from now on: a later header change must not undo it.
    row.warranty_overridden = true;
    // A month count, and blank means no warranty. The numeric branch
    // below would turn "" into 0 and store a warranty of zero months.
    const n = parseInt(value, 10);
    row[field] = n > 0 ? n : null;
  } else if (field === 'discount_percentage' || field === 'gst_percentage') {
    // Same 0-100 clamp as Discount — a manually overridden GST % never
    // breaks the math, it just can't go negative or above 100. This is
    // an in-memory edit on this one row only: it never touches
    // itemsProductsList or the products table, so Product Master (and
    // every other row/invoice) is untouched, per requirement.
    row[field] = Math.min(100, Math.max(0, parseFloat(value) || 0));
  } else {
    row[field] = Math.max(0, parseFloat(value) || 0);
  }
  // Field edits fire on every keystroke (oninput) — recalculate and patch
  // only the read-only computed cells in place. Never call renderItemsTable()
  // here: that replaces every <input> in the row with a fresh DOM node,
  // which drops focus and cursor position mid-keystroke (the input being
  // typed into isn't even the one losing value — it's destroyed outright).
  recalcItemRowLive(rowId);
}


// ── Quick Add Product modal ─────────────────────────
function ensureQuickAddProductModal() {
  if (document.getElementById('quickAddProductModal')) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'quickAddProductModal';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <span class="modal-title"><i class="fas fa-box"></i> Quick Add Product</span>
        <button type="button" class="modal-close" onclick="closeQuickAddProductModal()" aria-label="Close"><i class="fas fa-times"></i></button>
      </div>
      <div class="modal-body">
        <p class="text-muted-sm mb-16">This is added to your Product Master and selected on this invoice automatically — your other entries here are kept exactly as they are.</p>
        <div class="form-grid cols-2 mb-16">
          <div class="form-group">
            <label for="qapName">Product Name <span class="text-required">*</span></label>
            <input type="text" id="qapName" class="form-control">
          </div>
          <div class="form-group">
            <label for="qapHSN">HSN Code <span class="text-required">*</span></label>
            <input type="text" id="qapHSN" class="form-control" inputmode="numeric" maxlength="8"
                   oninput="clearQuickAddHsnError()" aria-describedby="qapHSNError">
            <div class="item-field-error" id="qapHSNError"></div>
          </div>
        </div>
        <div class="form-grid cols-3 mb-16">
          <div class="form-group">
            <label for="qapGstPct">GST Percentage</label>
            <select id="qapGstPct" class="form-control">
              <option value="0">0%</option>
              <option value="5">5%</option>
              <option value="12">12%</option>
              <option value="18" selected>18%</option>
              <option value="28">28%</option>
            </select>
          </div>
          <div class="form-group">
            <label for="qapUnit">Unit</label>
            <input type="text" id="qapUnit" class="form-control" list="qapUnitDatalist">
            <datalist id="qapUnitDatalist">${COMMON_UNITS.map(u => `<option value="${u}">`).join('')}</datalist>
          </div>
          <div class="form-group">
            <label for="qapRate">Selling Price (&#8377;)</label>
            <input type="number" id="qapRate" class="form-control" min="0" step="0.01">
          </div>
        </div>
        <div class="form-group">
          <label for="qapDescription">Description <span class="text-muted-sm">(optional)</span></label>
          <input type="text" id="qapDescription" class="form-control">
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-secondary" onclick="closeQuickAddProductModal()">Cancel</button>
        <button type="button" class="btn btn-primary" onclick="saveQuickAddProduct()"><i class="fas fa-save"></i> Save &amp; Use</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
}

function openQuickAddProductModal(rowId, prefillName) {
  ensureQuickAddProductModal();
  quickAddTargetRowId = rowId;
  document.getElementById('qapName').value = prefillName || '';
  document.getElementById('qapHSN').value = '';
  clearQuickAddHsnError();   // fresh dialog starts without a stale warning
  document.getElementById('qapGstPct').value = '18';
  document.getElementById('qapUnit').value = '';
  document.getElementById('qapRate').value = '';
  document.getElementById('qapDescription').value = '';
  document.getElementById('quickAddProductModal')?.classList.add('open');
}

function closeQuickAddProductModal() {
  document.getElementById('quickAddProductModal')?.classList.remove('open');
  // The row itself (product name cleared) is left as-is — user can retry or type a different name.
  quickAddTargetRowId = null;
}

// Marks the HSN field and shows the reason inline, then focuses it so the
// user can correct it without hunting. Every other field keeps its value.
function showQuickAddHsnError(message) {
  const input = document.getElementById('qapHSN');
  const slot = document.getElementById('qapHSNError');
  if (slot) slot.textContent = message;
  if (input) { input.classList.add('error'); input.focus(); input.select(); }
}

function clearQuickAddHsnError() {
  document.getElementById('qapHSN')?.classList.remove('error');
  const slot = document.getElementById('qapHSNError');
  if (slot) slot.textContent = '';
}

async function saveQuickAddProduct() {
  const name = document.getElementById('qapName')?.value?.trim();
  if (!name) { showToast('Product name is required.', 'error'); return; }
  const dup = itemsProductsList.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (dup) { showToast('Product already exists — select it from the list instead.', 'warning'); return; }

  const hsn = document.getElementById('qapHSN')?.value?.trim();
  // HSN is mandatory for hand-created products. Checked before the request
  // so nothing is sent and nothing already typed is cleared — the dialog
  // stays exactly as the user left it, with the offending field marked
  // and focused. The backend enforces the same rule for source 'local'.
  const hsnError = hsnMandatoryError(hsn);
  if (hsnError) { showQuickAddHsnError(hsnError); return; }
  const gstPct = parseFloat(document.getElementById('qapGstPct')?.value) || 0;
  const unit = document.getElementById('qapUnit')?.value?.trim() || '';
  const rate = parseFloat(document.getElementById('qapRate')?.value) || 0;
  const description = document.getElementById('qapDescription')?.value?.trim() || '';

  const { error } = await _supabase.from('products').insert({
    user_id: itemsUserId, name, hsn_code: hsn, type: 'goods',
    gst_percentage: gstPct, default_rate: rate, unit, description,
    source: 'local'
  });
  if (error) { handleApiError(error, 'Could not add the product'); return; }

  itemsProductsList = (await loadProductsList(itemsUserId)) || itemsProductsList;
  populateItemsProductDatalist();
  if (typeof loadProducts === 'function' && document.getElementById('prodTableBody')) {
    // Product Master page itself is open in this tab — keep its own list in sync too.
    loadProducts(itemsUserId);
  }
  showToast('Product added to Product Master!', 'success');

  const rowId = quickAddTargetRowId;
  closeQuickAddProductModal();
  if (rowId) {
    const row = currentItems.find(r => r.rowId === rowId);
    if (row) {
      const newProd = findProductByName(itemsProductsList, name);
      if (newProd) applyProductToRow(row, newProd);
      recalcItemRow(rowId);
    }
  }
}

// ── Recalc / rollups ────────────────────────────────
// A line's tax, in one place. This was the same four lines written three
// times; cess would have made it the same five lines written three times,
// and the third copy is always the one that gets missed.
function applyLineTax(row) {
  const calc = calcGST(row.taxable_value, row.gst_percentage || 0, getInvoiceSupplyType());
  row.gst_amount = calc.gstAmount;
  row.igst = calc.igst; row.cgst = calc.cgst; row.sgst = calc.sgst;
  // Cess is charged on the taxable value, not on the GST.
  row.cess_amount = round2(row.taxable_value * (+row.cess_rate || 0) / 100);
  row.total_amount = round2(row.taxable_value + calc.gstAmount + row.cess_amount);
}

function recalcItemRow(rowId) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  row.taxable_value = lineTaxableValue(row.quantity, row.rate, row.discount_percentage);
  applyLineTax(row);
  renderItemsTable();
  computeInvoiceRollups();
  persistItemsDraft();
}

// Same math as recalcItemRow(), but patches only the two computed cells
// (Taxable Value / Total) via textContent instead of calling
// renderItemsTable() — keeps every <input> element (and the user's focus,
// cursor position, and in-progress keystroke) untouched.
function recalcItemRowLive(rowId) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  // An exchange credit is capped at the line it is offset against, so
  // editing ANY line can change what another line may absorb. When one is
  // in play every row is recomputed and every computed cell repainted -
  // still without re-rendering the table, so focus and the in-progress
  // keystroke survive exactly as before.
  const alloc = returnAdjustmentAllocation();
  if (Object.keys(alloc).length) {
    currentItems.forEach((r, i) => { applyLineTaxWithAdjustment(r, i, alloc); updateRowComputedCells(r); });
  } else {
    applyLineTaxWithAdjustment(row, currentItems.indexOf(row), alloc);
    updateRowComputedCells(row);
  }
  computeInvoiceRollups();
  persistItemsDraft();
}

function updateRowComputedCells(row) {
  const tr = document.querySelector(`#itemsTableBody tr[data-row="${row.rowId}"]`);
  if (!tr) return;
  const taxableCell = tr.querySelector('.item-taxable-cell');
  const totalCell = tr.querySelector('.item-total-cell');
  if (taxableCell) taxableCell.textContent = invoiceCurrencySymbol() + formatNum(row.taxable_value);
  if (totalCell) totalCell.textContent = invoiceCurrencySymbol() + formatNum(row.total_amount);
}

// ── Machine taken in part exchange: how much comes off each line ──────
//
// Returns a map of row index -> amount subtracted from that line's
// taxable value, and {} whenever nothing is deducted - which is every
// invoice under the production default.
//
// THE TREATMENT IS THE SERVER'S, NOT THIS PAGE'S. It arrives on
// /api/auth/me and is cached by apiClient.js; the browser can only read
// it. The server re-derives it on every save and refuses a header that
// does not follow from the lines it stored, so painting the wrong figure
// here produces a rejected save, never a wrong invoice.
function returnAdjustmentAllocation() {
  if (typeof allocateAdjustments !== 'function') return {};
  if (typeof collectReturnAdjustments !== 'function') return {};
  const treatment = globalThis.GST_RETURN_ADJUSTMENT_TREATMENT === 'net_of_exchange'
    ? 'net_of_exchange' : 'record_only';
  if (treatment !== 'net_of_exchange') return {};
  let adj = [];
  try { adj = collectReturnAdjustments() || []; } catch { return {}; }
  if (!adj.length) return {};
  const lines = currentItems.map((r, i) => ({
    key: String(i),
    taxableAmount: lineTaxableValue(r.quantity, r.rate, r.discount_percentage)
  }));
  const alloc = allocateAdjustments(
    lines,
    adj.map(a => ({ offsetKey: String(a.line_index), return_value: a.return_value })),
    treatment
  );
  return alloc.byKey || {};
}

// One line's taxable value after any exchange credit offset against it.
// The deduction lands HERE, on the line, because the GSTR-1 export
// re-derives this column and the HSN summary aggregates it - a header-only
// deduction would be discarded by the first and invisible to the second.
function applyLineTaxWithAdjustment(row, index, alloc) {
  row.taxable_value = lineTaxableValue(row.quantity, row.rate, row.discount_percentage);
  const credit = round2((alloc && alloc[String(index)]) || 0);
  row.return_adjustment_applied = credit;
  if (credit > 0) row.taxable_value = round2(Math.max(0, row.taxable_value - credit));
  applyLineTax(row);
}

function recalcAllRows() {
  const alloc = returnAdjustmentAllocation();
  currentItems.forEach((row, i) => applyLineTaxWithAdjustment(row, i, alloc));
  renderItemsTable();
  computeInvoiceRollups();
  persistItemsDraft();
}

// The invoice's arithmetic, over whatever lines and delivery charge it is
// handed. Pulled out of computeInvoiceRollups() so the rupee equivalent of
// an export can be totalled by the SAME code rather than by a second copy
// of it that could drift - see invoiceHeaderInInr(). Pure: it reads no
// field and paints nothing.
function rollupFigures(rows, transportCharge) {
  const productTaxable = round2(rows.reduce((s, r) => s + r.taxable_value, 0));
  const productIgst    = round2(rows.reduce((s, r) => s + r.igst, 0));
  const productCgst    = round2(rows.reduce((s, r) => s + r.cgst, 0));
  const productSgst    = round2(rows.reduce((s, r) => s + r.sgst, 0));
  const cess           = round2(rows.reduce((s, r) => s + (+r.cess_amount || 0), 0));

  // Transport joins the invoice ONCE, here: its charge is added to the
  // taxable base and its 18% to the tax, and neither is added anywhere
  // else. The product figures above are computed before this and are not
  // touched by it - no line's Qty, Rate, Discount, GST%, Cess, Taxable
  // Value or Line Total changes because a delivery charge was billed.
  const transportTax = invoiceTransportTax(transportCharge);
  const transportGst = transportTax.gstAmount;

  const taxable = round2(productTaxable + (transportCharge || 0));
  const igst    = round2(productIgst + transportTax.igst);
  const cgst    = round2(productCgst + transportTax.cgst);
  const sgst    = round2(productSgst + transportTax.sgst);
  const gstAmt  = round2(igst + cgst + sgst);

  // Unchanged: the same three lines, over a base that now includes
  // transport. With no transport charged, every figure below is bit for
  // bit the one this function has always produced.
  const rawTotal = taxable + gstAmt + cess;
  const grandTotal = Math.round(rawTotal);
  const roundOff = round2(grandTotal - rawTotal);
  const gstPercentage = taxable > 0 ? round2(gstAmt / taxable * 100) : 0;
  return { productTaxable, taxable, igst, cgst, sgst, gstAmt, cess, rawTotal, grandTotal,
    roundOff, gstPercentage, transportCharge, transportGst, transportRate: transportTax.rate };
}

// Every line as rupees, on an invoice billed in a foreign currency. Each
// line's rupee total is rebuilt from its own rupee parts, so the line adds
// up in both currencies instead of being two roundings of one number.
function invoiceLinesInInr() {
  return currentItems
    .filter(r => r.product_name && r.taxable_value >= 0)
    .map(r => {
      const taxable_value = toInvoiceInr(r.taxable_value);
      const igst = toInvoiceInr(r.igst);
      const cgst = toInvoiceInr(r.cgst);
      const sgst = toInvoiceInr(r.sgst);
      const cess_amount = toInvoiceInr(r.cess_amount || 0);
      const gst_amount = round2(igst + cgst + sgst);
      return { ...r,
        rate: toInvoiceInr(r.rate),
        taxable_value, igst, cgst, sgst, gst_amount, cess_amount,
        total_amount: round2(taxable_value + gst_amount + cess_amount),
        // What the buyer was billed, carried alongside rather than instead:
        // the rupee figures above are derived from these, never the reverse.
        fx_rate: round2(r.rate),
        fx_taxable_value: round2(r.taxable_value),
        fx_total_amount: round2(r.total_amount) };
    });
}

// What the return reports: the same invoice in rupees, totalled from the
// converted lines so the header equals the sum of the lines it stores.
function invoiceHeaderInInr() {
  const charge = invoiceTransportCharge();
  const f = rollupFigures(invoiceLinesInInr().filter(r => r.taxable_value > 0),
    charge === null ? null : toInvoiceInr(charge));
  return { taxable_amount: f.taxable, gst_percentage: f.gstPercentage, gst_amount: f.gstAmt,
    igst: f.igst, cgst: f.cgst, sgst: f.sgst, cess_amount: f.cess,
    total_amount: f.grandTotal, round_off: f.roundOff,
    transport_charge: f.transportCharge,
    transport_gst_amount: f.transportCharge === null ? null : round2(f.transportGst) };
}

function computeInvoiceRollups() {
  const rows = currentItems.filter(r => r.product_name && r.taxable_value > 0);
  const figures = rollupFigures(rows, invoiceTransportCharge());
  const { taxable, igst, cgst, sgst, gstAmt, cess, grandTotal, roundOff, gstPercentage,
    transportCharge, transportGst, productTaxable } = figures;
  const transportTax = { rate: figures.transportRate };

  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  // What the lines actually had deducted. Summed from the rows rather
  // than from the entered return values, so the figure shown is the one
  // that reached the tax base - they differ whenever a credit was capped
  // at the machine it was offset against.
  const exchangeCredit = round2(currentItems.reduce((s, r) => s + (+r.return_adjustment_applied || 0), 0));
  const exchangeRow = document.getElementById('itemsExchangeRow');
  // `.style` is guarded because this function is also run headless by the
  // export-currency tests against a stubbed document, where an element
  // may have no style object. The totals must compute there regardless.
  if (exchangeRow && exchangeRow.style) {
    exchangeRow.style.display = exchangeCredit > 0 ? '' : 'none';
  }
  set('itemsExchangeCredit', '-' + formatNum(exchangeCredit));

  // ── The old machine as PART PAYMENT ──
  //
  // Nothing above this line moved. Under record_only the Grand Total is the
  // full value of the supply and the GST is charged on it, because part
  // exchange is consideration not wholly in money (Rule 27). What the
  // customer still has to hand over IS smaller, and these rows are the only
  // place on this screen that says so.
  //
  // Under net_of_exchange the value has already come off the taxable base
  // above, so it must not be subtracted a second time here.
  const txt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const show = (id, on) => {
    const el = document.getElementById(id);
    // Guarded like itemsExchangeRow above: this runs headless in the
    // export-currency tests against a stubbed document.
    if (el && el.style) el.style.display = on ? '' : 'none';
  };
  let partExchange = 0;
  if (globalThis.GST_RETURN_ADJUSTMENT_TREATMENT !== 'net_of_exchange'
      && typeof collectReturnAdjustments === 'function') {
    try {
      partExchange = round2((collectReturnAdjustments() || [])
        .reduce((s, a) => s + (+(a && a.return_value) || 0), 0));
    } catch { partExchange = 0; }
  }
  const hasPartExchange = partExchange > 0;
  show('itemsPartExchangeRow', hasPartExchange);
  show('itemsBalancePayableRow', hasPartExchange);
  show('itemsPartExchangeNoteRow', hasPartExchange);
  if (hasPartExchange) {
    txt('itemsPartExchangeValue', '-' + formatNum(partExchange));
    txt('itemsBalancePayable', formatNum(round2(Math.max(0, grandTotal - partExchange))));
    txt('itemsPartExchangeGross', formatNum(grandTotal));
  }

  set('itemsSubtotal', formatNum(taxable));
  set('itemsGstAmt', formatNum(gstAmt));
  set('itemsRoundOff', (roundOff >= 0 ? '+' : '') + formatNum(roundOff));
  set('itemsGrandTotal', formatNum(grandTotal));
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('itemsIGST', formatNum(igst));
  setTxt('itemsCGST', formatNum(cgst));
  setTxt('itemsSGST', formatNum(sgst));
  setTxt('itemsCess', formatNum(cess));
  // The cess line only appears when there is cess, so an invoice that
  // never charges it looks exactly as it always has.
  const cessRow = document.getElementById('itemsCessRow');
  if (cessRow) cessRow.classList.toggle('d-none', !cess);
  setTxt('itemsTransportGst', formatNum(transportGst));
  // The rate delivery is following, and - when the invoice cannot say what
  // its principal supply is - why no rate is shown. The note only appears
  // when a charge has actually been entered: an invoice with no delivery
  // has nothing to resolve.
  setTxt('itemsTransportRate', transportTax.rate === null ? '–' : transportTax.rate + '%');
  const tNoteRow = document.getElementById('itemsTransportNoteRow');
  const tNote = transportCharge !== null && transportTax.rate === null
    ? (productTaxable > 0
      ? 'This invoice has products at more than one GST rate, so the rate for transport cannot be determined. Charge delivery on a separate invoice, or put the products on separate invoices.'
      : 'Add a taxable product before charging transport — delivery is taxed at the rate of what is being delivered.')
    : '';
  if (tNoteRow) tNoteRow.classList.toggle('d-none', !tNote);
  setTxt('itemsTransportNote', tNote);
  // Rupees, always: numberToWordsINR says "Rupees", so on an export it has
  // to be given the rupee equivalent rather than the dollar total. The
  // foreign total is shown as a figure, beside it.
  const inrHeader = invoiceIsForeignCurrency() ? invoiceHeaderInInr() : null;
  const wordsEl = document.getElementById('itemsAmountWords');
  if (wordsEl) wordsEl.textContent = numberToWordsINR(inrHeader ? inrHeader.total_amount : grandTotal);
  paintInvoiceFxSummary(figures, inrHeader);

  // Keep the Payment section's read-only balance preview in step with the
  // Grand Total — editing any item line changes what's owed, so the
  // remaining balance has to follow. grandTotal is passed in explicitly
  // because that function recomputes from here when called on its own;
  // handing it the value avoids recursing back into this one. Guarded by
  // typeof because this file also loads on pages with no payment section.
  if (typeof renderInvPaymentPreview === 'function') {
    renderInvPaymentPreview(inrHeader ? inrHeader.total_amount : grandTotal);
  }
  // The Proforma page shows an advance and the balance left against this
  // same total, so it has to follow the total the same way. Same guard and
  // same reason: this file also loads on pages that have no such block.
  if (typeof renderProformaAdvanceSummary === 'function') {
    renderProformaAdvanceSummary(inrHeader ? inrHeader.total_amount : grandTotal);
  }

  // transport_gst_amount travels with the charge so the caller has the
  // whole picture, but the SERVER re-derives it from the charge before
  // storing - see routes/invoices.js. Both are null, never 0, when nothing
  // was charged.
  return { taxable_amount: taxable, gst_percentage: gstPercentage, gst_amount: gstAmt, igst, cgst, sgst, cess_amount: cess, total_amount: grandTotal, round_off: roundOff,
    transport_charge: transportCharge,
    transport_gst_amount: transportCharge === null ? null : round2(transportGst) };
}

// Both figures, side by side: what the buyer is billed and what the return
// reports. Hidden entirely on a rupee invoice, so the Amount Summary looks
// exactly as it always has.
// A rate is not an amount: it is shown to the six decimals the column
// holds, with trailing zeros trimmed, so 83.25 stays 83.25 and 90.123456
// does not become 90.12.
function formatExchangeRate(rate) {
  const n = Number(rate) || 0;
  return String(Math.round(n * 1e6) / 1e6);
}

// The Rate column's caption. The cells under it already carry the invoice's
// symbol; the heading is written once when the section is built, so it has to
// be repainted when the currency changes - otherwise an export billed in
// dollars reads "Rate (Rs.)" over a column of dollar figures.
//
// Only this one caption moves. "Selling Price" in Quick Add is the Product
// Master's rupee price whatever the invoice is billed in, and "Amount
// Received" is the rupee ledger, so both stay as they are.
function paintItemsCurrencyLabels() {
  const th = document.getElementById('itemsRateHeader');
  if (th) th.textContent = 'Rate (' + invoiceCurrencySymbol() + ')';
}

function paintInvoiceFxSummary(figures, inrHeader) {
  const box = document.getElementById('invFxSummary');
  if (!box) return;
  box.classList.toggle('d-none', !inrHeader);
  if (!inrHeader) return;
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setTxt('invFxTotalLabel', 'Invoice Total (' + invoiceCurrencyCode() + ')');
  setTxt('invFxTotal', invoiceCurrencySymbol() + formatNum(figures.grandTotal));
  setTxt('invFxRate', '1 ' + invoiceCurrencyCode() + ' = ₹' + formatExchangeRate(invoiceExchangeRate));
  setTxt('invFxInr', '₹' + formatNum(inrHeader.total_amount));
}

// Puts the person in front of the first Unit that still needs choosing.
// Scrolled into view as well as focused: on a long invoice the row that
// blocked the save is usually off-screen, and a focus nobody can see reads
// as the button having done nothing.
function focusFirstMissingUnit() {
  const bad = currentItems.find(r => unitError(r));
  if (!bad) return null;
  const sel = document.querySelector(
    `#itemsTableBody tr[data-row="${bad.rowId}"] [data-field-wrap="unit"] select`);
  if (sel) {
    sel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    sel.focus();
  }
  return bad.rowId;
}

function validateInvoiceItems() {
  const rows = currentItems.filter(r => r.product_name && r.quantity > 0 && r.rate >= 0);
  if (!rows.length) { showToast('Add at least one product with a quantity and rate.', 'error'); return false; }

  // Per-row blocking checks — an empty/unused row (no product entered)
  // is silently ignored, same as it always has been; anything with a
  // product must pass all of these before Save is allowed.
  for (const row of currentItems) {
    if (!row.product_name) continue;
    if (!(+row.quantity > 0)) { showToast(`"${row.product_name}": quantity must be greater than zero.`, 'error'); return false; }
    if (+row.rate < 0) { showToast(`"${row.product_name}": rate cannot be negative.`, 'error'); return false; }
    if (row.hsn_code && !isValidHsnFormat(row.hsn_code)) { showToast(`"${row.product_name}": HSN code must be 4, 6, or 8 digits.`, 'error'); return false; }
    if (row.unit && !itemsUnitIsValidUqc(row.unit)) { showToast(`"${row.product_name}": "${row.unit}" is not a valid GST unit — pick one from the Unit list.`, 'error'); return false; }
    // A billed line must name a unit. Invoice only - see
    // itemsUnitIsRequired(). The row is shown the inline message and the
    // first one is focused, because "pick a unit" is only useful next to
    // the box it means.
    if (unitError(row)) {
      renderItemsTable();
      focusFirstMissingUnit();
      showToast(`"${row.product_name}": please select Unit (UQC).`, 'error');
      return false;
    }
    if (!GST_RATE_SLABS.includes(+row.gst_percentage)) { showToast(`"${row.product_name}": ${row.gst_percentage}% is not a standard GST slab — pick one from the GST % list.`, 'error'); return false; }
  }

  // Transport charge: validateInvoiceTransport(), below - the one rule, which
  // Proforma Entry's save runs as well.
  if (!validateInvoiceTransport()) return false;
  return true;
}

// Transport charge, if the box has anything in it at all. Read from the
// ELEMENT rather than through invoiceTransportCharge(), which reports a
// bad entry as null so the running total stays sane mid-keystroke - that
// is the right answer for the display and the wrong one for Save, which
// must say what is wrong instead of silently billing nothing.
//
// Its own function so Proforma Entry refuses exactly the same entries
// without taking on the invoice's per-line checks. Deliberately declared
// AFTER validateInvoiceItems: the rollup's read-the-charge-once guarantee
// is checked over the source between computeInvoiceRollups and that
// function, and nothing here may land inside that span.
function validateInvoiceTransport() {
  if (itemsTransportEnabled()) {
    const el = document.getElementById('itemsTransportCharge');
    const raw = el ? String(el.value == null ? '' : el.value).trim() : '';
    if (raw !== '') {
      const n = Number(raw);
      if (!Number.isFinite(n)) { showToast('Transport charge must be a number, or left blank for none.', 'error'); return false; }
      if (n < 0) { showToast('Transport charge cannot be negative.', 'error'); return false; }
      // A charge with no determinable principal rate cannot be taxed, and an
      // untaxed delivery on a taxable invoice would understate the return.
      // Refused here rather than stored at a guessed rate. Zero is exempt
      // from this: it is "no delivery was charged", and taxes nothing.
      if (n > 0 && invoicePrincipalGstRate() === null) {
        showToast(currentItems.some(r => r.product_name && +r.taxable_value > 0)
          ? 'Transport cannot be charged on an invoice with products at more than one GST rate — delivery follows the principal supply, and this invoice does not have a single one.'
          : 'Add a taxable product before charging transport.', 'error');
        return false;
      }
    }
  }
  return true;
}

// ── Draft persistence (parallel to js/drafts.js — dynamic rows
// can't be captured by its fixed-field-id snapshot) ──────────
function itemsDraftKey(formKey) { return 'gst_draft_items_' + formKey; }

function setupItemsDraftAutosave(formKey) {
  // Row-level handlers already call persistItemsDraft() on every change;
  // this just remembers which key to use for the lifetime of the page.
  itemsDraftFormKey = formKey;
}
let itemsDraftFormKey = null;
let itemsDraftTimer = null;

function persistItemsDraft() {
  if (!itemsDraftFormKey) return;
  clearTimeout(itemsDraftTimer);
  itemsDraftTimer = setTimeout(() => {
    try { localStorage.setItem(itemsDraftKey(itemsDraftFormKey), JSON.stringify(currentItems)); } catch {}
  }, 500);
}

function hasItemsDraft(formKey) {
  try {
    const raw = localStorage.getItem(itemsDraftKey(formKey));
    if (!raw) return false;
    const rows = JSON.parse(raw);
    return Array.isArray(rows) && rows.some(r => r.product_name);
  } catch { return false; }
}

function restoreItemsFromDraft(formKey) {
  try {
    const raw = localStorage.getItem(itemsDraftKey(formKey));
    if (!raw) return;
    const rows = JSON.parse(raw);
    if (Array.isArray(rows) && rows.length) {
      currentItems = rows.map(r => ({ ...r, rowId: 'row' + (++itemsRowSeq) }));
      renderItemsTable();
      computeInvoiceRollups();
    }
  } catch {}
}

function clearItemsDraft(formKey) {
  localStorage.removeItem(itemsDraftKey(formKey));
}

// ── Save orchestration ───────────────────────────────
// Header upsert + line-item replace + stock delta all happen in ONE
// Postgres transaction server-side now (server/routes/invoices.js),
// with the touched products row-locked (SELECT ... FOR UPDATE) for real
// race-safety — the in-memory read-then-write loop this used to be
// couldn't offer that. Signature and return value (invoiceId on
// success, false on failure) are unchanged, so every caller
// (js/invoice-entry.js, js/b2c.js, js/gstr1.js) needs no changes.
// The number the last save issued. The save returns it because the server
// decides it, so the page has no other way to know what was written.
let lastSavedInvoiceNumber = '';
function getLastSavedInvoiceNumber() { return lastSavedInvoiceNumber; }

async function saveInvoiceWithItems(type, headerBase, editId, userId, opts) {
  if (!validateInvoiceItems()) return false;

  // A serial-tracked line must carry exactly one number per unit. Checked
  // here so the person is told which line is short while they can still
  // fix it, rather than after the save is refused.
  if (typeof serialLinesProblem === 'function') {
    const problem = await serialLinesProblem(currentItems);
    if (problem) { showToast(problem, 'error'); return false; }
  }

  // A captured old machine must be complete and must not be credited above
  // the machine it is offset against. Refused here, while the person can
  // still fix it, rather than by the server after the fact — and refused
  // even though it changes no tax today, because a bad row would become a
  // bad deduction the moment the treatment ever changed.
  if (typeof returnAdjustmentsProblem === 'function') {
    const problem = returnAdjustmentsProblem();
    if (problem) { showToast(problem, 'error'); return false; }
  }

  // The rollup, in the currency the invoice is billed in.
  const rollups = computeInvoiceRollups();

  // On a rupee invoice this is exactly what it has always been, and not one
  // fx_* key is sent - so an older database, which has no such columns, is
  // written precisely as before.
  //
  // On an export the rupee columns carry the converted value, because
  // GSTR-1, GSTR-3B, the payment ledger and every report read them and all
  // of those are rupee accounts; the fx_* columns carry what the buyer was
  // actually billed. Neither is computed from the other twice.
  const foreign = invoiceIsForeignCurrency();
  const header = foreign
    ? { ...headerBase, ...invoiceHeaderInInr(),
        currency_code: invoiceCurrencyCode(),
        exchange_rate: invoiceExchangeRate,
        fx_taxable_amount: rollups.taxable_amount,
        fx_gst_amount: rollups.gst_amount,
        fx_total_amount: rollups.total_amount }
    : { ...headerBase, ...rollups };
  const items = (foreign ? invoiceLinesInInr() : currentItems)
    .filter(r => r.product_name && r.taxable_value >= 0)
    .map(r => ({
      product_id: r.product_id, product_name: r.product_name, hsn_code: r.hsn_code, unit: r.unit,
      quantity: r.quantity, rate: r.rate, discount_percentage: r.discount_percentage, gst_percentage: r.gst_percentage,
      taxable_value: r.taxable_value, gst_amount: r.gst_amount,
      gst_treatment: r.gst_treatment || 'taxable', igst: r.igst, cgst: r.cgst, sgst: r.sgst,
      cess_rate: r.cess_rate || 0, cess_amount: r.cess_amount || 0,
      // Null, not 0, when the row has no warranty: the column is nullable
      // and zero months would read as a warranty that was actually given.
      warranty_period_months: parseInt(r.warranty_period_months, 10) > 0
        ? parseInt(r.warranty_period_months, 10) : null,
      total_amount: r.total_amount,
      // Undefined on a domestic line, so JSON.stringify drops the keys and
      // the row written is the row this page has always written.
      fx_rate: r.fx_rate, fx_taxable_value: r.fx_taxable_value, fx_total_amount: r.fx_total_amount,
      // The units being sold on this line, for a serial-tracked product.
      // The count must equal the quantity; the server is what enforces it.
      serials: Array.isArray(r.serials) ? r.serials : undefined
    }));

  try {
    const { invoiceId, invoiceNumber, warranty } = await apiFetch(`/invoices/${type}/save-with-items`, {
      method: 'POST',
      // movedFrom names the row a reclassified invoice is moving off, so the
      // server can carry that invoice's own number across. numberingMode says
      // whether the header carries a number the user typed; without it the
      // server numbers the invoice itself, which is the default and what an
      // older page sends.
      body: JSON.stringify({ editId, header, items,
        // Old machines taken in part exchange. RECORDED ONLY: not one
        // figure in `header` or `items` above is computed from these, and
        // the server does not read them into any total either. An invoice
        // with a trade-in and the same invoice without one carry identical
        // taxable_amount, gst_amount and total_amount. See
        // shared/return-adjustment-rules.js for why the deduction is off.
        //
        // Defined by invoice-entry.js, which loads after this file, so the
        // call is guarded: a page that does not offer the section sends
        // nothing and the server treats absent and empty alike.
        return_adjustments: typeof collectReturnAdjustments === 'function'
          ? collectReturnAdjustments() : undefined,
        movedFrom: opts && opts.movedFrom,
        numberingMode: opts && opts.numberingMode })
    });
    // Which number the invoice was actually issued, as opposed to the
    // preview the form was showing. Read back through the getter below.
    lastSavedInvoiceNumber = invoiceNumber || '';
    // The register is written by the SAME transaction as the invoice, so
    // this only reports what already happened - it never has to ask for it,
    // and a failure there would have failed the save rather than passing
    // quietly.
    if (warranty && (warranty.created?.length || warranty.cancelled)) {
      const parts = [];
      if (warranty.created?.length) {
        parts.push(warranty.created.length + ' warranty record'
          + (warranty.created.length === 1 ? '' : 's') + ' registered: ' + warranty.created.join(', '));
      }
      if (warranty.cancelled) parts.push(warranty.cancelled + ' cancelled (cover removed)');
      showToast(parts.join(' - '), 'success');
    }
    return invoiceId;
  } catch (error) {
    handleApiError(error, 'Could not save the invoice');
    return false;
  }
}

// ── Cascade permanent delete (invoked from invoice-list.js on delete of
// a header row) — stock reversal + invoice_items + HSN delete all
// happen in one Postgres transaction server-side.
async function cascadeInvoiceItemsDelete(type, invoiceId) {
  try {
    await apiFetch(`/invoices/${type}/${invoiceId}/cascade-delete`, { method: 'POST' });
  } catch (error) {
    handleApiError(error, 'Could not delete the invoice items');
  }
}

// ── GST treatment of a line (Phase 2, Module 3) ──────
// Nil-rated, exempt and non-GST supplies belong in GSTR-1 table 8, not
// in the taxable tables. The vocabulary is the one in js/utils.js, so
// the line, the product master and the exporter agree.
function treatmentSelectOptions(current) {
  const v = gstTreatmentOf({ gst_treatment: current });
  return GST_TREATMENTS.map(t =>
    `<option value="${escHtmlAttr(t.value)}"${t.value === v ? ' selected' : ''}>${escItemHtml(t.label)}</option>`).join('');
}

// A supply that is not taxable cannot carry a tax rate — leaving 18% on
// a line marked exempt would put tax in table 8, where there is nowhere
// to report it. The rate is forced to zero and the line recomputed.
function onItemTreatmentChange(rowId, value) {
  const row = currentItems.find(r => r.rowId === rowId);
  if (!row) return;
  row.gst_treatment = gstTreatmentOf({ gst_treatment: value });
  if (!gstIsTaxableTreatment(row.gst_treatment)) row.gst_percentage = 0;
  recalcItemRow(rowId);
  renderItemsTable();
  computeInvoiceRollups();
  persistItemsDraft();
}
