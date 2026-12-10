// Report exports that are too large to assemble in the browser.
//
// The GSTR-1 page builds its four existing sheets from rows it already
// holds. The Complete Invoice Details sheet cannot work that way: it is
// one row per invoice LINE across both invoice tables, for a whole period,
// and the browser's copy of the data is whatever the page happened to
// load. So this route does the join in Postgres and returns exactly the
// rows the sheet needs — no pagination, no N+1, nothing reconstructed
// from what is on screen.
//
// Every query is scoped to req.userId from the JWT, exactly as the rest of
// the application does it. Nothing here reads a tenant id from the query
// string or the body.
const express = require('express');
const ExcelJS = require('exceljs');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');
// One definition of what counts as money, shared with routes/payments.js.
// A pending cheque is in the ledger but is NOT in amount_paid, so the
// reconciliation sums below have to exclude it too or they report drift on
// every document holding one. See utils/chequeStatus.js.
const { countsAsPaid } = require('../utils/chequeStatus');

const router = express.Router();
router.use(requireAuth);

// A workbook of a whole period is legitimately larger than the 100kb
// express.json() allows by default. Raised for this one route rather than
// globally — see the note beside the parser in app.js.
const WORKBOOK_BODY_LIMIT = '25mb';
const MAX_SHEETS = 12;
const MAX_SHEET_ROWS = 200000;

// A period export is bounded by the period, but a caller can still ask for
// a whole financial year on a busy tenant. This is the point at which we
// would rather say "too large" than build a workbook nobody can open.
const MAX_DETAIL_ROWS = 100000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORIES = new Set(['all', 'b2b', 'b2c']);
const SORTS = new Set(['asc', 'desc']);

function bad(message) {
  const e = new Error(message);
  e.status = 400; e.expose = true;
  return e;
}

// Dates arrive as YYYY-MM-DD and are checked twice: the shape, and then
// that Postgres' own date parser agrees the value is a real calendar date.
// '2026-02-31' passes the regex and must not reach the query.
function checkDate(value, what) {
  const v = String(value || '');
  if (!DATE_RE.test(v)) throw bad(`${what} must be a date in YYYY-MM-DD form.`);
  const [y, m, d] = v.split('-').map(Number);
  const asDate = new Date(Date.UTC(y, m - 1, d));
  if (asDate.getUTCFullYear() !== y || asDate.getUTCMonth() !== m - 1 || asDate.getUTCDate() !== d) {
    throw bad(`${what} is not a real calendar date.`);
  }
  return v;
}

// invoice_date is a DATE column, so a period is compared date to date and
// no timezone conversion happens anywhere in this path. August is the
// invoices Postgres stores as August.
//
// The two invoice tables are separate, which is also what makes an invoice
// B2B or B2C — there is no classification formula here to disagree with
// the rest of the app, only the table the row already lives in.
//
// The join carries invoice_type as well as invoice_id. Ids are UUIDs so a
// collision is not the worry; naming both is what guarantees a b2b invoice
// can never pick up a b2c invoice's lines and double its rows.
const INVOICE_COLUMNS = `
      id, invoice_number, invoice_date, customer_name, gst_number, phone,
      state, district, address,
      shipping_state, shipping_district, shipping_address,
      gst_category, reverse_charge, supply_type, payment_status,
      taxable_amount, cgst, sgst, igst, cess_amount, gst_amount,
      total_amount, amount_paid, invoice_source, export_type, created_at`;

function branchSql(table, typeKey, label) {
  return `
    SELECT '${label}'::text AS category, '${typeKey}'::text AS type_key, ${INVOICE_COLUMNS}
      FROM ${table}
     WHERE user_id = $1 AND invoice_date >= $2 AND invoice_date <= $3`;
}

// GET /api/reports/invoice-details?start=&end=&category=&sort=
//
// One row per invoice line, both categories, for the period. Returns the
// counts alongside the rows so the caller can prove the sheet it wrote
// matches what the database actually holds.
router.get('/invoice-details', asyncRoute(async (req, res) => {
  const start = checkDate(req.query.start, 'start');
  const end = checkDate(req.query.end, 'end');
  if (start > end) throw bad('start must not be after end.');

  const category = String(req.query.category || 'all').toLowerCase();
  if (!CATEGORIES.has(category)) throw bad('category must be all, b2b or b2c.');
  const sort = String(req.query.sort || 'asc').toLowerCase();
  if (!SORTS.has(sort)) throw bad('sort must be asc or desc.');

  // The branch list is chosen by code from a validated enum, never built
  // from caller text, and the values themselves are always bound.
  const branches = [];
  if (category === 'all' || category === 'b2b') branches.push(branchSql('b2b_invoices', 'b2b', 'B2B'));
  if (category === 'all' || category === 'b2c') branches.push(branchSql('b2c_invoices', 'b2c', 'B2C'));

  // Ordering is deterministic to the last tiebreak so two exports of the
  // same period are byte-identical. invoice_date leads; created_at is the
  // real order invoices were raised in; sort_order then id keeps a single
  // invoice's own lines in the order they were entered.
  //
  // Only the date direction flips. Lines within an invoice always read
  // top to bottom, because a reversed line order is not what "newest
  // first" means to anyone reading the sheet.
  const dir = sort === 'desc' ? 'DESC' : 'ASC';

  const sql = `
    WITH inv AS (
      ${branches.join('\n    UNION ALL\n')}
    )
    SELECT
      -- The invoice's own id, so a caller can group lines by the invoice
      -- itself. Numbers are unique per (user, invoice_source, number), NOT
      -- per user — two invoices in different sources may legitimately share
      -- a number, and grouping on the number alone would silently merge
      -- them into one.
      inv.id AS invoice_id,
      inv.category, inv.invoice_number,
      -- Formatted in SQL, deliberately. node-postgres turns a DATE into a
      -- JS Date at LOCAL midnight, and res.json() then serialises that to
      -- UTC: east of Greenwich 2026-08-05 leaves here as
      -- "2026-08-04T18:30:00.000Z" and an invoice moves to the previous
      -- day — across a month boundary, into the previous month. Sending
      -- the characters Postgres already holds means no Date object is
      -- ever constructed and there is nothing to convert.
      to_char(inv.invoice_date, 'YYYY-MM-DD') AS invoice_date,
      inv.customer_name, inv.gst_number, inv.phone,
      inv.state, inv.district, inv.address,
      inv.shipping_state, inv.shipping_district, inv.shipping_address,
      inv.gst_category, inv.reverse_charge, inv.supply_type, inv.payment_status,
      inv.taxable_amount AS inv_taxable_amount,
      inv.cgst AS inv_cgst, inv.sgst AS inv_sgst, inv.igst AS inv_igst,
      inv.cess_amount AS inv_cess_amount, inv.gst_amount AS inv_gst_amount,
      inv.total_amount AS inv_total_amount, inv.amount_paid,
      inv.invoice_source, inv.export_type,
      it.product_name, it.product_id, it.hsn_code, it.unit,
      it.quantity, it.rate, it.discount_percentage, it.gst_percentage,
      it.taxable_value, it.gst_amount, it.igst, it.cgst, it.sgst,
      it.cess_rate, it.cess_amount, it.total_amount, it.sort_order,
      p.sku
      FROM inv
      JOIN invoice_items it
        ON it.invoice_id = inv.id
       AND it.invoice_type = inv.type_key
       AND it.user_id = $1
      LEFT JOIN products p
        ON p.id = it.product_id
       AND p.user_id = $1
     ORDER BY inv.invoice_date ${dir}, inv.created_at ${dir}, inv.invoice_number ${dir},
              it.sort_order ASC NULLS LAST, it.created_at ASC, it.id ASC
     LIMIT ${MAX_DETAIL_ROWS + 1}`;

  const { rows } = await pool.query(sql, [req.userId, start, end]);

  if (rows.length > MAX_DETAIL_ROWS) {
    const e = new Error(
      `This period has more than ${MAX_DETAIL_ROWS.toLocaleString('en-IN')} invoice lines, `
      + 'which is too many for one workbook. Export a shorter period.');
    e.status = 413; e.expose = true; throw e;
  }

  // Counted from the same rows the caller receives, so the caller can
  // check its sheet against them without a second round trip. Counted by
  // invoice id rather than by number, for the reason given above the
  // projection: two invoices can share a number across sources.
  const invoiceKeys = new Set(rows.map(r => r.invoice_id));

  res.json({
    rows,
    item_count: rows.length,
    invoice_count: invoiceKeys.size,
    period: { start, end },
    category,
    sort
  });
}));

