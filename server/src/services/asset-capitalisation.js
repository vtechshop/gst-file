// =============================================
// Capitalising goods into the Asset Register (Phase 2)
// =============================================
// Two ways in, one shape:
//
//   purchase  the bill names a machine, and it was never meant to be sold
//   stock     goods bought as inputs are taken off the shelf for own use
//
// Both end in the same three facts recorded together, or none of them:
// an asset exists, the quantity left the stock ledger, and - for a
// serialised unit - that unit says it is in use.
//
// WHY THIS IS A SERVICE AND NOT ROUTE CODE. Every function here runs on
// a client the CALLER owns, inside the caller's BEGIN..COMMIT, exactly
// as stock-serials.js and stock-ledger.js do. The asset, the movement,
// the serial, the AST number and the audit row must roll back together;
// a function that opened its own transaction could leave an asset with
// no stock behind it, which is the one outcome this module exists to
// prevent.
//
// WHAT IT DOES NOT DO. No expense row. No change to the purchase, its
// lines, or any movement already written - the original history is the
// point. No ITC is reversed, apportioned or recalculated: section 7 of
// the plan records the facts and the CA decides.
//
// THE OWNER ID. Everything is scoped on the COMPANY id the route passes
// in, never on the person. The person is recorded on the asset, in
// created_by and capitalised_by.

const { applyStockDelta } = require('./stock-ledger');
const serialsSvc = require('./stock-serials');

