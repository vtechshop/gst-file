// Generic CRUD router factory — serves every table whose query needs are
// covered by the confirmed frontend surface (eq/gte/lte filters AND-ed
// together, single-field order, optional column projection): profiles,
// customers, cdn_notes, products, import_mappings, payments,
// b2b_invoices, b2c_invoices, b2b_hsn, b2c_hsn, invoice_items.
//
// Response bodies are plain REST (array for list, single object for
// insert, array of updated rows for patch) — NOT pre-shaped into
// Supabase's {data,error} envelope. That shaping (including turning an
// empty single-row select into the {data:null, error:{code:'PGRST116'}}
// shape callers check for) is js/apiClient.js's job on the client side,
// since it's a client-abstraction detail, not something a REST backend
// should need to know about.
//
// Every request is scoped to req.userId (from the verified JWT) via
// `ownerColumn` — never from anything the client sends — so one user
// can never read, write, or delete another user's rows. Column names
// used in filters/select/order/patch are always checked against the
// per-table `columns` allow-list before being interpolated into SQL
// (values are always parameterized; only identifiers can't be, hence
// the whitelist).
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');
const { tableHasAuthorColumn } = require('../db/schema-probe');
const {
  validateCustomerPayload, validateProductPayload, validateProfilePayload, makeDistrictValidator
} = require('../utils/validation');

// The author column every tenant table now carries (see
// migration_employee_accounts.sql). Three tables in this registry are not
// author-scoped, and all three are read rather than raised:
//
//   * `profiles` describes the account itself, so there is no separate
//     author to record.
//   * `bank_accounts` is a company list that payments CHOOSE FROM. An
//     Admin maintains it; nobody else writes to it, so there is no author
//     worth storing - and author scoping would be actively wrong here.
//     An employee at the default 'own' record scope would match no row
//     (every account was created by the Admin), so the account picker
//     would come back empty and a bank transfer would be unrecordable by
//     exactly the employees who were granted Payments. Scope answers
//     "which documents did I raise"; it is not a question about a lookup.
//   * `asset_categories` is the same kind of list, for the same reason.
//     An Admin maintains it because a category carries an Income Tax
//     depreciation block and rate; every employee granted the Asset
//     Register chooses from it. Author-scoped, the category picker would
//     be empty for exactly the employees who are meant to file assets.
//
// For the first two, naming a table here also keeps `created_by` out of
// its SELECT list, which is what they need: the column does not exist on
// them. asset_categories DOES carry one - its audit trail records who
// added a category - and it is simply not read back through this router.
const AUTHOR_COLUMN = 'created_by';
const UNAUTHORED_TABLES = new Set(['profiles', 'bank_accounts', 'asset_categories']);
const hasAuthor = (table) => !UNAUTHORED_TABLES.has(table);

// Whose data is this request operating in?
//
// req.accountOwnerId is set by middleware/access.js: the Admin themselves,
// or an employee's employer. The fallback to req.userId keeps this correct
// for any path where loadAccount has not run - the two are the same value
// for an Admin, so the fallback never widens access, it only avoids an
// undefined slipping into a WHERE clause.
const ownerIdOf = (req) => req.accountOwnerId || req.userId;

function buildWhere(query, ownerColumn, userId, columns) {
  const clauses = [`${ownerColumn} = $1`];
  const params = [userId];
  for (const key of Object.keys(query)) {
    let field, op;
    if (key.startsWith('eq_')) { field = key.slice(3); op = '='; }
    else if (key.startsWith('gte_')) { field = key.slice(4); op = '>='; }
    else if (key.startsWith('lte_')) { field = key.slice(4); op = '<='; }
    // `in_<column>=id1,id2,id3` — lets a caller scope a table with no
    // date column of its own (e.g. invoice_items, keyed to a parent
    // invoice's id rather than carrying its own date) down to a
    // specific set of parent rows, instead of either fetching that
    // table's entire history for the user (unbounded — the GSTR-1
    // exporter used to do exactly this) or issuing one request per id
    // (real N+1). Every value is still bound as its own parameter, same
    // as eq_/gte_/lte_ — never string-concatenated.
    else if (key.startsWith('in_')) { field = key.slice(3); op = 'IN'; }
    else continue;
    if (!columns.includes(field)) continue; // unknown/unsafe column — silently ignored, never interpolated
    if (op === 'IN') {
      const values = String(query[key]).split(',').map(v => v.trim()).filter(Boolean);
      if (!values.length) continue;
      const placeholders = values.map(v => { params.push(v); return `$${params.length}`; });
      clauses.push(`${field} IN (${placeholders.join(',')})`);
    } else {
      params.push(query[key]);
      clauses.push(`${field} ${op} $${params.length}`);
    }
  }
  return { where: 'WHERE ' + clauses.join(' AND '), params };
}

function buildOrder(orderParam, columns) {
  if (!orderParam) return '';
  const [field, dir] = String(orderParam).split('.');
  if (!columns.includes(field)) return '';
  return `ORDER BY ${field} ${dir === 'desc' ? 'DESC' : 'ASC'}`;
}

function buildSelect(selectParam, columns) {
  if (!selectParam) return '*';
  const requested = String(selectParam).split(',').map(s => s.trim()).filter(c => columns.includes(c));
  return requested.length ? requested.join(',') : '*';
}

// LIMIT/OFFSET so a list page can fetch the rows it displays instead of
// the whole table. Both are clamped: a caller cannot ask for a million
// rows, and a nonsense value falls back to no limit rather than erroring.
const MAX_PAGE_ROWS = 500;
function buildLimit(limitParam, offsetParam) {
  const parts = [];
  const params = [];
  const limit = parseInt(limitParam, 10);
  if (Number.isFinite(limit) && limit > 0) {
    parts.push(`LIMIT ${Math.min(limit, MAX_PAGE_ROWS)}`);
    const offset = parseInt(offsetParam, 10);
    if (Number.isFinite(offset) && offset > 0) parts.push(`OFFSET ${offset}`);
  }
  return parts.join(' ');
}