// ── Category-wise totals ────────────────────────────────────
//
// "How much did we sell to each kind of recipient, and buy from each kind of
// supplier." One row per GST category, totalled from document HEADERS.
//
// PLACEMENT, AND A WARNING FOR WHOEVER EDITS THIS COMMENT. Three test files
// locate a region of this source with indexOf on a marker string -- the
// product-sales route's own router.get line, the heading of the Party
// section, and the workbook route's router.post line -- and then assert what
// that region may read. Two consequences:
//
//   * This section sits ABOVE all three of those markers on purpose, so each
//     slice still reads exactly the region it read before and this feature
//     cannot make another feature's test pass or fail for the wrong reason.
//
//   * Do NOT quote any of those marker strings in this comment, or anywhere
//     above them. indexOf finds the FIRST match, so a marker reproduced in
//     prose up here captures the slice and the test silently measures the
//     wrong code. The first draft of this very comment did exactly that and
//     broke two unrelated tests, which is why it now names the markers
//     instead of spelling them.
//
// WHY THE CATEGORY IS READ OFF THE DOCUMENT, NOT THE PARTY. b2b_invoices,
// b2c_invoices and purchases each carry their own gst_category, captured when
// the document was saved. That is the right source for a report: it is what
// the document actually claimed, and it is what GSTR-1 was filed on. Reading
// it from customers/vendors instead would be wrong twice over -- the invoice
// tables have no customer_id at all, so the only link back is the customer's
// name and phone as text, and even where that matched, a category edited on
// the master afterwards would silently rewrite history that has already been
// filed.
//
// 'regular' IS NOT THE SAME AS BLANK. The two invoice tables declare
// gst_category NOT NULL DEFAULT 'regular', so a blank there is vanishingly
// rare. purchases.gst_category and vendors.gst_category are NULLABLE with no
// default, so every purchase recorded before the vendor-category migration
// carries NULL. utils.js gstCustomerCategory() folds an unknown value into
// 'regular', which is correct for the invoice form and for GSTR-1, and wrong
// here: it would quietly move those older purchases into the Regular bucket
// and overstate it. So blank keeps its own key and the page labels it "Not
// recorded". Nothing is dropped and nothing is reassigned.
//
// Totals come from headers for the same reason as the Party section:
// transport_charge and transport_gst_amount exist only on the header, and
// round_off is not persisted at all, so a total summed from line items would
// be short by the freight on every document that carried any. No item table
// is read here at all -- one category per document means the header alone
// answers the question.
//
// Every date leaves as characters via to_char(), never as a Date -- see the
// note in the Party section for what node-postgres otherwise does to a DATE
// east of Greenwich.

// Deliberately its own helper rather than the Party section's rangeClause():
// that one is declared below this point and would only work here by
// hoisting, which would make this section quietly depend on another
// feature's internals. Six lines is a smaller price than that coupling.
function categoryRange(params, from, to, column) {
  let sql = '';
  if (from) { params.push(from); sql += ` AND ${column} >= $${params.length}`; }
  if (to) { params.push(to); sql += ` AND ${column} <= $${params.length}`; }
  return sql;
}

const CATEGORY_MODES = new Set(['sales', 'purchase']);

// Blank, NULL and whitespace all collapse to one key, which the page shows as
// "Not recorded". Lowercased so a stray "Regular" cannot open a second
// bucket beside "regular".
const CATEGORY_KEY = `lower(btrim(COALESCE(gst_category, '')))`;

function categoryParams(req) {
  const mode = String(req.query.mode || 'sales').trim().toLowerCase();
  if (!CATEGORY_MODES.has(mode)) throw bad('mode must be sales or purchase.');
  const from = optionalDate(req.query.from, 'from');
  const to = optionalDate(req.query.to, 'to');
  if (from && to && from > to) throw bad('from must not be after to.');
  return { mode, from, to };
}

// GET /api/reports/category/summary?mode=sales|purchase&from=&to=
//
// One row per category, plus the period totals and a cross-check of the
// headers' amount_paid against the payments ledger. The totals are returned
// rather than left to the browser so the cards and the table cannot disagree.
router.get('/category/summary', asyncRoute(async (req, res) => {
  const { mode, from, to } = categoryParams(req);
  const params = [req.userId];

  let source;
  let ledgerSql;
  if (mode === 'sales') {
    // $2/$3 are reused by both halves of the UNION; the clause is built once
    // so the same value is not bound twice for nothing.
    const range = categoryRange(params, from, to, 'invoice_date');
    source = `
        SELECT ${CATEGORY_KEY} AS cat_key, id, 'b2b' AS kind, invoice_date AS doc_date,
               COALESCE(taxable_amount, 0) AS taxable, COALESCE(gst_amount, 0) AS gst,
               COALESCE(transport_charge, 0) AS transport,
               COALESCE(transport_gst_amount, 0) AS transport_gst,
               COALESCE(total_amount, 0) AS total, COALESCE(amount_paid, 0) AS paid
          FROM b2b_invoices
         WHERE user_id = $1${range}
        UNION ALL
        SELECT ${CATEGORY_KEY} AS cat_key, id, 'b2c' AS kind, invoice_date AS doc_date,
               COALESCE(taxable_amount, 0), COALESCE(gst_amount, 0),
               COALESCE(transport_charge, 0), COALESCE(transport_gst_amount, 0),
               COALESCE(total_amount, 0), COALESCE(amount_paid, 0)
          FROM b2c_invoices
         WHERE user_id = $1${range}`;
    // Joined on invoice_id AND invoice_type. payments is polymorphic with no
    // foreign key, so the id alone would let a purchase payment of the same
    // id count against an invoice.
    ledgerSql = `
      WITH src AS (${source})
      SELECT COALESCE(SUM(pm.amount) FILTER (WHERE ${countsAsPaid('pm')}), 0) AS ledger_paid,
             COUNT(pm.id) FILTER (WHERE ${countsAsPaid('pm')})::int AS payment_count
        FROM payments pm
        JOIN src ON pm.invoice_id = src.id AND pm.invoice_type = src.kind
       WHERE pm.user_id = $1`;
  } else {
    const range = categoryRange(params, from, to, 'purchase_date');
    source = `
        SELECT ${CATEGORY_KEY} AS cat_key, id, 'purchase' AS kind, purchase_date AS doc_date,
               COALESCE(taxable_amount, 0) AS taxable, COALESCE(gst_amount, 0) AS gst,
               COALESCE(transport_charge, 0) AS transport,
               COALESCE(transport_gst_amount, 0) AS transport_gst,
               COALESCE(total_amount, 0) AS total, COALESCE(amount_paid, 0) AS paid
          FROM purchases
         WHERE user_id = $1${range}`;
    ledgerSql = `
      WITH src AS (${source})
      SELECT COALESCE(SUM(pm.amount) FILTER (WHERE ${countsAsPaid('pm')}), 0) AS ledger_paid,
             COUNT(pm.id) FILTER (WHERE ${countsAsPaid('pm')})::int AS payment_count
        FROM payments pm
        JOIN src ON pm.invoice_id = src.id AND pm.invoice_type = src.kind
       WHERE pm.user_id = $1`;
  }

  const rowsSql = `
    WITH src AS (${source})
    SELECT cat_key AS category,
           COUNT(*)::int AS document_count,
           COUNT(*) FILTER (WHERE kind = 'b2b')::int AS b2b_count,
           COUNT(*) FILTER (WHERE kind = 'b2c')::int AS b2c_count,
           SUM(taxable) AS total_taxable,
           SUM(gst) AS total_gst,
           SUM(transport) AS total_transport_charge,
           SUM(transport_gst) AS total_transport_gst,
           SUM(total) AS total_billed,
           SUM(paid) AS total_paid,
           GREATEST(SUM(total) - SUM(paid), 0) AS outstanding,
           to_char(MIN(doc_date), 'YYYY-MM-DD') AS first_date,
           to_char(MAX(doc_date), 'YYYY-MM-DD') AS last_date
      FROM src
     GROUP BY cat_key
     ORDER BY SUM(total) DESC, cat_key ASC`;

  const totalsSql = `
    WITH src AS (${source})
    SELECT COUNT(*)::int AS document_count,
           COUNT(DISTINCT cat_key)::int AS category_count,
           COALESCE(SUM(taxable), 0) AS total_taxable,
           COALESCE(SUM(gst), 0) AS total_gst,
           COALESCE(SUM(transport), 0) AS total_transport_charge,
           COALESCE(SUM(transport_gst), 0) AS total_transport_gst,
           COALESCE(SUM(total), 0) AS total_billed,
           COALESCE(SUM(paid), 0) AS total_paid,
           GREATEST(COALESCE(SUM(total), 0) - COALESCE(SUM(paid), 0), 0) AS outstanding,
           to_char(MIN(doc_date), 'YYYY-MM-DD') AS first_date,
           to_char(MAX(doc_date), 'YYYY-MM-DD') AS last_date
      FROM src`;

  const [rowsRes, totalsRes, ledgerRes] = await Promise.all([
    pool.query(rowsSql, params),
    pool.query(totalsSql, params),
    pool.query(ledgerSql, params)
  ]);

  const totals = totalsRes.rows[0] || {};
  const ledger = ledgerRes.rows[0] || {};
  // Compared in integer paise. Two NUMERICs that print the same can differ in
  // the last place, and a report that cries drift on a rounding artefact
  // teaches the reader to ignore it.
  const headerPaid = Math.round(Number(totals.total_paid || 0) * 100);
  const ledgerPaid = Math.round(Number(ledger.ledger_paid || 0) * 100);

  res.json({
    mode,
    period: { from: from || null, to: to || null },
    rows: rowsRes.rows,
    totals,
    ledger: {
      ledger_paid: ledger.ledger_paid || '0',
      payment_count: ledger.payment_count || 0,
      paid_matches_ledger: headerPaid === ledgerPaid,
      difference_paise: headerPaid - ledgerPaid
    }
  });
}));