function bad(message, status = 400, code) {
  const e = new Error(message);
  e.status = status; e.expose = true;
  if (code) e.code = code;
  return e;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

// ── The stable identity of a purchase line ───────────────────────────
//
// NOT purchase_items.id. Saving a purchase DELETEs every line and
// re-inserts it (routes/purchases.js), and assets.purchase_item_id is
// ON DELETE SET NULL - so using the row id would let an ordinary edit
// cut a capitalised asset loose from its line, silently.
//
// What survives that round trip is the purchase, the product, and the
// line's position among the lines of that product. warranty-sync.js
// identifies an invoice line the same way, for the same reason.
//
// A line with no product (a machine typed as free text) has no product
// to count within, so it falls back to its sort_order. That is weaker -
// reordering such lines would re-point it - but a free-text line moves
// no stock, so the worst case is a mislabelled source, not a lost unit.
function lineKeyFor(purchaseId, line, allLines) {
  if (!line.product_id) return `${purchaseId}:line:${line.sort_order}`;
  const sameProduct = allLines
    .filter(l => l.product_id === line.product_id)
    .sort((a, b) => (a.sort_order - b.sort_order));
  const nth = sameProduct.findIndex(l => l.id === line.id);
  return `${purchaseId}:${line.product_id}:${nth < 0 ? 0 : nth}`;
}

// Every line of a purchase, in order, with its key. One query, so the
// keys are computed from a single consistent view of the bill.
async function linesOf(client, ownerId, purchaseId) {
  const { rows } = await client.query(
    `SELECT * FROM purchase_items
      WHERE purchase_id = $1 AND user_id = $2
      ORDER BY sort_order, id`, [purchaseId, ownerId]);
  return rows.map(r => ({ ...r, line_key: lineKeyFor(purchaseId, r, rows) }));
}

// ── Re-pointing after a purchase is saved (decision 1A) ──────────────
//
// Called from routes/purchases.js INSIDE its own transaction, straight
// after the lines are re-inserted. The asset keeps purchase_line_key -
// which is what the duplicate guard uses - and purchase_item_id is
// refreshed to whichever row now carries that key.
//
// Company-scoped on the purchase's own user_id, so saving one tenant's
// purchase can never touch another tenant's asset.
async function repointCapitalisedLines(client, ownerId, purchaseId) {
  const { rows: assets } = await client.query(
    `SELECT id, purchase_line_key FROM assets
      WHERE user_id = $1 AND purchase_id = $2 AND purchase_line_key IS NOT NULL
        FOR UPDATE`, [ownerId, purchaseId]);
  if (!assets.length) return 0;

  const lines = await linesOf(client, ownerId, purchaseId);
  const byKey = new Map(lines.map(l => [l.line_key, l.id]));

  let n = 0;
  for (const a of assets) {
    // No match means the line the asset was capitalised from is no longer
    // on the bill. purchase_item_id goes NULL, which is the truth; the
    // asset keeps its key, its recorded cost and its audit trail, and
    // stays blocked from being capitalised a second time.
    const itemId = byKey.get(a.purchase_line_key) || null;
    await client.query(
      'UPDATE assets SET purchase_item_id = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
      [itemId, a.id, ownerId]);
    n += 1;
  }
  return n;
}

// ── What a bill still has left to capitalise ─────────────────────────
async function purchaseCapitalisationView(client, ownerId, purchaseId) {
  const { rows: head } = await client.query(
    `SELECT id, purchase_number, purchase_date, vendor_id, vendor_name, supply_type
       FROM purchases WHERE id = $1 AND user_id = $2`, [purchaseId, ownerId]);
  if (!head.length) throw notFoundPurchase();

  const lines = await linesOf(client, ownerId, purchaseId);
  const { rows: taken } = await client.query(
    `SELECT purchase_line_key, asset_number, id FROM assets
      WHERE user_id = $1 AND purchase_id = $2 AND purchase_line_key IS NOT NULL`,
    [ownerId, purchaseId]);
  const byKey = new Map(taken.map(t => [t.purchase_line_key, t]));

  // The units this bill brought in, for the lines that are tracked one by
  // one. The form has to show WHICH units are being capitalised, and it
  // cannot ask the Stock module for them: an employee granted only the
  // Asset Register is refused that path, and granting them Stock so a
  // picker can be filled would hand over the whole ledger.
  //
  // Read-only, scoped on the company, and limited to units that came in
  // on THIS purchase. Status is included rather than filtered, so a unit
  // already in use can be shown as taken instead of silently missing.
  const { rows: units } = await client.query(
    `SELECT s.id, s.serial_no, s.status, s.product_id, s.location_id,
            a.asset_number AS capitalised_as
       FROM stock_serials s
       LEFT JOIN assets a ON a.serial_id = s.id AND a.user_id = s.user_id
      WHERE s.user_id = $1 AND s.source_type = 'purchase' AND s.source_id = $2
      ORDER BY upper(btrim(s.serial_no))`, [ownerId, purchaseId]);

  return {
    purchase: head[0],
    lines: lines.map(l => {
      const hit = byKey.get(l.line_key);
      return {
        units: l.product_id ? units.filter(u => u.product_id === l.product_id) : [],
        id: l.id,
        line_key: l.line_key,
        sort_order: l.sort_order,
        product_id: l.product_id,
        product_name: l.product_name,
        unit: l.unit,
        quantity: Number(l.quantity),
        rate: Number(l.rate),
        taxable_value: Number(l.taxable_value),
        gst_percentage: Number(l.gst_percentage),
        gst_amount: Number(l.gst_amount),
        already_capitalised: !!hit,
        capitalised_as: hit ? hit.asset_number : null
      };
    })
  };
}

// The F4 limit, stated rather than hidden. routes/purchases.js files
// every bill under the PERSON who entered it, not the company, so a
// purchase an employee saved is not found under the company id. Saying
// "not found" alone would send someone looking for a bill that is on
// their screen.
function notFoundPurchase() {
  return bad(
    'That purchase was not found. If an employee entered it, it may be filed under their own login - '
    + 'open it from the Purchase List and capitalise it from there, or ask an admin.',
    404, 'purchase_not_found');
}

// ── The per-unit money, read off the line and never retyped ──────────
//
// Decision D3 rule 4 and decision 2A: the cost of a capitalised unit is
// what the bill says it cost, divided by how many that line brought in.
// Nothing here is a rate typed by the person capitalising, and nothing
// is guessed from products.default_rate, which is a SELLING price.
function perUnitMoney(line, units) {
  const qty = Number(line.quantity) || 0;
  if (qty <= 0) throw bad('That purchase line has no quantity to capitalise.');
  const share = units / qty;
  return {
    taxable_value: round2(Number(line.taxable_value) * share),
    gst_amount: round2(Number(line.gst_amount) * share),
    gst_percentage: Number(line.gst_percentage) || 0
  };
}

// Which figure becomes the asset's cost. Section 16(3) of the CGST Act
// is one or the other, never both: if the GST was claimed as credit the
// block takes the taxable value; if it was not, the tax forms part of
// the cost and is depreciated with it. 'for_review' - the default -
// takes the taxable value and leaves the GST recorded separately, so
// whatever the CA decides, both numbers are still on the row.
function capitalisedCost(money, itcTreatment) {
  return itcTreatment === 'not_claimed_gst_in_cost'
    ? round2(money.taxable_value + money.gst_amount)
    : money.taxable_value;
}

module.exports = {
  bad,
  round2,
  round3,
  lineKeyFor,
  linesOf,
  repointCapitalisedLines,
  purchaseCapitalisationView,
  notFoundPurchase,
  perUnitMoney,
  capitalisedCost,
  applyStockDelta,
  serialsSvc
};