// A paginated table still needs figures for the whole filtered set — a
// row count for the pager and, for the money tables, a column total for
// the footer. Computing them in Postgres keeps that O(1) over the wire
// instead of shipping every row just to add it up in the browser.
//
// Returned as headers so the body stays a plain array and every existing
// caller is unaffected. `sum` is checked against the table's column
// allow-list, exactly like select/order/filters.
async function attachAggregates(res, req, table, where, params, columns) {
  const wantCount = req.query.count === 'exact';
  // `sum` takes one column or several: a table footer usually needs a
  // total per money column, and doing them in one pass costs the same
  // as doing one. Unknown names are dropped, same as select/order.
  const sumCols = String(req.query.sum || '')
    .split(',').map(s => s.trim()).filter(c => c && columns.includes(c));
  if (!wantCount && !sumCols.length) return;

  const pieces = [];
  if (wantCount) pieces.push('COUNT(*)::bigint AS total_count');
  sumCols.forEach((c, i) => pieces.push(`COALESCE(SUM(${c}),0)::float8 AS sum_${i}`));
  const { rows } = await pool.query(`SELECT ${pieces.join(', ')} FROM ${table} ${where}`, params);

  const agg = rows[0] || {};
  if (wantCount) res.set('X-Total-Count', String(agg.total_count ?? 0));
  if (sumCols.length) {
    const sums = {};
    sumCols.forEach((c, i) => { sums[c] = agg['sum_' + i] ?? 0; });
    res.set('X-Total-Sums', JSON.stringify(sums));
  }
  // Without this the browser cannot read either header cross-origin.
  res.set('Access-Control-Expose-Headers', 'X-Total-Count, X-Total-Sums');
}

// Runs a table's optional `validate(payload)` hook (see TABLES.customers
// below for the one real user) and throws a 400 with every failure
// reason joined into one message — same { error: { message } } shape
// every other rejection in this app already uses, not a new response
// shape just for this. Applied on both insert and update, with isInsert
// telling the hook which it is — a create must arrive complete, an
// update validates only the fields it actually writes.
function runValidate(validate, body, isInsert) {
  if (!validate) return;
  const result = validate(body, isInsert);
  if (!result.valid) {
    const e = new Error(Object.values(result.errors).join(' '));
    e.status = 400; e.expose = true;
    // The joined sentence stays the message (every existing caller reads
    // that and nothing else). The map travels alongside it so a form can
    // put each complaint under the field it belongs to instead of making
    // the user work out which of three sentences was about which input.
    e.fields = result.errors;
    throw e;
  }
}

// Columns a table exposes for READING but refuses to accept a write for.
//
// Deliberately not done by leaving the column out of `columns`: that list
// also gates SELECT, WHERE and ORDER BY, so dropping a name from it would
// make the value unreadable and unsortable as well as unwritable. A balance
// the UI must display but nothing may poke is exactly the case that
// distinction exists for.
//
// Refuses loudly rather than silently dropping the field: a caller that
// thinks it just set a stock level should be told it did not.
function refuseImmutable(body, immutable, table) {
  if (!immutable || !immutable.length || !body || typeof body !== 'object') return;
  const blocked = immutable.filter(c => Object.prototype.hasOwnProperty.call(body, c));
  if (!blocked.length) return;
  const e = new Error(
    `${blocked.join(', ')} cannot be set directly on ${table}.`
    + (blocked.includes('stock')
      ? ' Stock is a ledger balance — record an opening balance or a stock adjustment instead, so the change is accounted for.'
      : ''));
  e.status = 400; e.expose = true;
  throw e;
}