// ── GET /api/reports/product-sales ───────────────────────────────────
//
// "How many of each machine did we sell this month." One row per PRODUCT,
// not per invoice and not per line.
//
// Counted from the invoices themselves — invoice_items joined to the two
// invoice tables — and never from products.stock, stock_balances or
// stock_movements. Those describe what is on the shelf, which is a
// different question and answers it differently the moment anything is
// adjusted, damaged, transferred or reconciled.
//
// Deleting an invoice deletes its lines (routes/invoices.js cascade), and
// saving one replaces them, so the rows this reads are always the CURRENT
// state of the current invoices. An invoice edited from 5 to 8 reports 8;
// a deleted invoice reports nothing. There is no soft-delete or cancelled
// flag on either invoice table, so "valid" is simply "still there" — the
// same rule the invoice-details report above already uses.
const MONTHS_ALL = 'all';
const PRODUCT_SORTS = new Map([
  // Every ordering is chosen from this map by key. Nothing a caller sends
  // reaches the SQL text.
  //
  // Each carries a full tiebreak so two runs of the same report cannot
  // disagree about the order of two products with equal quantities.
  ['qty_desc', 'sold_qty DESC, display_name ASC, gkey ASC'],
  ['qty_asc', 'sold_qty ASC, display_name ASC, gkey ASC'],
  ['name_asc', 'display_name ASC, gkey ASC'],
  ['name_desc', 'display_name DESC, gkey ASC']
]);

// A tenant with a very large catalogue could ask for a whole year. This is
// the point at which saying "too large" beats returning a page nobody
// asked for — the report is explicitly all-or-nothing, because a silently
// truncated quantity report is a wrong quantity report.
const MAX_PRODUCT_ROWS = 20000;

// The last day of a month, without constructing a local Date: day 0 of the
// next month is the last of this one, in UTC.
function monthRange(year, month) {
  if (month === MONTHS_ALL) return [`${year}-01-01`, `${year}-12-31`];
  const end = new Date(Date.UTC(year, month, 0));
  const mm = String(month).padStart(2, '0');
  return [`${year}-${mm}-01`, `${year}-${mm}-${String(end.getUTCDate()).padStart(2, '0')}`];
}

// A quantity leaves Postgres as a NUMERIC string ("20.000"). Excel needs a
// real number, and so does any comparison here, so it is converted once —
// and rounded to the three decimals the column actually stores, so binary
// floating point cannot turn 17.999999999 into a report figure.
function qtyNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

router.get('/product-sales', asyncRoute(async (req, res) => {
  const yearRaw = String(req.query.year || '');
  if (!/^\d{4}$/.test(yearRaw)) throw bad('year must be a four-digit year.');
  const year = Number(yearRaw);
  if (year < 2000 || year > 2100) throw bad('year must be between 2000 and 2100.');

  const monthRaw = String(req.query.month == null || req.query.month === '' ? MONTHS_ALL : req.query.month)
    .toLowerCase();
  let month = MONTHS_ALL;
  if (monthRaw !== MONTHS_ALL) {
    if (!/^\d{1,2}$/.test(monthRaw)) throw bad('month must be 1-12, or "all".');
    month = Number(monthRaw);
    if (month < 1 || month > 12) throw bad('month must be 1-12, or "all".');
  }
  const [start, end] = monthRange(year, month);

  const category = String(req.query.category || 'all').toLowerCase();
  if (!CATEGORIES.has(category)) throw bad('category must be all, b2b or b2c.');

  const sortKey = String(req.query.sort || 'qty_desc').toLowerCase();
  if (!PRODUCT_SORTS.has(sortKey)) {
    throw bad('sort must be qty_desc, qty_asc, name_asc or name_desc.');
  }

  // Matched against the product's displayed name and its SKU. Bound as a
  // parameter; the wildcards are added here, and the caller's own % and _
  // are escaped so a search for "50%" cannot become a match-anything.
  const searchRaw = String(req.query.search || '').trim();
  if (searchRaw.length > 100) throw bad('search is too long.');
  const search = searchRaw ? '%' + searchRaw.replace(/([\\%_])/g, '\\$1') + '%' : null;

  // Which invoice tables to read, chosen by code from the validated enum.
  const invBranches = [];
  if (category === 'all' || category === 'b2b') {
    invBranches.push("SELECT id, invoice_date, 'b2b'::text AS type_key FROM b2b_invoices"
      + ' WHERE user_id = $1 AND invoice_date >= $2 AND invoice_date <= $3');
  }
  if (category === 'all' || category === 'b2c') {
    invBranches.push("SELECT id, invoice_date, 'b2c'::text AS type_key FROM b2c_invoices"
      + ' WHERE user_id = $1 AND invoice_date >= $2 AND invoice_date <= $3');
  }

  // A return belongs to the month of the RETURN, not of the sale it
  // reverses: an August sale returned in September reduces September.
  // Its B2B/B2C side is the original invoice's, which the return row
  // records itself.
  const returnCategorySql = category === 'all' ? '' : ' AND sr.original_invoice_type = $4';

  const params = [req.userId, start, end];
  if (category !== 'all') params.push(category);
  const searchParam = search ? '$' + (params.length + 1) : null;
  if (search) params.push(search);

  // Grouping key: the product id whenever the line has one, and the
  // trimmed lower-cased name when it does not.
  //
  // invoice_items ids are regenerated on every save, so nothing may group
  // by them. product_id is the stable identity — but it is nullable
  // (ON DELETE SET NULL, and a line can be typed freehand), so the name is
  // the fallback that keeps such lines from collapsing into one anonymous
  // row. Two lines of the same product on one invoice therefore land in
  // the same group and are summed, which is what "one product, one row"
  // means.
  const sql = `
    WITH inv AS (
      ${invBranches.join('\n      UNION ALL\n      ')}
    ),
    sold AS (
      SELECT
        COALESCE(ii.product_id::text, 'name:' || lower(btrim(ii.product_name))) AS gkey,
        (array_agg(ii.product_id) FILTER (WHERE ii.product_id IS NOT NULL))[1] AS product_id,
        SUM(ii.quantity) AS qty,
        COUNT(DISTINCT ii.invoice_type || ':' || ii.invoice_id::text) AS invoice_count,
        (array_agg(ii.product_name ORDER BY inv.invoice_date DESC, ii.id DESC))[1] AS line_name,
        (array_agg(ii.unit ORDER BY inv.invoice_date DESC, ii.id DESC))[1] AS line_unit
      FROM invoice_items ii
      JOIN inv ON inv.id = ii.invoice_id AND inv.type_key = ii.invoice_type
      WHERE ii.user_id = $1
      GROUP BY 1
    ),
    returned AS (
      SELECT
        COALESCE(sri.product_id::text, 'name:' || lower(btrim(sri.product_name))) AS gkey,
        (array_agg(sri.product_id) FILTER (WHERE sri.product_id IS NOT NULL))[1] AS product_id,
        SUM(sri.quantity) AS qty,
        (array_agg(sri.product_name ORDER BY sr.return_date DESC, sri.id DESC))[1] AS line_name,
        (array_agg(sri.unit ORDER BY sr.return_date DESC, sri.id DESC))[1] AS line_unit
      FROM sales_return_items sri
      JOIN sales_returns sr ON sr.id = sri.return_id AND sr.user_id = sri.user_id
      WHERE sri.user_id = $1 AND sr.return_date >= $2 AND sr.return_date <= $3${returnCategorySql}
      GROUP BY 1
    ),
    joined AS (
      -- FULL JOIN: a product may have only sales in the period, or only a
      -- return (an August sale returned in September appears in September
      -- with nothing sold). gkey is never NULL on either side, so plain
      -- equality is the whole join.
      SELECT
        COALESCE(s.gkey, r.gkey) AS gkey,
        COALESCE(s.product_id, r.product_id) AS product_id,
        COALESCE(s.qty, 0) AS sold_qty,
        COALESCE(r.qty, 0) AS return_qty,
        COALESCE(s.invoice_count, 0) AS invoice_count,
        COALESCE(s.line_name, r.line_name) AS line_name,
        COALESCE(s.line_unit, r.line_unit) AS line_unit
      FROM sold s FULL JOIN returned r ON s.gkey = r.gkey
    )
    SELECT
      j.gkey, j.product_id,
      -- The master's current name and unit where the product still exists,
      -- so a renamed product reads as it is called today; the line's own
      -- text when it does not.
      COALESCE(p.name, j.line_name) AS display_name,
      p.sku AS sku,
      COALESCE(p.unit, j.line_unit) AS unit,
      j.sold_qty, j.return_qty,
      (j.sold_qty - j.return_qty) AS net_qty,
      j.invoice_count
    FROM joined j
    LEFT JOIN products p ON p.id = j.product_id AND p.user_id = $1
    ${search ? `WHERE (COALESCE(p.name, j.line_name) ILIKE ${searchParam} ESCAPE '\\'
             OR COALESCE(p.sku, '') ILIKE ${searchParam} ESCAPE '\\')` : ''}
    ORDER BY ${PRODUCT_SORTS.get(sortKey)}`;

  const { rows } = await pool.query(sql, params);
  if (rows.length > MAX_PRODUCT_ROWS) {
    throw bad(`This period covers ${rows.length} products, which is more than this report returns at once. `
      + 'Narrow it to a single month, or use the search box.');
  }

  const products = rows.map((r, i) => {
    const sold = qtyNum(r.sold_qty);
    const returned = qtyNum(r.return_qty);
    const net = Math.round((sold - returned) * 1000) / 1000;
    return {
      sl_no: i + 1,
      product_id: r.product_id || null,
      group_key: r.gkey,
      product_name: r.display_name || '',
      sku: r.sku || '',
      unit: r.unit || '',
      sold_qty: sold,
      return_qty: returned,
      net_qty: net,
      invoice_count: Number(r.invoice_count) || 0,
      // Returned as a fact rather than clamped away: more returned than
      // sold in one period is either a return against an earlier month's
      // sale or a data problem, and both are things the reader needs to
      // see rather than have quietly rounded up to zero.
      negative_net: net < 0
    };
  });

  res.json({
    period: { year, month: month === MONTHS_ALL ? MONTHS_ALL : month, start, end },
    category,
    sort: sortKey,
    search: searchRaw,
    // Over the rows actually returned, so the figures at the top of the
    // page always describe the table underneath them.
    summary: {
      products: products.length,
      sold_qty: Math.round(products.reduce((t, p) => t + p.sold_qty, 0) * 1000) / 1000,
      return_qty: Math.round(products.reduce((t, p) => t + p.return_qty, 0) * 1000) / 1000,
      net_qty: Math.round(products.reduce((t, p) => t + p.net_qty, 0) * 1000) / 1000,
      negative_rows: products.filter(p => p.negative_net).length
    },
    products
  });
}));

// ── Party-wise transaction history ───────────────────────────────────
//
// Vendor and customer history with the product lines of every document,
// the party's own totals, and the aggregates the Trend tab draws.
// Read-only throughout: nothing in this section writes, and it introduced
// no table of its own -- it reads purchases, purchase_items, the two
// invoice tables, invoice_items and payments, which all already existed.
//
// FOUR RULES THIS SECTION OBEYS. Each one is a real defect if broken, and
// each was found by reading the schema rather than guessed at:
//
//  1. A party's totals come from DISTINCT document HEADERS, never from
//     summing line items. transport_charge and transport_gst_amount exist
//     ONLY on the header -- purchase_items and invoice_items have no such
//     columns -- and round_off is not persisted anywhere at all. So any
//     document carrying delivery has SUM(lines) < total_amount, and a
//     party total built by summing lines would under-report every party
//     who was ever charged freight. The line rows are detail; the header
//     is the money.
//
//  2. invoice_items is joined on invoice_id AND invoice_type. That link is
//     polymorphic and has no foreign key, so joining on the id alone would
//     let a b2b invoice pick up a b2c invoice's lines and double its rows.
//
//  3. Every date leaves here as the characters Postgres already holds, via
//     to_char(). node-postgres turns a DATE into a JS Date at LOCAL
//     midnight and res.json() then serialises it as UTC, so east of
//     Greenwich 2026-08-01 leaves as "2026-07-31T18:30:00.000Z" -- a day
//     earlier and, on the first of a month, in the previous month. A
//     monthly trend built from that is wrong at every month boundary, which
//     is the one place a trend is read most closely. Bucketing is done in
//     SQL for the same reason: no Date object is ever constructed.
//
//  4. amount_paid is reported alongside the payments ledger's own sum, not
//     instead of it. payments.js recomputes the header from the ledger
//     inside one transaction, so the two agree by invariant -- but a
//     feature whose whole job is to total up what a party owes should
//     prove that rather than assume it, so every history response carries
//     ledger_paid and paid_matches_ledger and the UI says so when they
//     disagree.
//
// Sales has no customer foreign key: b2b_invoices and b2c_invoices store
// customer_name and phone as text. A customer is therefore identified by
// normalised name + phone, which is the best the data supports, and the
// customers endpoint reports how many distinct phone numbers share a name
// so the UI can warn instead of silently merging two parties into one.