function makeCrudRouter(table, { columns, immutable, insertable = true, deletable = true, readOnly = false, ownerColumn = 'user_id', validate, beforeWrite }) {
  const authored = hasAuthor(table);
  // created_by is READABLE - "which employee raised this" is the point of
  // recording it - but never writable from a request body: it is excluded
  // from the patch set below and forced from the session on insert.
  const readable = authored ? columns.concat([AUTHOR_COLUMN]) : columns;

  // An employee limited to their own records only ever sees rows they
  // created. Applied as an extra WHERE clause on top of the ownership one,
  // never instead of it, so a narrower scope can never widen the tenant.
  //
  // A row created before employees existed has created_by NULL and is
  // therefore invisible at 'own' scope. That is deliberate: it has no
  // author to match, and showing it to whoever happens to be asking would
  // be guessing. An Admin sees everything, as always.
  const scopeOf = (req, params) => {
    if (!authored || req.isAdmin || req.recordScope !== 'own') return '';
    params.push(req.userId);
    return ` AND ${AUTHOR_COLUMN} = $${params.length}`;
  };
  const router = express.Router();
  router.use(requireAuth);

  // A readOnly table is written only by the endpoint that owns it, in the
  // same transaction as the change it records. An audit log the browser
  // can edit or delete is not an audit log, so the generic write paths
  // are closed rather than merely unused.
  const refuseWrite = () => {
    const e = new Error(`${table} is a read-only record and cannot be changed here.`);
    e.status = 405; e.expose = true; throw e;
  };

  router.get('/', asyncRoute(async (req, res) => {
    const { where: ownWhere, params } = buildWhere(req.query, ownerColumn, ownerIdOf(req), readable);
    const where = ownWhere + scopeOf(req, params);
    const orderClause = buildOrder(req.query.order, readable);
    const selectCols = buildSelect(req.query.select, readable);
    const limitClause = buildLimit(req.query.limit, req.query.offset);
    // The page of rows and the aggregates over the whole filtered set are
    // independent, so they go together rather than one after the other.
    const [{ rows }] = await Promise.all([
      pool.query(`SELECT ${selectCols} FROM ${table} ${where} ${orderClause} ${limitClause}`, params),
      attachAggregates(res, req, table, where, params, columns)
    ]);
    res.json(rows);
  }));

  router.post('/', asyncRoute(async (req, res) => {
    if (readOnly) refuseWrite();
    if (!insertable) { const e = new Error(`${table} does not accept direct inserts.`); e.status = 405; e.expose = true; throw e; }
    refuseImmutable(req.body, immutable, table);
    runValidate(validate, req.body, true);
    // Ownership is always forced from the JWT, never trusted from the
    // body — this also correctly handles `profiles`, where ownerColumn
    // is `id` itself: whatever `id` the client sent gets overwritten
    // with req.userId, which is the only value that could ever be valid.
    // Ownership is forced from the session, and so is authorship: whatever
    // the body claims for either is overwritten. An employee cannot post a
    // row into someone else's account, and cannot attribute their own work
    // to a colleague.
    const payload = { ...req.body, [ownerColumn]: ownerIdOf(req) };
    const cols = Object.keys(payload).filter(c => columns.includes(c));
    // Authorship is recorded only where there is a column to record it in.
    // created_by arrives with migration_employee_accounts.sql, and naming
    // it before that ran made every create answer 500 - the row is simply
    // written without an author, which is what every existing row already
    // looks like. Ownership is unaffected: user_id is the original schema
    // and is still forced from the session.
    if (authored && await tableHasAuthorColumn(table)) {
      payload[AUTHOR_COLUMN] = req.actorUserId || req.userId;
      cols.push(AUTHOR_COLUMN);
    }
    if (!cols.length) { const e = new Error('No valid fields to insert.'); e.status = 400; e.expose = true; throw e; }
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
    const values = cols.map(c => payload[c]);
    const { rows } = await pool.query(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders}) RETURNING *`, values
    );
    res.status(201).json(rows[0]);
  }));

  router.patch('/', asyncRoute(async (req, res) => {
    if (readOnly) refuseWrite();
    refuseImmutable(req.body, immutable, table);
    runValidate(validate, req.body, false);
    const { where: ownWhere, params } = buildWhere(req.query, ownerColumn, ownerIdOf(req), readable);
    const where = ownWhere + scopeOf(req, params);
    // A rule that has to look at the DATABASE, not just the payload:
    // runValidate above is synchronous and sees only the body. Optional,
    // and only a table that genuinely needs one declares it.
    if (beforeWrite) await beforeWrite(pool, req.body, { userId: req.userId, where, params });
    const patchCols = Object.keys(req.body).filter(c => columns.includes(c) && c !== ownerColumn && c !== AUTHOR_COLUMN); // ownership and authorship are never reassignable
    if (!patchCols.length) { const e = new Error('No valid fields to update.'); e.status = 400; e.expose = true; throw e; }
    const setClause = patchCols.map((c, i) => `${c} = $${params.length + i + 1}`).join(',');
    const values = [...params, ...patchCols.map(c => req.body[c])];
    const { rows } = await pool.query(`UPDATE ${table} SET ${setClause} ${where} RETURNING *`, values);
    res.json(rows);
  }));

  router.delete('/', asyncRoute(async (req, res) => {
    if (readOnly) refuseWrite();
    // A table whose row anchors live state nothing else holds. `profiles`
    // carries the GSTIN, the registration type, every numbering counter and
    // the logo/seal/signature printed on issued documents: deleting it does
    // not free anything up, it silently un-numbers the business. There is no
    // UI for this today, which is exactly why it was reachable - the generic
    // DELETE exists for every table in the registry whether a page uses it
    // or not.
    //
    // 409 and not 403: classifyApiError() in js/apiClient.js passes a 409
    // message through verbatim, where a 403 goes to the branch that can tear
    // the session down - so a 403 would answer "please sign in again" to a
    // problem that has nothing to do with signing in.
    //
    // Account removal is a separate operation and is deactivation, not
    // deletion; it leaves this row and its settings in place.
    if (!deletable) {
      const e = new Error(
        `${table} cannot be deleted. It holds your GST registration details, `
        + 'document numbering counters and document branding, which issued '
        + 'documents depend on. To stop using the account, deactivate it '
        + 'instead - that keeps these settings.');
      e.status = 409; e.expose = true; e.code = 'profile_delete_blocked';
      throw e;
    }
    const { where: ownWhere, params } = buildWhere(req.query, ownerColumn, ownerIdOf(req), readable);
    const where = ownWhere + scopeOf(req, params);
    const { rowCount } = await pool.query(`DELETE FROM ${table} ${where}`, params);
    res.json({ deletedCount: rowCount });
  }));

  return router;
}

// ── Per-table column allow-lists (must match server/db/schema/schema.sql) ──
const TABLES = {
  profiles: {
    ownerColumn: 'id',
    columns: ['id','name','email','gstin','business_name','phone','address','state','district',
      'bank_name','bank_account_no','bank_ifsc','bank_branch','upi_id',
      'logo_base64','seal_base64','signature_base64','qr_base64','header_color',
      'footer_text','terms_conditions','pan','website',
      'invoice_auto_number','invoice_number_format','invoice_current_sequence',
      'invoice_series_sequences','invoice_series_formats',
      // GST registration details (Phase 2, Module 1)
      'legal_name','trade_name','business_constitution','registration_type',
      'lut_number','lut_expiry','iec_number','default_pos','reverse_charge_default',
      'einvoice_applicable','ewaybill_applicable','financial_year',
      // Document numbering (Phase 2, Module 4B-impl) — kept apart from
      // the invoice counters so invoice numbering is untouched.
      'document_series_sequences','document_series_formats',
      'created_at',
      'hsn_digits_required','aggregate_turnover_band'],
    // Readable, never directly writable: a document counter is only safe to
    // change against the numbers that book has already issued, and this
    // router cannot see them. Lowering it blind would hand an issued number
    // to a second document, so the counter is set through
    // POST /api/documents/:type/number-settings, which takes the profile-row
    // lock and checks the book first. Left in `columns` above so the column
    // still reads normally; the server's own issue path writes it in SQL,
    // inside the transaction that writes the document.
    immutable: ['document_series_sequences'],
    // The row cannot be removed through the generic DELETE - see the handler.
    // GET and PATCH are unaffected: Settings still reads and saves normally.
    deletable: false,
    validate: validateProfilePayload
  },
  customers: {
    columns: ['id','user_id','name','gstin','phone','email','address','state','district',
      // Customer GST category (Phase 2, Module 2)
      'gst_category','pan','country','place_of_supply','shipping_address','shipping_state','shipping_district',
      'created_at','updated_at'],
    validate: validateCustomerPayload
  },
  cdn_notes: {
    columns: ['id','user_id','note_type','note_number','note_date','original_invoice',
      'customer_name','gstin','state','reason','taxable_amount','gst_percentage','supply_type',
      'igst','cgst','sgst','gst_amount','total_amount',
      'created_at','updated_at',
      'cess_amount','original_invoice_date','original_period','original_note_number','original_note_date',
      'supply_nature','original_invoice_id','original_invoice_table',
      'differential_65','reverse_charge','ecom_gstin'],
    // The invoice a note was issued against is linked only by
    // /api/cdn_notes/save-with-items, from an invoice it has verified is this
    // tenant's and this customer's. Readable, never directly writable: through
    // this router a client could otherwise point a note at any invoice,
    // including another tenant's.
    immutable: ['original_invoice_id', 'original_invoice_table'],
    // A note with item details must keep adding up to them and stay at the
    // rate they were checked against. Its amount, rate and invoice change
    // through the note form, which checks the items again; changing them here
    // would leave items that no longer explain the note. Every other field -
    // the reason, the date, the GSTR-1 flags - stays editable as before.
    async beforeWrite(db, body, { where, params }) {
      const guarded = ['taxable_amount', 'gst_percentage', 'original_invoice']
        .filter(c => Object.prototype.hasOwnProperty.call(body, c));
      if (!guarded.length) return;
      const { rows } = await db.query(
        'SELECT COUNT(*)::int AS n FROM cdn_note_items '
        + 'WHERE note_id IN (SELECT id FROM cdn_notes ' + where + ')', params);
      if (rows[0].n > 0) {
        const e = new Error('This note has item details, so its '
          + guarded.map(c => c.replace(/_/g, ' ')).join(', ')
          + ' can only be changed from the note form, where the items are checked again.');
        e.status = 409; e.expose = true; throw e;
      }
    }
  },
  products: {
    columns: ['id','user_id','name','hsn_code','type','gst_percentage','default_rate',
      'unit','description','sku','category','warranty','image_url','external_id',
      'source','stock',
      // The level at or below which a tracked product reads as LOW_STOCK.
      // Freely editable — it is a policy the user sets, not a balance.
      'reorder_level',
      // Whether this product's units are tracked individually by serial
      // number. A policy the user sets per product, like reorder_level —
      // the SERIALS themselves are never reachable here: stock_serials is
      // deliberately absent from this registry, exactly as stock_movements
      // and stock_balances are, so a status, a location or an ownership
      // reference can only be changed by the endpoint that also writes the
      // movement explaining it.
      'serial_tracking',
      // GST treatment (Phase 2, Module 3)
      'gst_treatment','cess_rate','reverse_charge',
      // Product Master completion (Phase 2, Module 3A)
      'gst_overrides','supply_bundle','principal_gst_rate',
      'created_at','updated_at'],
    // stock stays in `columns` above so it can still be read, filtered and
    // ordered — but it is a ledger balance, not a field. Every legitimate
    // change goes through services/stock-ledger.js, which writes the
    // movement that explains it. Accepting a PATCH here would be an
    // unauditable mutation of precisely the value the ledger accounts for.
    immutable: ['stock'],
    // Requires a valid HSN on hand-created products only (source 'local').
    // Product Sync writes source 'synced' and is deliberately unaffected —
    // see validateProductPayload() for why.
    validate: validateProductPayload,
    // Turning serial tracking OFF while units exist would abandon their
    // history. The serial rows would stay in the register, but nothing
    // would keep them in step with stock again, and the two accounts of
    // the same goods would drift apart from that moment with nothing
    // recording why. Refused while ANY unit exists, in any state —
    // including SOLD and SCRAPPED, which ARE the history.
    //
    // A product that has never had a serial switches freely, so this only
    // ever stops the one case that loses information.
    //
    // Needs the database, which runValidate cannot reach: that hook is
    // synchronous and sees only the payload.
    async beforeWrite(db, body, { userId, where, params }) {
      if (typeof body.serial_tracking !== 'boolean') return;
      const { rows } = await db.query(
        // COUNT(s.id), never COUNT(*): on a LEFT JOIN with no serial rows
        // COUNT(*) still counts the product itself and would report one
        // unit for a product that has never had any.
        'SELECT COUNT(s.id)::int AS serials, '
        + 'COALESCE(MAX(p.stock), 0) AS stock, COUNT(DISTINCT p.id)::int AS products '
        + 'FROM products p LEFT JOIN stock_serials s '
        + 'ON s.product_id = p.id AND s.user_id = p.user_id '
        + 'WHERE p.id IN (SELECT id FROM products ' + where + ')',
        params);
      const { serials, stock } = rows[0];

      if (body.serial_tracking === false) {
        if (serials > 0) {
          const e = new Error(
            'This product has ' + serials + ' serial number'
            + (serials === 1 ? '' : 's') + ' recorded. Serial tracking cannot be switched off '
            + 'without abandoning that history — the units would stay in the register with '
            + 'nothing keeping them in step with stock.');
          e.status = 409; e.expose = true; throw e;
        }
        return;
      }

      // Turning it ON for a product that already holds stock with no units
      // named would have the system claiming a number of identifiable
      // things while knowing none of them, and the two accounts would be
      // wrong from the first day. The way in is to name what is on the
      // shelf: POST /api/stock/serials/reconcile-opening, which turns the
      // flag on itself once the numbers match the balance.
      if (serials === 0 && Number(stock) > 0) {
        const e = new Error(
          'This product already holds ' + Number(stock) + ' in stock with no serial numbers. '
          + 'Existing stock must be reconciled with serial numbers before Serial Tracking '
          + 'can be enabled.');
        e.status = 409; e.expose = true; e.code = 'serial_reconciliation_required'; throw e;
      }
    }
  },
  import_mappings: {
    columns: ['id','user_id','import_type','mapping','created_at','updated_at']
  },
  // Listing the ledger is what this entry is for; WRITING it is not.
  //
  // routes/payments.js owns every payment write, because recording one has
  // to update the document header's cached payment_status/amount_paid in
  // the SAME transaction, under the header's row lock, with the
  // over-payment and idempotency rules applied. A plain INSERT or PATCH
  // through here would do none of that: the ledger and the header would
  // disagree, silently, until the next payment on that document happened to
  // recompute them. readOnly closes those paths (405) and leaves GET
  // exactly as it was — loadPaymentsForInvoice() in js/payments.js still
  // reads through this router, which is the only thing it was ever used for.
  payments: {
    readOnly: true,
    // cheque_* is readable here because the payment history IS the cheque
    // register: loadPaymentsForInvoice() reads through this router, and a
    // column missing from this list simply does not reach the browser, so
    // leaving them out would have shown a cheque with no number, date or
    // status. Still readOnly — a cheque's status moves through the bespoke
    // cheque-status endpoint, which holds the header lock and recomputes the
    // document, neither of which a generic PATCH would do.
    columns: ['id','user_id','invoice_id','invoice_type','amount','method',
      'payment_date','reference_number','note','bank_account_id','created_at',
      'cheque_number','cheque_date','cheque_status','cheque_status_at']
  },

  // The accounts WE pay suppliers from. Ordinary CRUD, with one rule the
  // application layer must honour and this allow-list quietly supports:
  // an account is DEACTIVATED (is_active = false), never deleted, because
  // payments reference it. The FK is ON DELETE RESTRICT, so a delete of a
  // referenced account is refused by the database regardless.
  //
  // account_number is stored in full — a ledger has to be able to identify
  // the account — and masked by the UI wherever it is listed. There is no
  // column here for a password, PIN or OTP, and there must never be one.
  bank_accounts: {
    columns: ['id','user_id','nickname','bank_name','account_holder','account_number',
      'ifsc','branch','is_active','created_at','updated_at']
  },
  // ── Vouchers and self invoices (Phase 2, Module 4B-impl) ──
  //    Four separate domain tables, deliberately not one. See
  //    db/migrations/migration_vouchers.sql.
  unregistered_suppliers: {
    columns: ['id','user_id','name','gstin','pan','phone','email','address','state',
      'rcm_category','notes','created_at','updated_at']
  },
  self_invoices: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'supplier_id','supplier_name','supplier_gstin','supplier_state','place_of_supply',
      'description','taxable_value','gst_percentage','igst','cgst','sgst','cess','total_value',
      'notes','created_at','updated_at']
  },
  receipt_vouchers: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'customer_id','party_name','party_gstin','place_of_supply','supply_type','description',
      'advance_amount','gst_percentage','igst','cgst','sgst','cess','total_value',
      'adjusted_amount','notes',
      // How the money arrived, and the quotation it was received against.
      // Judged by the save route (routes/documents.js): the method must be one
      // the payments ledger knows, and the quotation must belong to the same
      // business and still have room for this much.
      'payment_method','reference_number','proforma_invoice_id',
      // The order the advance was received against, and whether it is a
      // goods or a services advance - which is what decides whether any GST
      // is payable on it (Notification 66/2017-Central Tax). From
      // migration_receipt_voucher_order.sql; the taxable value, GST amount
      // and order total are derived from these, never stored.
      'supply_nature','party_address','payment_date',
      'order_quantity','order_rate','order_amount','packing_charge','order_gst_rate',
      'created_at','updated_at']
  },
  payment_vouchers: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'supplier_id','supplier_name','supplier_gstin','self_invoice_id',
      'original_document_number','original_document_date','description','amount_paid',
      'payment_mode','reference_number','notes','created_at','updated_at']
  },
  refund_vouchers: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'customer_id','party_name','party_gstin','place_of_supply','supply_type',
      'receipt_voucher_id','original_document_number','original_document_date','reason',
      'refund_amount','gst_percentage','igst','cgst','sgst','cess','total_value',
      'notes','created_at','updated_at']
  },
  // ── Amendments to already-filed returns (Batch 7) ──
  //    An amendment is a record of its own, never an edit of the document
  //    it amends: the original figures were filed and stay filed.
  gst_amendments: {
    columns: ['id','user_id','section','original_period','amendment_period','original_document_id',
      'original_document_table','original_number','original_date','revised_number','revised_date',
      'party_gstin','party_name','place_of_supply','supply_type','inv_typ','note_type',
      'reverse_charge','taxable_amount','gst_percentage','igst','cgst','sgst','cess','total_amount',
      'reason','notes','status','created_at','updated_at']
  },
  // ── Exports, advances, bill of supply (Batch 5) ──
  advance_adjustments: {
    columns: ['id','user_id','receipt_voucher_id','invoice_id','invoice_table','invoice_number',
      'invoice_date','adjusted_on','place_of_supply','supply_type','gst_percentage',
      'adjusted_amount','igst','cgst','sgst','cess','notes','created_at','updated_at']
  },
  bill_of_supply: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'customer_id','party_name','party_gstin','place_of_supply','supply_type','supply_nature',
      'total_value','reason','notes','cancelled_at','cancel_reason','created_at','updated_at']
  },
  bill_of_supply_items: {
    columns: ['id','user_id','bill_of_supply_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','total_value','gst_treatment','sort_order','created_at']
  },
  // ── Challans, revised invoices, job workers (Module 4C) ──
  //    See db/migrations/migration_challans.sql for why the four challan variants
  //    share one table: one numbering series, so one uniqueness rule.
  job_workers: {
    columns: ['id','user_id','name','gstin','is_registered','address','city','state','district',
      'state_code','pincode','phone','email','nature_of_work','customer_id','status',
      'notes','created_at','updated_at'],
    validate: makeDistrictValidator([['state', 'district']])
  },
  delivery_challans: {
    columns: ['id','user_id','document_type','document_number','document_date','document_series',
      'status','job_worker_id','customer_id','party_name','party_gstin','from_address','from_state','from_district',
      'to_address','to_state','to_district','place_of_supply','supply_type','purpose','reason',
      'quantity_known_at_dispatch','approval_due_date','expected_return_date','returned_on',
      'transporter_name','transporter_id','vehicle_number','transport_mode','transport_distance',
      'lr_number','eway_bill_id','eway_bill_number','taxable_value','igst','cgst','sgst','cess',
      'total_value','notes','cancelled_at','cancel_reason','created_at','updated_at'],
    validate: makeDistrictValidator([['from_state', 'from_district'], ['to_state', 'to_district']])
  },
  delivery_challan_items: {
    columns: ['id','user_id','challan_id','product_id','product_name','hsn_code','unit','quantity',
      'rate','taxable_value','gst_percentage','igst','cgst','sgst','cess','total_value',
      'delivered_quantity','returned_quantity','sort_order','created_at']
  },
  revised_invoices: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'original_invoice_number','original_invoice_date','original_invoice_id',
      'original_invoice_table','original_period','customer_id','party_name','party_gstin',
      'place_of_supply','supply_type','gst_category','inv_typ','reverse_charge','taxable_amount',
      'gst_percentage','gst_amount','igst','cgst','sgst','cess','total_amount','reason','notes',
      'cancelled_at','cancel_reason','created_at','updated_at']
  },
  revised_invoice_items: {
    columns: ['id','user_id','revised_invoice_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','discount_percentage','gst_percentage','taxable_value','gst_amount',
      'igst','cgst','sgst','cess_rate','cess_amount','total_amount','gst_treatment','sort_order',
      'created_at']
  },
  // Append-only, same reasoning as invoice_series_migrations: an audit
  // trail the browser can edit or delete is not an audit trail.
  document_audit_log: {
    readOnly: true,
    columns: ['id','user_id','document_type','document_table','document_id','document_number',
      'action','changes','created_at']
  },
  // Read-only in practice: rows are written by POST /invoices/series-migration
  // inside the same transaction as the change they describe. Exposed here
  // so the migration tool can show its own history, which is the point of
  // keeping the log at all.
  invoice_series_migrations: {
    readOnly: true,
    columns: ['id','user_id','range_from','range_to','old_sources','new_source',
      'invoice_count','invoice_numbers','created_at']
  },
  // Internal transport documents. ewb_* / status are exposed now so a future
  // NIC integration can PATCH them onto the same row without touching this
  // allow-list; this phase never writes them.
  eway_bills: {
    columns: ['id','user_id','invoice_id','invoice_type','invoice_number','invoice_date',
      'vehicle_number','transporter_name','transport_mode','transport_distance_km',
      'lr_number','lr_date','transporter_gstin','vehicle_type','dispatch_from','dispatch_to',
      'ewb_number','ewb_date','valid_until','status','created_at','updated_at']
  },
  b2b_invoices: {
    columns: ['id','user_id','gst_number','customer_name','phone','address','state','district',
      // Ship To. NULL means the goods went to the billing address above -
      // never a copy of it, so nothing can drift when billing is corrected.
      'shipping_address','shipping_state','shipping_district',
      'invoice_number','invoice_date','taxable_amount','gst_percentage','gst_amount',
      'total_amount','supply_type','igst','cgst','sgst','transport_required',
      'vehicle_number','transporter_name','transport_mode','transport_distance_km',
      'lr_number','lr_date','transporter_gstin','vehicle_type','dispatch_from','dispatch_to',
      'payment_status','amount_paid','invoice_source','gst_category','reverse_charge',
      'created_at','updated_at',
      'export_type','shipping_bill_number','shipping_bill_date','port_code',
      'cess_amount','ecom_gstin','ecom_supply_type',
      'sez_recipient_type','export_of','lut_number',
      'differential_65',
      // Warranty on the sale. Descriptive only - no return, total or
      // sequence reads these, and they stay NULL on older invoices.
      'warranty_period_months','warranty_start_date','warranty_until','warranty_terms',
      // An optional invoice-level delivery charge and the 18% on it. NULL
      // means none was charged, which is what every invoice raised before
      // this feature means, and 0 means it was charged at nothing - two
      // different facts, so neither stands in for the other.
      //
      // Nothing to do with transport_required / transporter_name /
      // transport_mode / transport_distance_km above: those describe how
      // the goods moved, for the e-way bill, and carry no money. The charge
      // is billed independently of that toggle.
      //
      // transport_gst_amount is listed so it can be READ back, but the
      // invoice save path derives it from the charge rather than storing
      // what the browser sent - see routes/invoices.js.
      'transport_charge','transport_gst_amount',
      // An export billed in a foreign currency. currency_code NULL means the
      // invoice is in rupees - every invoice raised before this. The rupee
      // columns above stay rupees on an export too, because the returns, the
      // ledgers and the reports all read them; these carry what the buyer was
      // billed, so neither is derived from the other.
      'currency_code','exchange_rate','fx_taxable_amount','fx_gst_amount',
      'fx_total_amount','destination_country'],
    // The tax on the transport charge is DERIVED, so it has exactly one
    // writer: the invoice save path, which computes it from the charge it
    // just validated. Listed in `columns` above so it can be read back and
    // printed; refused here so it cannot be set to a figure nothing
    // derived. (immutable is enforced by this router's POST/PATCH only -
    // save-with-items builds its own SQL and is unaffected.)
    immutable: ['transport_gst_amount'],
    validate: makeDistrictValidator([['state', 'district'], ['shipping_state', 'shipping_district']])
  },
  b2c_invoices: {
    columns: ['id','user_id','gst_number','customer_name','phone','address','state','district',
      // Ship To. NULL means the goods went to the billing address above -
      // never a copy of it, so nothing can drift when billing is corrected.
      'shipping_address','shipping_state','shipping_district',
      'invoice_number','taxable_amount','gst_percentage','gst_amount','total_amount',
      'supply_type','igst','cgst','sgst','invoice_date','transport_required',
      'vehicle_number','transporter_name','transport_mode','transport_distance_km',
      'lr_number','lr_date','transporter_gstin','vehicle_type','dispatch_from','dispatch_to',
      'payment_status','amount_paid','invoice_source','gst_category','reverse_charge',
      'created_at','updated_at',
      'export_type','shipping_bill_number','shipping_bill_date','port_code',
      'cess_amount','ecom_gstin','ecom_supply_type',
      'sez_recipient_type','export_of','lut_number',
      'differential_65',
      // Warranty on the sale. Descriptive only - no return, total or
      // sequence reads these, and they stay NULL on older invoices.
      'warranty_period_months','warranty_start_date','warranty_until','warranty_terms',
      // An optional invoice-level delivery charge and the 18% on it. NULL
      // means none was charged, which is what every invoice raised before
      // this feature means, and 0 means it was charged at nothing - two
      // different facts, so neither stands in for the other.
      //
      // Nothing to do with transport_required / transporter_name /
      // transport_mode / transport_distance_km above: those describe how
      // the goods moved, for the e-way bill, and carry no money. The charge
      // is billed independently of that toggle.
      //
      // transport_gst_amount is listed so it can be READ back, but the
      // invoice save path derives it from the charge rather than storing
      // what the browser sent - see routes/invoices.js.
      'transport_charge','transport_gst_amount',
      // An export billed in a foreign currency. currency_code NULL means the
      // invoice is in rupees - every invoice raised before this. The rupee
      // columns above stay rupees on an export too, because the returns, the
      // ledgers and the reports all read them; these carry what the buyer was
      // billed, so neither is derived from the other.
      'currency_code','exchange_rate','fx_taxable_amount','fx_gst_amount',
      'fx_total_amount','destination_country'],
    // The tax on the transport charge is DERIVED, so it has exactly one
    // writer: the invoice save path, which computes it from the charge it
    // just validated. Listed in `columns` above so it can be read back and
    // printed; refused here so it cannot be set to a figure nothing
    // derived. (immutable is enforced by this router's POST/PATCH only -
    // save-with-items builds its own SQL and is unaffected.)
    immutable: ['transport_gst_amount'],
    validate: makeDistrictValidator([['state', 'district'], ['shipping_state', 'shipping_district']])
  },
  // Quotations. Separate tables on purpose: no Dashboard, Reports, ledger,
  // Invoice List or GSTR-1 query reads them, so a proforma cannot leak into
  // any of those by accident.
  // Purchase orders. `received_quantity` is deliberately NOT writable
  // through the generic router or the document save path: it is moved only
  // by the receive transaction in routes/purchase-orders.js, which is the
  // one place that can also write the purchase and its stock movement. It
  // stays in `columns` so the list and the PDF can read it.
  purchase_orders: {
    columns: ['id','user_id','document_number','document_date','document_series','status',
      'vendor_id','vendor_name','vendor_gstin','phone','address','state','district','gst_category',
      'purchase_representative','logistics_mode','logistics_notes','payment_terms',
      'expected_delivery_date','delivery_address','delivery_state','delivery_district',
      'supply_type','taxable_amount','gst_percentage','gst_amount','igst','cgst','sgst',
      'cess_amount','total_amount','terms','notes',
      'cancelled_at','cancelled_by','cancel_reason','created_by','created_at','updated_at'],
    immutable: ['status'],
    validate: makeDistrictValidator([['state', 'district'], ['delivery_state', 'delivery_district']])
  },
  purchase_order_items: {
    columns: ['id','user_id','purchase_order_id','product_id','product_name','hsn_code','unit',
      'quantity','received_quantity','rate','discount_percentage','gst_percentage','taxable_value',
      'gst_amount','igst','cgst','sgst','total_amount','gst_treatment','cess_rate','cess_amount',
      'sort_order','created_at','updated_at'],
    immutable: ['received_quantity']
  },

  proforma_invoices: {
    columns: ['id','user_id','document_number','document_date','document_series',
      'valid_until','status','customer_id','customer_name','gst_number','phone',
      'address','state','district','shipping_address','shipping_state','shipping_district',
      'supply_type','gst_category','taxable_amount','gst_percentage','gst_amount',
      'igst','cgst','sgst','total_amount','notes','terms',
      // Exports. Same columns the invoice tables carry, so a proforma
      // converted into an invoice is a copy rather than a translation.
      'export_type','shipping_bill_number','shipping_bill_date','port_code',
      'export_of','sez_recipient_type','lut_number','differential_65',
      'converted_invoice_id','converted_invoice_type','cancelled_at','cancel_reason',
      // The quoted delivery charge - the same two columns, with the same
      // meaning, as b2b_invoices/b2c_invoices, so a proforma prices delivery
      // exactly the way the invoice will. transport_gst_amount is listed so
      // it can be READ back; it is derived by the save route
      // (routes/documents.js) from the charge and the principal supply's
      // rate, so nothing may set it directly.
      'transport_charge','transport_gst_amount',
      // What the quotation asks for up front. A term of the quote, not a
      // payment - it writes no receipt voucher, no advance adjustment and
      // no payment row, and it changes none of the tax columns above. NULL
      // means none was quoted and reads as zero. The balance is derived
      // from this and total_amount, so there is no column for it.
      'advance_amount',
      'created_at','updated_at'],
    immutable: ['transport_gst_amount'],
    validate: makeDistrictValidator([['state', 'district'], ['shipping_state', 'shipping_district']])
  },
  proforma_invoice_items: {
    columns: ['id','user_id','proforma_invoice_id','product_id','product_name','hsn_code',
      'unit','quantity','rate','discount_percentage','gst_percentage','taxable_value',
      'gst_amount','igst','cgst','sgst','total_amount','gst_treatment','cess_rate',
      'cess_amount','sort_order','created_at','updated_at']
  },

  b2b_hsn: {
    // Legacy — no longer written to directly by normal invoice flow, but
    // the cascade-delete path (server/routes/invoices.js) still needs
    // DELETE here, so only direct INSERT is blocked.
    insertable: false,
    columns: ['id','user_id','hsn_code','product_name','type','quantity','taxable_value',
      'gst_percentage','supply_type','igst','cgst','sgst','total_gst','total_invoice_value',
      'entry_date','source','source_invoice_id','source_invoice_type',
      'created_at','updated_at']
  },
  b2c_hsn: {
    insertable: false,
    columns: ['id','user_id','hsn_code','product_name','type','taxable_value',
      'gst_percentage','supply_type','igst','cgst','sgst','total_gst','total_invoice_value',
      'entry_date','source','source_invoice_id','source_invoice_type',
      'created_at','updated_at']
  },
  invoice_items: {
    columns: ['id','user_id','invoice_id','invoice_type','product_id','product_name',
      'hsn_code','unit','quantity','rate','discount_percentage','gst_percentage',
      'taxable_value','gst_amount','igst','cgst','sgst','total_amount',
      // GST treatment (Phase 2, Module 3)
      'gst_treatment','cess_rate','cess_amount',
      // Cover for this line, in months. Descriptive only.
      'warranty_period_months',
      // The line as the buyer was billed it, on an export priced in a
      // foreign currency. NULL on a domestic line; rate/taxable_value/
      // total_amount above stay in rupees either way.
      'fx_rate','fx_taxable_value','fx_total_amount',
      'sort_order','created_at','updated_at']
  },
  // Old machines taken in part exchange against a sales invoice.
  //
  // Its own table on purpose, and read-only in practice: the rows are
  // written by the invoice save (services/return-adjustments.js), which is
  // what guarantees tax_treatment and applied_adjustment are set together
  // and consistently. A direct insert here could claim any pair, including
  // a deduction nobody approved — the table's own CHECK constraints refuse
  // the worst of that, but the save route is the only place that decides.
  invoice_return_adjustments: {
    columns: ['id','user_id','created_by','invoice_id','invoice_type','invoice_item_id',
      'machine_name','brand_model','size_specification','quantity','condition',
      'return_value','reason','remarks',
      // Which treatment was live when the row was written, and what it
      // actually took off the tax base (0 under record_only).
      'tax_treatment','applied_adjustment',
      'created_at','updated_at']
  },
  // Warranty register. Its own table on purpose: no Dashboard, Reports,
  // ledger, GSTR-1 or GSTR-3B query reads it, so a warranty cannot leak into
  // any of those by accident. Every read here is scoped to the caller's
  // user_id by the generic layer, which is what keeps one company's
  // warranties invisible to another.
  warranties: {
    // Created only by the two endpoints that own the numbering book: the
    // invoice save (services/warranty-sync.js) and POST /api/warranties/manual.
    // A direct insert here could carry any warranty_number the browser chose,
    // which would put a record in the register outside the WAR-##### series.
    // Reads, and the existing cancel PATCH, are deliberately unaffected.
    insertable: false,
    columns: ['id','user_id','warranty_number','document_series',
      'invoice_id','invoice_type','invoice_item_id','invoice_number','invoice_date',
      'customer_id','customer_name','customer_phone',
      'product_id','product_name','product_sku','serial_number',
      'quantity','rate','purchase_amount','purchase_date',
      'warranty_period_months','warranty_start_date','warranty_until','warranty_terms',
      'status','cancelled_at','cancel_reason',
      'extended_until','extension_reason','notes',
      'created_at','updated_at']
  },

  vendors: {
    columns: ['id','user_id','name','gstin','phone','email','address','state','district',
      // Vendor's usual GST status / what it was for THIS purchase.
      'gst_category',
      'created_at','updated_at'],
    validate: makeDistrictValidator([['state', 'district']])
  },
  purchases: {
    columns: ['id','user_id','vendor_id','vendor_name','vendor_gstin','phone','address','state','district',
      // Vendor's usual GST status / what it was for THIS purchase.
      'gst_category',
      'purchase_number','purchase_date','taxable_amount','gst_percentage','gst_amount',
      'total_amount','supply_type','igst','cgst','sgst','payment_status','amount_paid',
      // Freight the vendor billed, and the rate they billed it at. The rate
      // is stored rather than derived because the vendor chose it - see
      // migration_purchase_transport_charge.sql. The CGST/SGST/IGST split is
      // already in igst/cgst/sgst above and is not duplicated here.
      'transport_charge','transport_gst_rate','transport_gst_amount',
      'created_at','updated_at'],
    validate: makeDistrictValidator([['state', 'district']])
  },
  purchase_items: {
    columns: ['id','user_id','purchase_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','discount_percentage','gst_percentage','taxable_value','gst_amount',
      'igst','cgst','sgst','total_amount','sort_order','purchase_order_item_id',
      'created_at','updated_at'],
    // purchase_order_item_id says which LINE of a purchase order this line
    // received against, and the order's received quantity is kept in step
    // with it. It is listed above because routes/purchases.js builds its
    // insert column list from `columns`, and an edit that dropped the
    // column would silently sever the link every time a purchase was
    // saved. It is immutable here because that is the only writer that may
    // set it: through this generic router a client could otherwise point
    // any purchase line at any order line, or quietly detach one, without
    // the capacity check and the received-quantity reconciliation that
    // make the link mean anything. Readable, never directly writable.
    immutable: ['purchase_order_item_id']
  },
  purchase_returns: {
    columns: ['id','user_id','vendor_id','vendor_name','vendor_gstin','state','return_number','return_date',
      'original_purchase_id','original_purchase_number','reason','taxable_amount','gst_percentage',
      'gst_amount','total_amount','supply_type','igst','cgst','sgst',
      'created_at','updated_at']
  },
  purchase_return_items: {
    columns: ['id','user_id','return_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','discount_percentage','gst_percentage','taxable_value','gst_amount',
      'igst','cgst','sgst','total_amount','sort_order',
      'created_at','updated_at']
  },
  expense_categories: {
    columns: ['id','user_id','name','description','created_at','updated_at']
  },
  // ── Asset Register (Phase 1) ──────────────────────────────────────
  // The categories an asset is filed under. it_block_name and
  // depreciation_rate carry the Income Tax Act block and its rate; Phase 1
  // stores them and computes nothing with them.
  //
  // Admin-only through middleware/access.js (the `settings` module), with a
  // GET exception for anyone who can view the Asset Register - see
  // API_READ_EXCEPTIONS in shared/access-modules.js. A category sets a tax
  // rate, so writing one is not day-to-day work.
  asset_categories: {
    columns: ['id','user_id','name','it_block_name','depreciation_rate',
      'description','active','created_at','updated_at']
  },
  // The register itself. READ-ONLY here: routes/assets.js owns every write.
  //
  // readOnly rather than a column allow-list, because the checks an asset
  // write needs cannot be expressed as one:
  //
  //   * the AST-##### number and its audit entry must be drawn in the same
  //     transaction as the insert, which a generic insert cannot do;
  //   * category_id, vendor_id and location_id must be proved to belong to
  //     THIS tenant - a foreign key only proves the row exists, and an id
  //     from another company satisfies it perfectly well;
  //   * status is one of five values in the database but only two of them
  //     ('active', 'idle') belong to Phase 1. The other three are set by
  //     Phases 4, 6 and 7 alongside the record that justifies them, so a
  //     generic PATCH would let an asset claim it was disposed with no
  //     disposal behind it;
  //   * the Phase 2 and Phase 6 columns (purchase_id, purchase_item_id,
  //     product_id, serial_id, assigned_employee_id) are declared but not
  //     writable yet - approved decisions D5, D3 and D4.
  //
  // Reads keep the whole generic surface (filters, ordering, projection,
  // employee record scope), which is all the register's pages need.
  assets: {
    readOnly: true,
    columns: ['id','user_id','asset_number','document_series','name',
      'category_id','category_name','asset_tag','serial_number',
      'purchase_date','purchase_cost','vendor_id','vendor_name','invoice_reference',
      'in_service_date','location_id','status','notes',
      'purchase_id','purchase_item_id','product_id','serial_id','assigned_employee_id',
      'created_at','updated_at']
  },
  expenses: {
    columns: ['id','user_id','category_id','category_name','expense_date','amount',
      'payment_method','payee','description','notes','created_at','updated_at']
  },
  sales_returns: {
    columns: ['id','user_id','original_invoice_id','original_invoice_type','original_invoice_number',
      'customer_name','customer_gstin','phone','address','state','district','return_number','return_date','reason',
      'taxable_amount','gst_percentage','gst_amount','total_amount','supply_type','igst','cgst','sgst',
      'created_at','updated_at'],
    validate: makeDistrictValidator([['state', 'district']])
  },
  sales_return_items: {
    columns: ['id','user_id','return_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','discount_percentage','gst_percentage','taxable_value','gst_amount',
      'igst','cgst','sgst','total_amount','sort_order',
      'created_at','updated_at']
  },
  // What a Credit / Debit Note applies to: a snapshot of the invoice lines it
  // was raised against. Written only by /api/cdn_notes/save-with-items, in
  // the same transaction as the note and from the stored invoice - never from
  // values the browser sends - so this router serves reads alone. Deleting a
  // note removes its items through the foreign key, not through here.
  // ── Purchase Credit / Debit Notes ─────────────────────────────────
  // A purchase-side FINANCIAL adjustment. Not a Purchase Return: nothing
  // here moves stock, serials or the purchase itself.
  purchase_notes: {
    columns: ['id','user_id','note_type','note_number','note_date',
      'original_purchase_id','original_purchase_number','original_purchase_date',
      'vendor_id','vendor_name','vendor_gstin','state','reason',
      'taxable_amount','gst_percentage','gst_amount','total_amount','supply_type',
      'igst','cgst','sgst','cess_amount','created_at','updated_at'],
    // The purchase a note was raised against is linked only by
    // /api/purchase_notes/save-with-items, from a purchase it has verified is
    // this tenant's. Readable, never directly writable: through this router a
    // client could otherwise point a note at any purchase, including another
    // tenant's.
    immutable: ['original_purchase_id'],
    // A note with item details must keep adding up to them and stay at the
    // rate they were checked against, so those fields change through the note
    // form, where the items are checked again. Everything else - the reason,
    // the date - stays editable here as usual.
    async beforeWrite(db, body, { where, params }) {
      const guarded = ['taxable_amount', 'gst_percentage', 'original_purchase_number']
        .filter(c => Object.prototype.hasOwnProperty.call(body, c));
      if (!guarded.length) return;
      const { rows } = await db.query(
        'SELECT COUNT(*)::int AS n FROM purchase_note_items '
        + 'WHERE note_id IN (SELECT id FROM purchase_notes ' + where + ')', params);
      if (rows[0].n > 0) {
        const e = new Error('This note has item details, so its '
          + guarded.map(c => c.replace(/_/g, ' ')).join(', ')
          + ' can only be changed from the note form, where the items are checked again.');
        e.status = 409; e.expose = true; throw e;
      }
    }
  },
  // Written only by the save route, from the stored purchase.
  purchase_note_items: {
    columns: ['id','user_id','note_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','discount_percentage','gst_percentage','cess_rate',
      'taxable_value','sort_order','created_at','updated_at'],
    readOnly: true
  },
  // Written by POST /documents/receipt_voucher/save, in the transaction
  // that writes the voucher. readOnly here for the same reason
  // cdn_note_items is: the browser reads them to redraw a saved voucher,
  // and a line item the browser can rewrite on its own is a total that
  // can stop matching its document.
  receipt_voucher_items: {
    columns: ['id', 'user_id', 'created_by', 'receipt_voucher_id', 'product_name',
      'hsn_code', 'unit', 'quantity', 'rate', 'taxable_value', 'sort_order',
      'created_at', 'updated_at'],
    readOnly: true
  },

  cdn_note_items: {
    columns: ['id','user_id','note_id','product_id','product_name','hsn_code','unit',
      'quantity','rate','taxable_value','sort_order','created_at','updated_at'],
    readOnly: true
  }
};

// Mounts one router per table onto `app` at /api/<table>.
function mountGenericRoutes(app) {
  for (const [table, config] of Object.entries(TABLES)) {
    app.use(`/api/${table}`, makeCrudRouter(table, config));
  }
}

module.exports = { mountGenericRoutes, TABLES };