const PARTY_PAGE_DEFAULT = 25;
const PARTY_PAGE_MAX = 200;
const PARTY_TOP_DEFAULT = 10;
const PARTY_TOP_MAX = 50;
const TREND_MODES = new Set(['vendor', 'customer']);
const TREND_GRAINS = new Set(['month', 'year']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Unlike the workbook routes, from/to are optional here: a party's history
// opens on everything and the date range narrows it.
function optionalDate(value, what) {
  const v = String(value == null ? '' : value).trim();
  return v === '' ? null : checkDate(v, what);
}

function partyRange(req) {
  const from = optionalDate(req.query.from, 'from');
  const to = optionalDate(req.query.to, 'to');
  if (from && to && from > to) throw bad('from must not be after to.');
  return { from, to };
}

function pageParams(query) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const sizeRaw = parseInt(query.size, 10) || PARTY_PAGE_DEFAULT;
  return { page, size: Math.min(PARTY_PAGE_MAX, Math.max(1, sizeRaw)) };
}

// Appends the bound range parameters once and returns the clause. The
// returned string is embedded in BOTH halves of a UNION where there is
// one: Postgres is happy to see $2 twice, and pushing the same value
// twice would bind it to two placeholders for no reason.
function rangeClause(params, from, to, column) {
  let sql = '';
  if (from) { params.push(from); sql += ` AND ${column} >= $${params.length}`; }
  if (to) { params.push(to); sql += ` AND ${column} <= $${params.length}`; }
  return sql;
}

function likeParam(params, value) {
  params.push('%' + value.toLowerCase() + '%');
  return '$' + params.length;
}

// A purchase may predate the vendor master, and vendor_id is nullable and
// ON DELETE SET NULL, so the id alone cannot group a vendor's whole
// history -- every older or orphaned purchase would collapse into one
// "null vendor" bucket. Falling back to the name the purchase was saved
// with keeps those rows with the vendor they actually belong to.
const VENDOR_KEY = `COALESCE(p.vendor_id::text, 'name:' || lower(btrim(p.vendor_name)))`;

// GET /api/reports/party/vendors?search=&from=&to=
// One row per vendor, totalled from purchase headers.
router.get('/party/vendors', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const search = String(req.query.search || '').trim();

  const params = [req.userId];
  const range = rangeClause(params, from, to, 'p.purchase_date');
  let searchSql = '';
  if (search) {
    const ph = likeParam(params, search);
    searchSql = ` AND (lower(p.vendor_name) LIKE ${ph}`
      + ` OR lower(COALESCE(p.phone, '')) LIKE ${ph}`
      + ` OR lower(COALESCE(p.vendor_gstin, '')) LIKE ${ph})`;
  }

  const { rows } = await pool.query(`
    SELECT ${VENDOR_KEY} AS party_key,
           MIN(p.vendor_id::text) AS vendor_id,
           MIN(btrim(p.vendor_name)) AS vendor_name,
           MIN(COALESCE(p.phone, '')) AS phone,
           MIN(COALESCE(p.vendor_gstin, '')) AS gstin,
           COUNT(*)::int AS document_count,
           COALESCE(SUM(p.total_amount), 0) AS total_billed,
           COALESCE(SUM(p.amount_paid), 0) AS total_paid,
           GREATEST(COALESCE(SUM(p.total_amount), 0) - COALESCE(SUM(p.amount_paid), 0), 0) AS outstanding,
           to_char(MAX(p.purchase_date), 'YYYY-MM-DD') AS last_date
      FROM purchases p
     WHERE p.user_id = $1${range}${searchSql}
     GROUP BY ${VENDOR_KEY}
     ORDER BY COALESCE(SUM(p.total_amount), 0) DESC, MIN(btrim(p.vendor_name)) ASC
     LIMIT ${PARTY_PAGE_MAX}`, params);

  res.json({ parties: rows });
}));

// The vendor a history request is about. An id is matched as an id; a name
// is matched as a name, which deliberately also picks up rows that carry
// the same vendor_name but no vendor_id -- those are the same vendor to
// anyone reading the page, and leaving them out would show a total smaller
// than the vendor list already showed for that party.
function vendorFilter(params, req) {
  const vendorId = String(req.query.vendor_id || '').trim();
  const vendorName = String(req.query.vendor_name || '').trim();
  if (vendorId) {
    if (!UUID_RE.test(vendorId)) throw bad('vendor_id must be a UUID.');
    params.push(vendorId);
    return ` AND p.vendor_id = $${params.length}::uuid`;
  }
  if (vendorName) {
    params.push(vendorName.toLowerCase());
    return ` AND lower(btrim(p.vendor_name)) = $${params.length}`;
  }
  throw bad('Give vendor_id or vendor_name.');
}

// GET /api/reports/party/purchases?vendor_id=|vendor_name=&from=&to=&page=&size=
//
// Returns three things, and the separation matters: `summary` is computed
// over DISTINCT purchase headers for the WHOLE range (rule 1 -- so freight
// is inside it and the page total does not change as you turn pages),
// `rows` is one record per product line for the current page only, and
// `ledger` is what the payments table independently says was paid.
router.get('/party/purchases', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const { page, size } = pageParams(req.query);

  const params = [req.userId];
  const party = vendorFilter(params, req);
  const range = rangeClause(params, from, to, 'p.purchase_date');
  const where = `WHERE p.user_id = $1${party}${range}`;

  // Headers only. No join to purchase_items anywhere in this query: a
  // purchase with three lines must count once and contribute its own
  // total_amount once.
  const summarySql = `
    SELECT COUNT(*)::int AS document_count,
           COALESCE(SUM(p.total_amount), 0) AS total_billed,
           COALESCE(SUM(p.amount_paid), 0) AS total_paid,
           GREATEST(COALESCE(SUM(p.total_amount), 0) - COALESCE(SUM(p.amount_paid), 0), 0) AS outstanding,
           COALESCE(SUM(p.taxable_amount), 0) AS total_taxable,
           COALESCE(SUM(p.gst_amount), 0) AS total_gst,
           COALESCE(SUM(COALESCE(p.transport_charge, 0)), 0) AS total_transport_charge,
           COALESCE(SUM(COALESCE(p.transport_gst_amount, 0)), 0) AS total_transport_gst,
           to_char(MIN(p.purchase_date), 'YYYY-MM-DD') AS first_date,
           to_char(MAX(p.purchase_date), 'YYYY-MM-DD') AS last_date
      FROM purchases p
     ${where}`;

  // Rule 4: the ledger's own figure, scoped to exactly the same purchases.
  const ledgerSql = `
    SELECT COALESCE(SUM(pay.amount) FILTER (WHERE ${countsAsPaid('pay')}), 0) AS ledger_paid,
           COUNT(pay.id) FILTER (WHERE ${countsAsPaid('pay')})::int AS payment_count
      FROM payments pay
     WHERE pay.user_id = $1
       AND pay.invoice_type = 'purchase'
       AND pay.invoice_id IN (SELECT p.id FROM purchases p ${where})`;

  // LEFT JOIN, not JOIN: a purchase saved with no line items still has to
  // appear in its vendor's history. An inner join would hide the document
  // completely while its money stayed in the summary above, so the two
  // would disagree for no visible reason.
  const countSql = `
    SELECT COUNT(*)::int AS line_count
      FROM purchases p
      LEFT JOIN purchase_items pi ON pi.purchase_id = p.id AND pi.user_id = $1
     ${where}`;

  const rowsParams = params.slice();
  rowsParams.push(size, (page - 1) * size);
  const rowsSql = `
    SELECT p.id AS document_id,
           p.purchase_number AS document_number,
           to_char(p.purchase_date, 'YYYY-MM-DD') AS document_date,
           p.vendor_name AS party_name,
           p.total_amount AS document_total,
           p.amount_paid AS document_paid,
           p.payment_status,
           COALESCE(p.transport_charge, 0) AS transport_charge,
           COALESCE(p.transport_gst_amount, 0) AS transport_gst_amount,
           pi.id AS line_id,
           pi.product_name, pi.hsn_code, pi.unit,
           pi.quantity, pi.rate, pi.gst_percentage,
           pi.taxable_value, pi.gst_amount,
           pi.total_amount AS line_total
      FROM purchases p
      LEFT JOIN purchase_items pi ON pi.purchase_id = p.id AND pi.user_id = $1
     ${where}
     ORDER BY p.purchase_date DESC, p.created_at DESC, p.purchase_number DESC,
              pi.sort_order ASC NULLS LAST, pi.created_at ASC, pi.id ASC
     LIMIT $${rowsParams.length - 1} OFFSET $${rowsParams.length}`;

  const [summary, ledger, counted, listed] = await Promise.all([
    pool.query(summarySql, params),
    pool.query(ledgerSql, params),
    pool.query(countSql, params),
    pool.query(rowsSql, rowsParams)
  ]);

  res.json(partyHistoryPayload({
    module: 'purchase', page, size,
    summary: summary.rows[0], ledger: ledger.rows[0],
    lineCount: counted.rows[0].line_count, rows: listed.rows
  }));
}));

// The two invoice tables are what makes an invoice B2B or B2C -- there is
// no classification formula here that could disagree with the rest of the
// app, only the table the row already lives in. type_key travels with
// every row because invoice_items needs it (rule 2).
const INVOICE_HEADER_COLUMNS = `
      id, invoice_number, invoice_date, customer_name, phone,
      total_amount, amount_paid, payment_status, taxable_amount, gst_amount,
      transport_charge, transport_gst_amount, created_at`;

function invoiceUnion(where) {
  return `
      SELECT 'b2b'::text AS type_key, ${INVOICE_HEADER_COLUMNS}
        FROM b2b_invoices ${where}
      UNION ALL
      SELECT 'b2c'::text AS type_key, ${INVOICE_HEADER_COLUMNS}
        FROM b2c_invoices ${where}`;
}

// A customer is name + phone, because there is no customer_id to use.
// Both halves are normalised so " Ravi " and "ravi" are one party.
const CUSTOMER_NAME_KEY = `lower(btrim(COALESCE(customer_name, '')))`;
const CUSTOMER_PHONE_KEY = `btrim(COALESCE(phone, ''))`;

// Default (2), as approved: a B2C row with no name is not a party and is
// left out of the grouping -- but one that recorded a phone number is
// still findable by that number, so the money is not simply lost from the
// page. A row with neither is genuinely anonymous and cannot be grouped.
const CUSTOMER_NAMED = `(btrim(COALESCE(customer_name, '')) <> '' OR btrim(COALESCE(phone, '')) <> '')`;

// GET /api/reports/party/customers?search=&from=&to=
router.get('/party/customers', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const search = String(req.query.search || '').trim();

  const params = [req.userId];
  const range = rangeClause(params, from, to, 'invoice_date');
  let searchSql = '';
  if (search) {
    const ph = likeParam(params, search);
    searchSql = ` AND (lower(COALESCE(customer_name, '')) LIKE ${ph}`
      + ` OR lower(COALESCE(phone, '')) LIKE ${ph})`;
  }
  const where = `WHERE user_id = $1 AND ${CUSTOMER_NAMED}${range}${searchSql}`;

  const { rows } = await pool.query(`
    WITH inv AS (${invoiceUnion(where)})
    SELECT ${CUSTOMER_NAME_KEY} AS name_key,
           ${CUSTOMER_PHONE_KEY} AS phone,
           MIN(btrim(COALESCE(customer_name, ''))) AS customer_name,
           COUNT(*)::int AS document_count,
           COUNT(*) FILTER (WHERE type_key = 'b2b')::int AS b2b_count,
           COUNT(*) FILTER (WHERE type_key = 'b2c')::int AS b2c_count,
           COALESCE(SUM(total_amount), 0) AS total_billed,
           COALESCE(SUM(amount_paid), 0) AS total_paid,
           GREATEST(COALESCE(SUM(total_amount), 0) - COALESCE(SUM(amount_paid), 0), 0) AS outstanding,
           to_char(MAX(invoice_date), 'YYYY-MM-DD') AS last_date,
           -- How many DIFFERENT phone numbers this same name was billed
           -- under. Greater than one means the page is about to show what
           -- may be one customer as several parties, and with no
           -- customer_id in either invoice table there is no way to know
           -- which. Reported so the UI can say so rather than silently
           -- merge them or silently split them.
           COUNT(*) OVER (PARTITION BY ${CUSTOMER_NAME_KEY})::int AS same_name_groups
      FROM inv
     GROUP BY ${CUSTOMER_NAME_KEY}, ${CUSTOMER_PHONE_KEY}
     ORDER BY COALESCE(SUM(total_amount), 0) DESC, MIN(btrim(COALESCE(customer_name, ''))) ASC
     LIMIT ${PARTY_PAGE_MAX}`, params);

  res.json({ parties: rows });
}));

// GET /api/reports/party/sales?name=&phone=&from=&to=&page=&size=
//
// Same three-part shape as /party/purchases, across both invoice tables.
router.get('/party/sales', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const { page, size } = pageParams(req.query);

  // PRESENT and EMPTY are different questions, and conflating them was a
  // bug. "This name, billed with no phone number" is a real party, and it
  // is NOT the same party as the same name billed WITH a number -- those
  // are two groups in /party/customers, because there is no customer_id to
  // tell them apart. Branching on truthiness made an empty phone mean "any
  // phone", so opening the blank-phone group returned every invoice under
  // that name and the detail panel contradicted the row that was clicked.
  //
  // So an absent parameter means "do not filter on this half", and one that
  // is present but empty means "this half of the identity is blank" --
  // which the normalised keys match, because both COALESCE a NULL to ''.
  const hasName = req.query.name !== undefined;
  const hasPhone = req.query.phone !== undefined;
  const name = String(req.query.name == null ? '' : req.query.name).trim();
  const phone = String(req.query.phone == null ? '' : req.query.phone).trim();
  if (!hasName && !hasPhone) throw bad('Give name or phone.');
  // Both present and both blank asks for the anonymous bucket, which is not
  // a party at all (see CUSTOMER_NAMED) and could only ever be empty.
  if (!name && !phone) throw bad('Give a name or a phone number to identify the customer.');

  const params = [req.userId];
  let party = '';
  if (hasName) { params.push(name.toLowerCase()); party += ` AND ${CUSTOMER_NAME_KEY} = $${params.length}`; }
  if (hasPhone) { params.push(phone); party += ` AND ${CUSTOMER_PHONE_KEY} = $${params.length}`; }
  const range = rangeClause(params, from, to, 'invoice_date');
  const where = `WHERE user_id = $1 AND ${CUSTOMER_NAMED}${party}${range}`;
  const union = invoiceUnion(where);

  const summarySql = `
    WITH inv AS (${union})
    SELECT COUNT(*)::int AS document_count,
           COALESCE(SUM(total_amount), 0) AS total_billed,
           COALESCE(SUM(amount_paid), 0) AS total_paid,
           GREATEST(COALESCE(SUM(total_amount), 0) - COALESCE(SUM(amount_paid), 0), 0) AS outstanding,
           COALESCE(SUM(taxable_amount), 0) AS total_taxable,
           COALESCE(SUM(gst_amount), 0) AS total_gst,
           COALESCE(SUM(COALESCE(transport_charge, 0)), 0) AS total_transport_charge,
           COALESCE(SUM(COALESCE(transport_gst_amount, 0)), 0) AS total_transport_gst,
           to_char(MIN(invoice_date), 'YYYY-MM-DD') AS first_date,
           to_char(MAX(invoice_date), 'YYYY-MM-DD') AS last_date
      FROM inv`;

  // Rule 4 again, and rule 2 applies to payments too: the ledger row is
  // matched on invoice_type as well as invoice_id, because a b2b and a b2c
  // invoice could otherwise share an id's payments.
  const ledgerSql = `
    WITH inv AS (${union})
    SELECT COALESCE(SUM(pay.amount) FILTER (WHERE ${countsAsPaid('pay')}), 0) AS ledger_paid,
           COUNT(pay.id) FILTER (WHERE ${countsAsPaid('pay')})::int AS payment_count
      FROM payments pay
      JOIN inv ON pay.invoice_id = inv.id AND pay.invoice_type = inv.type_key
     WHERE pay.user_id = $1`;

  const countSql = `
    WITH inv AS (${union})
    SELECT COUNT(*)::int AS line_count
      FROM inv
      LEFT JOIN invoice_items it
        ON it.invoice_id = inv.id AND it.invoice_type = inv.type_key AND it.user_id = $1`;

  const rowsParams = params.slice();
  rowsParams.push(size, (page - 1) * size);
  const rowsSql = `
    WITH inv AS (${union})
    SELECT inv.id AS document_id,
           inv.type_key AS document_kind,
           COALESCE(inv.invoice_number, 'B2C-' || upper(left(inv.id::text, 8))) AS document_number,
           to_char(inv.invoice_date, 'YYYY-MM-DD') AS document_date,
           COALESCE(NULLIF(btrim(COALESCE(inv.customer_name, '')), ''), 'Walk-in Customer (B2C)') AS party_name,
           inv.total_amount AS document_total,
           inv.amount_paid AS document_paid,
           inv.payment_status,
           COALESCE(inv.transport_charge, 0) AS transport_charge,
           COALESCE(inv.transport_gst_amount, 0) AS transport_gst_amount,
           it.id AS line_id,
           it.product_name, it.hsn_code, it.unit,
           it.quantity, it.rate, it.gst_percentage,
           it.taxable_value, it.gst_amount,
           it.total_amount AS line_total
      FROM inv
      LEFT JOIN invoice_items it
        ON it.invoice_id = inv.id AND it.invoice_type = inv.type_key AND it.user_id = $1
     ORDER BY inv.invoice_date DESC, inv.created_at DESC, inv.invoice_number DESC,
              it.sort_order ASC NULLS LAST, it.created_at ASC, it.id ASC
     LIMIT $${rowsParams.length - 1} OFFSET $${rowsParams.length}`;

  const [summary, ledger, counted, listed] = await Promise.all([
    pool.query(summarySql, params),
    pool.query(ledgerSql, params),
    pool.query(countSql, params),
    pool.query(rowsSql, rowsParams)
  ]);

  res.json(partyHistoryPayload({
    module: 'sales', page, size,
    summary: summary.rows[0], ledger: ledger.rows[0],
    lineCount: counted.rows[0].line_count, rows: listed.rows
  }));
}));

// One response shape for both modules, so the page renders either with the
// same code. paid_matches_ledger is computed here, in paise, rather than
// left to the browser to compare two floating point strings.
function partyHistoryPayload({ module, page, size, summary, ledger, lineCount, rows }) {
  const headerPaid = Math.round((parseFloat(summary.total_paid) || 0) * 100);
  const ledgerPaid = Math.round((parseFloat(ledger.ledger_paid) || 0) * 100);
  return {
    module,
    summary,
    ledger: {
      ledger_paid: ledger.ledger_paid,
      payment_count: ledger.payment_count,
      // Equal by invariant: payments.js recomputes the header from the
      // ledger inside the same transaction as the ledger write. Reported
      // so the page can prove it instead of trusting it.
      paid_matches_ledger: headerPaid === ledgerPaid,
      difference_paise: headerPaid - ledgerPaid
    },
    page: {
      page, size,
      line_count: lineCount,
      page_count: Math.max(1, Math.ceil(lineCount / size))
    },
    rows
  };
}

// GET /api/reports/party/trend?mode=vendor|customer&grain=month|year&from=&to=&top=
//
// Buckets and a ranking, both from document headers. The bucket label is
// produced by to_char in SQL (rule 3): a month bucket computed in JS from
// a serialised DATE moves every first-of-the-month invoice into the month
// before it.
router.get('/party/trend', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const mode = String(req.query.mode || 'vendor').toLowerCase();
  if (!TREND_MODES.has(mode)) throw bad('mode must be vendor or customer.');
  const grain = String(req.query.grain || 'month').toLowerCase();
  if (!TREND_GRAINS.has(grain)) throw bad('grain must be month or year.');
  const topRaw = parseInt(req.query.top, 10) || PARTY_TOP_DEFAULT;
  const top = Math.min(PARTY_TOP_MAX, Math.max(1, topRaw));

  // Chosen by code from a validated enum. Never built from caller text.
  const fmt = grain === 'year' ? 'YYYY' : 'YYYY-MM';

  const params = [req.userId];
  let source;
  let partyKey;
  let partyName;
  if (mode === 'vendor') {
    const range = rangeClause(params, from, to, 'purchase_date');
    partyKey = `COALESCE(vendor_id::text, 'name:' || lower(btrim(vendor_name)))`;
    partyName = `MIN(btrim(vendor_name))`;
    source = `
      SELECT purchase_date AS d, total_amount, amount_paid,
             vendor_id, vendor_name
        FROM purchases
       WHERE user_id = $1${range}`;
  } else {
    const range = rangeClause(params, from, to, 'invoice_date');
    partyKey = `${CUSTOMER_NAME_KEY} || '|' || ${CUSTOMER_PHONE_KEY}`;
    partyName = `MIN(NULLIF(btrim(COALESCE(customer_name, '')), ''))`;
    const where = `WHERE user_id = $1 AND ${CUSTOMER_NAMED}${range}`;
    source = `
      SELECT invoice_date AS d, total_amount, amount_paid,
             customer_name, phone
        FROM b2b_invoices ${where}
      UNION ALL
      SELECT invoice_date AS d, total_amount, amount_paid,
             customer_name, phone
        FROM b2c_invoices ${where}`;
  }

  const bucketSql = `
    WITH src AS (${source})
    SELECT to_char(d, '${fmt}') AS period,
           COUNT(*)::int AS document_count,
           COALESCE(SUM(total_amount), 0) AS total_billed,
           COALESCE(SUM(amount_paid), 0) AS total_paid
      FROM src
     GROUP BY to_char(d, '${fmt}')
     ORDER BY period ASC`;

  const topSql = `
    WITH src AS (${source})
    SELECT ${partyKey} AS party_key,
           ${partyName} AS party_name,
           COUNT(*)::int AS document_count,
           COALESCE(SUM(total_amount), 0) AS total_billed,
           COALESCE(SUM(amount_paid), 0) AS total_paid
      FROM src
     GROUP BY ${partyKey}
     ORDER BY COALESCE(SUM(total_amount), 0) DESC, ${partyName} ASC
     LIMIT ${top}`;

  const [buckets, ranked] = await Promise.all([
    pool.query(bucketSql, params),
    pool.query(topSql, params)
  ]);

  res.json({
    mode, grain, top,
    buckets: buckets.rows,
    leaders: ranked.rows,
    totals: {
      document_count: buckets.rows.reduce((s, b) => s + b.document_count, 0),
      total_billed: buckets.rows.reduce((s, b) => s + (parseFloat(b.total_billed) || 0), 0).toFixed(2),
      total_paid: buckets.rows.reduce((s, b) => s + (parseFloat(b.total_paid) || 0), 0).toFixed(2)
    }
  });
}));

// ── POST /api/reports/workbook ───────────────────────────────────────
//
// Writes an .xlsx and streams it back. The caller sends the rows it has
// already built; this route decides nothing about their content and reads
// no data of its own, so no sheet's figures can change by passing through
// here. It exists because two things a finished workbook needs — a bold
// header row and a frozen first row — are Pro-only in the SheetJS build the
// browser loads, and ExcelJS (already a dependency here) writes both.
//
// Rows arrive as arrays aligned to `headers`, which is both compact and
// unambiguous about column order.
function badBody(message) {
  const e = new Error(message);
  e.status = 400; e.expose = true;
  return e;
}

// A YYYY-MM-DD string becomes a real Excel date. Built at UTC midnight and
// paired with a display format: constructing it from local parts would put
// the cell an hour either side of midnight and, in some zones, on the day
// before. The API sends these as plain date strings for exactly that reason.
function excelDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
}

router.post('/workbook', express.json({ limit: WORKBOOK_BODY_LIMIT }),
  asyncRoute(async (req, res) => {
    const { filename, sheets } = req.body || {};
    if (!Array.isArray(sheets) || !sheets.length) throw badBody('A workbook needs at least one sheet.');
    if (sheets.length > MAX_SHEETS) throw badBody(`A workbook cannot have more than ${MAX_SHEETS} sheets.`);

    // Excel's own rules for a sheet name, applied here so a bad name fails
    // as a clear 400 rather than a corrupt file.
    const safeName = (n, i) => {
      const name = String(n == null ? '' : n).trim();
      if (!name) throw badBody(`Sheet ${i + 1} has no name.`);
      if (name.length > 31) throw badBody(`Sheet name "${name}" is longer than Excel allows.`);
      if (/[*?:\\/\[\]]/.test(name)) throw badBody(`Sheet name "${name}" uses a character Excel forbids.`);
      return name;
    };

    const wb = new ExcelJS.Workbook();
    wb.created = new Date();

    sheets.forEach((sheet, i) => {
      const name = safeName(sheet && sheet.name, i);
      const headers = Array.isArray(sheet.headers) ? sheet.headers.map(h => String(h == null ? '' : h)) : [];
      const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
      if (!headers.length) throw badBody(`Sheet "${name}" has no header row.`);
      if (rows.length > MAX_SHEET_ROWS) throw badBody(`Sheet "${name}" has too many rows.`);

      const ws = wb.addWorksheet(name);
      // Keys are positional: a header like "GST %" or "HSN/SAC" is a label,
      // not an identifier, and must reach the sheet exactly as given.
      ws.columns = headers.map((h, c) => ({
        header: h,
        key: 'c' + c,
        width: (sheet.widths && sheet.widths[c] && sheet.widths[c].wch) || Math.min(Math.max(h.length + 2, 10), 40)
      }));

      const dateCols = new Set((Array.isArray(sheet.dateColumns) ? sheet.dateColumns : [])
        .map(h => headers.indexOf(h)).filter(idx => idx >= 0));

      // How a column should DISPLAY, by header name. It never changes a
      // value or its type — a money column still has to arrive as a JSON
      // number to be one here. This exists so 1700 can read as "1700.00"
      // while staying a number Excel can sum, which a string "1700.00"
      // never is.
      //
      // Only applied to cells that really are numbers or dates: a format
      // on a text cell is meaningless, and silently formatting one would
      // hide the fact that a value arrived as text when it should not have.
      const fmts = (sheet.numberFormats && typeof sheet.numberFormats === 'object'
        && !Array.isArray(sheet.numberFormats)) ? sheet.numberFormats : {};
      const fmtByCol = new Map();
      headers.forEach((h, c) => {
        if (!Object.prototype.hasOwnProperty.call(fmts, h)) return;
        const f = String(fmts[h]);
        if (!f || f.length > 40) throw badBody(`Sheet "${name}" has an unusable number format for "${h}".`);
        fmtByCol.set(c, f);
      });

      for (const row of rows) {
        const values = Array.isArray(row) ? row : [];
        const added = ws.addRow(headers.map((_, c) => {
          const v = values[c];
          if (dateCols.has(c)) return excelDate(v) || (v == null ? null : v);
          return v === undefined ? null : v;
        }));
        // Numbers and strings keep the type JSON gave them; only the date
        // columns need telling how to render.
        for (const c of dateCols) {
          const cell = added.getCell(c + 1);
          if (cell.value instanceof Date) cell.numFmt = fmtByCol.get(c) || 'dd-mm-yyyy';
        }
        for (const [c, f] of fmtByCol) {
          if (dateCols.has(c)) continue;            // already given its format above
          const cell = added.getCell(c + 1);
          if (typeof cell.value === 'number') cell.numFmt = f;
        }
      }

      // The two things this route exists for.
      ws.getRow(1).font = { bold: true };
      ws.views = [{ state: 'frozen', ySplit: 1 }];

      if (sheet.autofilter && rows.length) {
        ws.autoFilter = {
          from: { row: 1, column: 1 },
          to: { row: rows.length + 1, column: headers.length }
        };
      }
    });

    const buffer = await wb.xlsx.writeBuffer();
    const base = String(filename || 'report').replace(/[^A-Za-z0-9_-]/g, '') || 'report';
    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
    res.send(Buffer.from(buffer));
  }));

// ══════════════════════════════════════════════════════════════════════
//  Cheque calendar
// ══════════════════════════════════════════════════════════════════════
//
// Every cheque, in or out, by the date it is dated for — which is the date
// it can be presented, and so the date the money is expected to move. NOT
// payment_date, which is when it was handed over; a post-dated cheque is
// precisely the case where those two differ, and it is the whole reason
// this view exists.
//
// Direction is derived from the document, not stored: a cheque against a
// sales invoice is money coming IN, one against a purchase or a purchase
// order is money going OUT. Both matter on the same calendar, because the
// question it answers — "is there enough in that account on the 14th?" —
// cannot be answered from one side alone.
//
// Only cheques recorded since cheque tracking shipped have a cheque_date,
// so only those can be placed on a calendar. An older cheque row has NULL
// there and is deliberately left off rather than guessed onto payment_date:
// inventing a presentation date it never had would make the calendar lie.
const CHEQUE_SOURCES = [
  { kind: 'b2b',            table: 'b2b_invoices',    number: 'invoice_number',  party: 'customer_name', dir: 'in'  },
  { kind: 'b2c',            table: 'b2c_invoices',    number: 'invoice_number',  party: 'customer_name', dir: 'in'  },
  { kind: 'purchase',       table: 'purchases',       number: 'purchase_number', party: 'vendor_name',   dir: 'out' },
  { kind: 'purchase_order', table: 'purchase_orders', number: 'document_number', party: 'vendor_name',   dir: 'out' }
];

router.get('/cheques', asyncRoute(async (req, res) => {
  const { from, to } = partyRange(req);
  const params = [req.userId];
  const range = rangeClause(params, from, to, 'pm.cheque_date');

  // One branch per document type so each can name its own number and party
  // columns. The join is on BOTH id and type: invoice_id is not unique
  // across tables, and joining on id alone would attach a purchase's
  // cheque to a same-id invoice.
  const branches = CHEQUE_SOURCES.map((srcDef) => `
    SELECT pm.id, pm.amount, pm.payment_date, pm.cheque_number, pm.cheque_date,
           COALESCE(pm.cheque_status, 'cleared') AS cheque_status,
           pm.cheque_status_at, pm.bank_account_id, pm.reference_number,
           pm.invoice_id, '${srcDef.kind}' AS invoice_type, '${srcDef.dir}' AS direction,
           d.${srcDef.number} AS document_number, d.${srcDef.party} AS party_name
      FROM payments pm
      JOIN ${srcDef.table} d ON d.id = pm.invoice_id AND d.user_id = pm.user_id
     WHERE pm.user_id = $1 AND pm.method = 'cheque'
       AND pm.invoice_type = '${srcDef.kind}'
       AND pm.cheque_date IS NOT NULL${range}`).join('\n    UNION ALL');

  const sql = `
    WITH chq AS (${branches})
    SELECT chq.*, ba.nickname AS bank_nickname, ba.bank_name
      FROM chq
      LEFT JOIN bank_accounts ba ON ba.id = chq.bank_account_id
     ORDER BY chq.cheque_date, chq.document_number`;

  const { rows } = await pool.query(sql, params);

  // Totals the calendar header shows, computed here so the page cannot
  // arrive at a different answer from the same rows. A bounced cheque is
  // counted in its own bucket and in neither of the other two: it is not
  // money and it is not expected either.
  const bucket = () => ({ in: 0, out: 0, count: 0 });
  const totals = { pending: bucket(), cleared: bucket(), bounced: bucket() };
  rows.forEach((r) => {
    const t = totals[r.cheque_status];
    if (!t) return;
    t[r.direction] += Number(r.amount) || 0;
    t.count += 1;
  });

  res.json({ from, to, cheques: rows, totals });
}));

module.exports = router;
