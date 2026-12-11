// Vouchers and self invoices (Phase 2, Module 4B-impl).
//
// Three things the generic CRUD router cannot do for these documents,
// each needing a transaction or a rule the router has no opinion about:
//
//   1. GET  /documents/:type/next-number — preview the next number from a
//      document type's own numbering book, consuming nothing.
//      POST /documents/reserve-number      — issue one, serialized the same
//      way invoice numbering is. A type marked `autoNumber` needs neither:
//      its save issues the number in the transaction that writes the row.
//   2. POST /documents/:type/save      — write the document AND its
//      audit entry in one transaction, so a document can never exist
//      without a record of who made it.
//   3. POST /documents/:type/:id/cancel — cancel rather than delete,
//      because GSTR-1 Table 13 counts cancelled documents and a deleted
//      one cannot be counted.
//
// The server keeps its own small map of document type to table below.
// That is a deliberate mirror of the registry in js/utils.js, the same
// arrangement validation.js has with the GSTIN checksum: two runtimes,
// no shared bundle, so the alternative is shipping the browser registry
// to the server, and the alternative to THAT is trusting a table name
// sent by a client, which is not an option.
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');
const { applyInvoiceNumberFormat, numberFormatProblem, sequenceProblem,
        firstFreeSequence, sequenceConflict } = require('../utils/invoiceNumberFormat');
const { TABLES } = require('./generic');
const { validateTransportCharge, transportGstAmount, principalGstRate,
        validateAdvanceAmount, round2 } = require('../utils/validation');

const router = express.Router();
router.use(requireAuth);

// documentType -> { table, series }. `series` mirrors the registry's
// field of the same name and is the numbering book the type draws from.
// Where a type has line items, `items` names the child table and `itemsFk`
// the column pointing back. Documents without items simply omit both.
//
// The four delivery challan variants share one TABLE but have four
// separate numbering books, because they report as four separate Table 13
// rows and a shared book would interleave their ranges. The uniqueness
// check below filters on (table, series), so each book counts only its
// own. `stamp` records the registry key on each row so Table 13 can tell
// the variants apart without anything having to list them.
//
// These `series` values mirror the registry in js/utils.js and must match
// it — a test asserts they do, so the two cannot drift.
const DOCUMENT_TABLES = {
  self_invoice:    { table: 'self_invoices',    series: 'self_invoice' },
  // Line items, so an advance against an order of several products can
  // name all of them instead of collapsing to one description. The save
  // route writes them generically from this entry.
  //
  // A voucher raised against a PROFORMA stores none: it reads the
  // quotation's items, because copying them would let a corrected
  // quotation and the receipt drawn from it disagree. These are for the
  // manual path.
  // itemsMigration names the file that creates the items table, so a
  // refusal can tell the person which migration to apply rather than
  // leaving them to find it. This route is generic over every type below,
  // so the filename belongs with the spec and not in the message.
  receipt_voucher: { table: 'receipt_vouchers', series: 'receipt_voucher',
                     items: 'receipt_voucher_items', itemsFk: 'receipt_voucher_id',
                     itemsMigration: 'migration_receipt_voucher_items.sql' },
  payment_voucher: { table: 'payment_vouchers', series: 'payment_voucher' },
  refund_voucher:  { table: 'refund_vouchers',  series: 'refund_voucher' },

  revised_invoice: { table: 'revised_invoices', series: 'revised_invoice',
                     items: 'revised_invoice_items', itemsFk: 'revised_invoice_id' },

  // A quotation. Registered here purely for its own numbering book and the
  // generic save/cancel path - it reports in no return, see the registry
  // entry in js/utils.js.
  proforma_invoice: { table: 'proforma_invoices', series: 'proforma_invoice',
                     items: 'proforma_invoice_items', itemsFk: 'proforma_invoice_id',
                     // Carries the quoted delivery charge; see the save route.
                     transport: true,
                     // Offers Automatic/Manual numbering the way a tax invoice
                     // does: a blank number on a NEW quotation means "issue me
                     // one", and the save issues it. Opt-in per type, because
                     // every other book here is written by a page that reserves
                     // its number first and for which a blank number is a
                     // mistake, not a request.
                     autoNumber: true },

  // An order to a supplier. It joins this registry for the numbering and
  // the duplicate check; everything a purchase order does BEYOND being a
  // numbered document - receiving, status, conversion - lives in
  // routes/purchase-orders.js. It moves no stock.
  purchase_order:  { table: 'purchase_orders', series: 'purchase_order',
                     items: 'purchase_order_items', itemsFk: 'purchase_order_id' },

  // The warranty register draws its own numbers (WAR-#####) so a warranty
  // can never consume a tax invoice number. It has no line items, and its
  // number column is warranty_number rather than document_number.
  warranty:        { table: 'warranties', series: 'warranty', numberCol: 'warranty_number' },

  // The Asset Register draws its own numbers (AST-#####) so an asset can
  // never consume a tax invoice number. Like the warranty register it has
  // no line items, and its number column is asset_number.
  //
  // It is here for the numbering book and the duplicate check only. An
  // asset is NOT a document this business issues to anyone: it reports in
  // no return, which is why it is deliberately absent from
  // GST_DOCUMENT_TYPES in client/js/utilities/utils.js and therefore from
  // the Document Register. Everything an asset does beyond being a
  // numbered record lives in routes/assets.js.
  asset:           { table: 'assets', series: 'asset', numberCol: 'asset_number' },

  bill_of_supply:  { table: 'bill_of_supply', series: 'bill_of_supply',
                     items: 'bill_of_supply_items', itemsFk: 'bill_of_supply_id' },

  dc_job_work:     { table: 'delivery_challans', series: 'dc_job_work',
                     items: 'delivery_challan_items', itemsFk: 'challan_id', stamp: 'dc_job_work' },
  dc_approval:     { table: 'delivery_challans', series: 'dc_approval',
                     items: 'delivery_challan_items', itemsFk: 'challan_id', stamp: 'dc_approval' },
  dc_liquid_gas:   { table: 'delivery_challans', series: 'dc_liquid_gas',
                     items: 'delivery_challan_items', itemsFk: 'challan_id', stamp: 'dc_liquid_gas' },
  dc_other:        { table: 'delivery_challans', series: 'dc_other',
                     items: 'delivery_challan_items', itemsFk: 'challan_id', stamp: 'dc_other' }
};

// The default numbering format for a document type that has none
// configured. Same shape rule the invoice series defaults follow: an
// initial and five digits, correctable in Settings.
//
// Keyed by series rather than by type, because the numbering book is what
// a format belongs to. Today every type has a book to itself; if two were
// ever pointed at one book they would share one format and one run of
// numbers, which is the behaviour that keying by series gives for free.
const DEFAULT_DOCUMENT_FORMATS = {
  self_invoice:    'SI-#####',
  receipt_voucher: 'RV-#####',
  payment_voucher: 'PV-#####',
  refund_voucher:  'RF-#####',
  revised_invoice: 'RI-#####',
  bill_of_supply:  'BOS-#####',
  // One per challan book, so each variant's numbers are visibly its own
  // rather than four prefixes competing for one run of digits.
  dc_job_work:     'JW-#####',
  dc_approval:     'AP-#####',
  dc_liquid_gas:   'LG-#####',
  dc_other:        'DC-#####',
  // A quotation must not be mistaken for a tax document at a glance, so it
  // gets its own visible prefix rather than the generic DOC- fallback.
  proforma_invoice: 'PI-#####',
  // A format is only a default: document_series_formats can set anything
  // with a # run, so a tenant wanting PO/2026/09/00001 configures
  // 'PO/2026/09/#####'. The formatter substitutes the digits and nothing
  // else - there are no date tokens, by design.
  purchase_order:  'PO-#####',
  warranty:        'WAR-#####',
  // The Asset Register's own book. A tenant wanting AST/2026/00001
  // configures 'AST/2026/#####' in Settings, same as any other book.
  asset:           'AST-#####'
};

// What to call the number in a message a person reads. Falls back to the
// type itself so a new document type is still legible before it is listed.
const DOCUMENT_NUMBER_LABELS = {
  proforma_invoice: 'proforma',
  purchase_order: 'purchase order',
  bill_of_supply: 'bill of supply',
  warranty: 'warranty',
  dc_job_work: 'delivery challan',
  dc_supply_on_approval: 'delivery challan',
  dc_liquid_gas: 'delivery challan',
  dc_other: 'delivery challan'
};
function numberLabel(type, capitalise) {
  const label = DOCUMENT_NUMBER_LABELS[type] || String(type || 'document').replace(/_/g, ' ');
  return capitalise ? label.charAt(0).toUpperCase() + label.slice(1) : label;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function docSpec(type) {
  const spec = DOCUMENT_TABLES[String(type || '').trim().toLowerCase()];
  if (!spec) {
    const e = new Error(`Unknown document type "${type}".`);
    e.status = 400; e.expose = true; throw e;
  }
  return spec;
}

function badId(id) {
  if (!UUID_RE.test(id)) { const e = new Error('Invalid document id.'); e.status = 400; e.expose = true; throw e; }
}

// Every write lands an audit entry in the same transaction as the write
// itself, so a document can never exist without a record of how it got
// there — and a rolled-back write leaves no orphan log line either.
async function writeAudit(client, userId, type, table, id, number, action, changes) {
  await client.query(
    `INSERT INTO document_audit_log
       (user_id, document_type, document_table, document_id, document_number, action, changes)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [userId, type, table, id, number || null, action, JSON.stringify(changes || {})]
  );
}

// The numbering core, on a caller-supplied client so it can run INSIDE
// someone else's transaction. Auto-registering a warranty during an invoice
// save has to draw its number in that same transaction: a number taken and
// then rolled back would leave a hole in the book, and one taken outside it
// could survive an invoice that never committed.
//
// Each document type counts from its own entry in
// profiles.document_series_sequences, so no book can advance another and
// none of them can move an invoice counter.
//
// The arithmetic is shared by the preview and the reservation so the two can
// never disagree about what "next" means - the same arrangement
// previewInvoiceNumberOn and assignInvoiceNumberOn have in routes/invoices.js.
//
// `lock` is the whole difference. A reservation takes the profile row FOR
// UPDATE first, which serializes concurrent issues for this user: the
// taken-numbers scan only runs once that lock is held, so two simultaneous
// saves can never both read the same "next" number before either commits.
// A preview takes no lock and writes nothing, so it can be redrawn as often
// as the page likes without consuming a number.
async function nextDocumentNumberOn(client, userId, documentType, lock) {
  const { table, series } = docSpec(documentType);
  const type = String(documentType).trim().toLowerCase();

  const { rows: prof } = await client.query(
    `SELECT document_series_sequences, document_series_formats
       FROM profiles WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [userId]);
  const seqs = prof[0]?.document_series_sequences || {};
  const formats = prof[0]?.document_series_formats || {};
  const format = (formats[series] && String(formats[series]).trim())
    || DEFAULT_DOCUMENT_FORMATS[series] || DEFAULT_DOCUMENT_FORMATS[type] || 'DOC-#####';
  let seq = Math.max(1, parseInt(seqs[series], 10) || 1);

  // Only this book's numbers are taken. Most books number a column called
  // document_number; the warranty register calls its own warranty_number,
  // and the name comes from the fixed spec, never from the request.
  const numberCol = docSpec(type).numberCol || 'document_number';
  const { rows: taken } = await client.query(
    `SELECT ${numberCol} AS document_number FROM ${table} WHERE user_id = $1 AND document_series = $2`,
    [userId, series]);
  const used = new Set(taken.map(r => (r.document_number || '').toUpperCase()));

  // The counter is only a starting point: the scan walks forward past
  // anything already issued, so a counter that has fallen behind the saved
  // documents heals itself on the next one instead of colliding.
  //
  // The walk itself is firstFreeSequence() in utils/invoiceNumberFormat.js,
  // shared with the Settings endpoint below so the number this issues and
  // the counter that endpoint calls free can never disagree.
  const free = firstFreeSequence(format, seq, used);

  return { documentNumber: free.documentNumber, series, format, seq: free.seq };
}

// What the next document in this book WOULD be. Reads only - no lock, no
// counter movement - so a page can show it, redraw it and refresh it as often
// as it likes without consuming anything.
async function previewDocumentNumberOn(client, userId, documentType) {
  return nextDocumentNumberOn(client, userId, documentType, false);
}

async function reserveDocumentNumberOn(client, userId, documentType) {
  const issued = await nextDocumentNumberOn(client, userId, documentType, true);
  // The counter moves on the caller's client, so it moves if and only if the
  // caller's transaction commits.
  await client.query(
    `UPDATE profiles
        SET document_series_sequences =
            COALESCE(document_series_sequences, '{}'::jsonb) || jsonb_build_object($1::text, $2::int)
      WHERE id = $3`, [issued.series, issued.seq + 1, userId]);
  return issued;
}

// ── What a table actually has, versus what the application expects ───
//
// A migration is applied deliberately, and the code that needs its columns
// ships before it is run. Between those two moments the application is ahead
// of the schema, and a write naming a column that does not exist yet fails
// with SQLSTATE 42703 - which reaches the browser as an opaque 500 and takes
// the whole save with it, including the fields that WOULD have worked.
//
// That is the hole this closes. The save writes the columns the table really
// has, and REPORTS the ones it could not write rather than dropping them
// quietly: a field the caller asked to store and that was not stored is
// something the caller has to be told about, or the screen will claim a save
// that did not happen.
//
// Cached briefly rather than per statement: information_schema is cheap but
// not free, and the answer only changes when a migration is applied. The TTL
// means a freshly applied migration is picked up without a restart.
const TABLE_COLUMN_TTL_MS = 60000;
const tableColumnCache = new Map();   // table -> { at, columns:Set }

async function existingColumnsOn(db, table) {
  const hit = tableColumnCache.get(table);
  if (hit && (Date.now() - hit.at) < TABLE_COLUMN_TTL_MS) return hit.columns;
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`, [table]);
  const columns = new Set(rows.map(r => r.column_name));
  // An empty answer means the question failed, not that the table has no
  // columns - caching it would turn one bad lookup into a minute of refused
  // writes, so it is not cached and the caller falls back to writing
  // everything, which is the behaviour this helper replaced.
  if (columns.size) tableColumnCache.set(table, { at: Date.now(), columns });
  return columns;
}

// Does a table exist at all?
//
// The column helper above cannot answer this: a missing table and a failed
// lookup both come back as an empty column set, and it deliberately treats
// that as "do not know" so one bad query cannot refuse a minute of writes.
// For "may I write to this table" the difference matters, so to_regclass is
// asked instead - it answers NULL for absent and cannot be confused with a
// failure, because a failure throws.
//
// Cached the same way, and for the same reason: a positive answer is
// permanent within the process, a negative one is short-lived so applying
// the migration is picked up without a restart.
const tableExistsCache = new Map();
async function tableExistsOn(db, table) {
  const hit = tableExistsCache.get(table);
  if (hit && (hit.exists || (Date.now() - hit.at) < TABLE_COLUMN_TTL_MS)) return hit.exists;
  const { rows } = await db.query('SELECT to_regclass($1) AS t', ['public.' + table]);
  const exists = !!rows[0].t;
  tableExistsCache.set(table, { at: Date.now(), exists });
  return exists;
}

// Which of a table's declared columns the database does not have yet. Empty
// when the schema is up to date, which is the normal case.
async function pendingColumnsOn(db, table) {
  const present = await existingColumnsOn(db, table);
  if (!present.size) return [];
  const declared = (TABLES[table] && TABLES[table].columns) || [];
  return declared.filter(c => !present.has(c));
}

// ── 1a) Preview the next number for a document type ──
//
// Consumes nothing: an abandoned draft, a reload or ten switches between
// Automatic and Manual cannot burn a number. The number that actually gets
// stored is issued by the save itself, from this same arithmetic, inside the
// transaction that writes the document. The two can only differ if someone
// else saves in between, which is exactly when the preview SHOULD be stale -
// and the save, not the preview, decides.
//
// The counterpart of GET /invoices/next-number, for the document books.
router.get('/:type/next-number', asyncRoute(async (req, res) => {
  const type = String(req.params.type).trim().toLowerCase();
  const client = await pool.connect();
  try {
    const { documentNumber, series, format, seq } =
      await previewDocumentNumberOn(client, req.userId, type);
    // `seq` and `format` are what the Settings screen needs to show a live
    // example of a format the user is still typing: without the sequence it
    // could only echo the number this book would issue under the format
    // already saved. Neither is a secret and neither is consumed by reading.
    res.json({ documentNumber, series, format, seq });
  } finally {
    client.release();
  }
}));

// -- 1b) Configure a book's format and counter --
//
// Settings writes a numbering book here rather than through PATCH /profiles,
// and the difference is the whole point: the counter cannot be judged from
// the payload alone. Lowering it onto a number the book has already issued
// would hand that number to a second document, and only the database knows
// which numbers those are. So the rule lives where the documents are, under
// the same profile-row lock that issuing a number takes.
//
// document_series_sequences is immutable through the generic profiles router
// (see TABLES.profiles in routes/generic.js) precisely so that this is the
// only door: a validated endpoint beside an unvalidated one writing the same
// column is not validation.
//
// Writes only the keys for THIS book, merged into whatever else the two
// columns hold, so another book's format or counter is carried forward
// rather than dropped. The invoice columns are not touched here at all --
// invoice numbering keeps its own screen and its own columns.
//
// Both fields are optional and judged independently: sending a format alone
// leaves the counter where it is, and sending a counter alone leaves the
// format alone. Nothing is written unless everything sent is acceptable.
router.post('/:type/number-settings', asyncRoute(async (req, res) => {
  const type = String(req.params.type).trim().toLowerCase();
  const spec = docSpec(type);                       // 400 for a type with no book
  const { table, series } = spec;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  // -- Shape, before any lock is taken or anything is read --
  //
  // A payload that cannot be right is refused without touching the database,
  // so a bad value cannot serialize anyone else's numbering behind it.
  let format = null;
  if (has('format')) {
    format = String(body.format == null ? '' : body.format).trim();
    const problem = numberFormatProblem(format);
    if (problem) {
      const e = new Error(problem);
      e.status = 400; e.expose = true; e.code = 'number_format_invalid'; throw e;
    }
  }
  let seq = null;
  if (has('seq')) {
    const problem = sequenceProblem(body.seq);
    if (problem) {
      const e = new Error(problem);
      e.status = 400; e.expose = true; e.code = 'sequence_invalid'; throw e;
    }
    seq = parseInt(String(body.seq).trim(), 10);
  }
  if (format === null && seq === null) {
    const e = new Error('Send a format, a next number, or both.');
    e.status = 400; e.expose = true; e.code = 'nothing_to_save'; throw e;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // The same lock reserveDocumentNumberOn() takes, and taken first for the
    // same reason: the taken-numbers scan below has to run against a book
    // nobody else is writing, or two settings saves -- or a settings save and
    // a document save -- could each decide a number was free.
    const { rows: prof } = await client.query(
      `SELECT document_series_sequences, document_series_formats
         FROM profiles WHERE id = $1 FOR UPDATE`, [req.userId]);
    if (!prof.length) {
      const e = new Error('Your profile could not be found.');
      e.status = 404; e.expose = true; e.code = 'profile_not_found'; throw e;
    }
    const seqs = prof[0].document_series_sequences || {};
    const formats = prof[0].document_series_formats || {};

    // What the book will be numbering with once this save lands: the value
    // sent, or the one already stored, or the default for the book.
    const effFormat = format !== null
      ? format
      : ((formats[series] && String(formats[series]).trim())
         || DEFAULT_DOCUMENT_FORMATS[series] || DEFAULT_DOCUMENT_FORMATS[type] || 'DOC-#####');
    const effSeq = seq !== null ? seq : Math.max(1, parseInt(seqs[series], 10) || 1);

    // -- The numbers this book has already given out --
    //
    // Scoped by user_id and document_series exactly as the issue path and the
    // save's duplicate check scope it, so another tenant's numbers and another
    // book's numbers are not conflicts.
    const numberCol = spec.numberCol || 'document_number';
    const { rows: taken } = await client.query(
      `SELECT ${numberCol} AS document_number FROM ${table} WHERE user_id = $1 AND document_series = $2`,
      [req.userId, series]);
    const used = new Set(taken.map(r => (r.document_number || '').trim().toUpperCase()));

    const verdict = sequenceConflict(effFormat, effSeq, used);
    if (verdict.conflict) {
      // Refused, and the message says which number is in the way and what
      // would work instead -- a bare "invalid" would leave the only way
      // forward as guessing.
      const label = numberLabel(type, true);
      const e = new Error(
        `${label} ${verdict.candidate} has already been issued, so the next number cannot be `
        + `${effSeq} - that would give the same number to two documents. `
        + `The next free number in this book is ${verdict.nextFree} (${verdict.nextFreeNumber}).`);
      // No structured payload beyond this: errorHandler forwards `fields`
      // and nothing else, so anything attached here would never reach the
      // browser. The sentence above carries both numbers instead.
      e.status = 409; e.expose = true; e.code = 'sequence_already_issued';
      throw e;
    }

    // -- Write, and only what was sent --
    //
    // jsonb || jsonb_build_object merges one key into the column, so every
    // other book keeps its own value. Writing the format only when a format
    // was sent is what makes "change the counter" leave the format alone.
    const sets = [];
    const params = [series];
    if (format !== null) {
      params.push(effFormat);
      sets.push(`document_series_formats = COALESCE(document_series_formats, '{}'::jsonb) `
                + `|| jsonb_build_object($1::text, $${params.length}::text)`);
    }
    if (seq !== null) {
      params.push(effSeq);
      sets.push(`document_series_sequences = COALESCE(document_series_sequences, '{}'::jsonb) `
                + `|| jsonb_build_object($1::text, $${params.length}::int)`);
    }
    params.push(req.userId);
    await client.query(`UPDATE profiles SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

    await client.query('COMMIT');

    // The book as it now stands, so the screen shows what the server says
    // rather than what the form assumed.
    res.json({ series, format: effFormat, seq: effSeq, documentNumber: verdict.candidate });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── 1c) Which fields this database can actually store ──
//
// So a form can say "this needs a migration" BEFORE someone fills a box
// whose value cannot be kept, rather than after. Read-only, and it names
// columns the application already declares - nothing a caller did not
// already know from the code it is running.
router.get('/:type/field-support', asyncRoute(async (req, res) => {
  const spec = docSpec(String(req.params.type).trim().toLowerCase());
  const missing = await pendingColumnsOn(pool, spec.table);
  // A document type with line items needs its ITEMS table as well, and a
  // missing table is a different question from a missing column - so it is
  // reported separately rather than squeezed into `missing`, which names
  // columns. The browser disables the product table on this, instead of
  // inviting rows it cannot keep.
  const itemsSupported = spec.items ? await tableExistsOn(pool, spec.items) : true;
  res.json({
    missing,
    itemsTable: spec.items || null,
    itemsSupported,
    migrationPending: missing.length > 0 || !itemsSupported
  });
}));

// ── 1) Reserve the next number for a document type ──
//
// Deliberately separate from POST /invoices/reserve-number: that one counts
// invoices per invoice_source and must keep doing exactly that. This counts
// documents per document type and cannot move an invoice counter.
//
// Still consuming, and still used by the pages that reserve before saving.
// A type carrying `autoNumber` no longer needs it: its save issues the number
// itself, in the transaction that writes the row, so nothing is burned by a
// save that fails.
router.post('/reserve-number', asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { documentNumber: candidate, series, format } =
      await reserveDocumentNumberOn(client, req.userId, req.body && req.body.documentType);
    await client.query('COMMIT');
    res.json({ documentNumber: candidate, series, format });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── 2) Create or update a document, with its audit entry ──
// ── Money actually received: a Receipt Voucher ───────────────────────
//
// A receipt voucher is the GST document for an advance a customer has
// actually paid, and GSTR-1 reports it in Table 11A. These rules are about
// the two facts the voucher now also carries - how the money arrived, and
// which quotation it was received against - and about the one figure that
// must never be allowed to go wrong: how much of that quotation is left.
//
// The six the payments ledger has always allowed. One vocabulary describes
// money received whichever door it came in by, so a report can group an
// advance and an invoice payment together without translating.
const RECEIPT_PAYMENT_METHODS = ['cash', 'upi', 'bank_transfer', 'cheque', 'card', 'other'];

// What a quotation still has room for, in the caller's transaction.
//
// The quotation row is locked FIRST and the receipts against it are summed
// only once that lock is held, so two receipts arriving together cannot each
// read the same remaining balance and both be allowed. `exclude` is the
// voucher being edited, which is not its own competitor for the room it
// already occupies.
//
// Cancelled receipts are left out: a cancelled advance is no longer held, so
// its room returns to the quotation and can be received again.
async function proformaRoomLeftOn(client, userId, proformaId, exclude) {
  const { rows: quote } = await client.query(
    `SELECT document_number, total_amount FROM proforma_invoices
      WHERE id = $1 AND user_id = $2 FOR UPDATE`, [proformaId, userId]);
  if (!quote.length) {
    const e = new Error('That quotation could not be found.');
    e.status = 404; e.expose = true; e.code = 'proforma_not_found'; throw e;
  }
  // status is NOT NULL DEFAULT 'issued', and the cancel route is the only
  // thing that writes 'cancelled' (it guards on status <> 'cancelled' too),
  // so this is the same condition read from the other side.
  const params = [userId, proformaId];
  let where = "user_id = $1 AND proforma_invoice_id = $2 AND status <> 'cancelled'";
  if (exclude) { params.push(exclude); where += ` AND id <> $${params.length}`; }
  const { rows: taken } = await client.query(
    `SELECT COALESCE(SUM(advance_amount), 0)::numeric AS received
       FROM receipt_vouchers WHERE ${where}`, params);

  const total = round2(Number(quote[0].total_amount) || 0);
  const received = round2(Number(taken[0].received) || 0);
  return { number: quote[0].document_number, total, received, left: round2(total - received) };
}

// Everything a receipt voucher says about the payment itself, judged before
// a single column is written.
async function validateReceiptPayment(client, userId, document, editId) {
  if (Object.prototype.hasOwnProperty.call(document, 'payment_method')) {
    const raw = document.payment_method;
    const method = raw === null || raw === undefined || raw === '' ? null : String(raw).trim().toLowerCase();
    if (method !== null && !RECEIPT_PAYMENT_METHODS.includes(method)) {
      const e = new Error('Payment method must be one of: ' + RECEIPT_PAYMENT_METHODS.join(', ') + '.');
      e.status = 400; e.expose = true; e.code = 'payment_method_unknown'; throw e;
    }
    document.payment_method = method;
  }
  if (Object.prototype.hasOwnProperty.call(document, 'reference_number')) {
    const ref = String(document.reference_number == null ? '' : document.reference_number).trim();
    document.reference_number = ref || null;
  }

  // A receipt acknowledges money received, so there has to be some.
  if (Object.prototype.hasOwnProperty.call(document, 'advance_amount')) {
    const n = Number(document.advance_amount);
    if (!Number.isFinite(n) || n <= 0) {
      const e = new Error('Enter the amount actually received - it must be more than zero.');
      e.status = 400; e.expose = true; e.code = 'receipt_amount_invalid'; throw e;
    }
    document.advance_amount = round2(n);
  }

  if (!Object.prototype.hasOwnProperty.call(document, 'proforma_invoice_id')) return;
  const linked = document.proforma_invoice_id;
  if (linked === null || linked === undefined || linked === '') {
    document.proforma_invoice_id = null;
    return;
  }
  badId(linked);

  // Ownership is proved from the authenticated session, never taken from the
  // payload: the quotation must be this business's own.
  const room = await proformaRoomLeftOn(client, userId, linked, editId || null);
  const amount = round2(Number(document.advance_amount) || 0);
  if (amount > room.left) {
    const e = new Error(
      `Quotation ${room.number} has ${room.left.toFixed(2)} left to receive`
      + (room.received > 0 ? ` (total ${room.total.toFixed(2)}, already received ${room.received.toFixed(2)})` : '')
      + `, and this receipt is for ${amount.toFixed(2)}.`);
    e.status = 409; e.expose = true; e.code = 'receipt_exceeds_quotation'; throw e;
  }
  document.proforma_invoice_id = linked;
}

router.post('/:type/save', asyncRoute(async (req, res) => {
  const type = String(req.params.type).trim().toLowerCase();
  const spec = docSpec(type);
  const { table } = spec;
  const { editId, document, items } = req.body || {};
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    const e = new Error('The document is missing or malformed.'); e.status = 400; e.expose = true; throw e;
  }
  if (editId) badId(editId);
  if (items != null && !Array.isArray(items)) {
    const e = new Error('Items must be a list.'); e.status = 400; e.expose = true; throw e;
  }

  // Which variant this is comes from the URL, never from the body — a
  // client cannot file a job-work challan under another Table 13 row by
  // sending a different document_type.
  if (spec.stamp) document.document_type = spec.stamp;
  // Likewise the numbering book: a client cannot move a document into
  // another book by sending a different document_series.
  if (spec.series) document.document_series = spec.series;

  // ── Transport charge ──
  //
  // For a type that carries it (a proforma), checked here and its tax DERIVED
  // here - the rule a tax invoice's save applies (routes/invoices.js), through
  // the same three functions in utils/validation.js, so the two documents
  // cannot disagree about it.
  //
  // The charge is the only part the browser decides. Its tax is computed from
  // the charge that just passed validation and the principal supply's rate
  // among the line items being stored, so a caller naming its own tax - or its
  // own rate - stores the derived figure either way. Absent from the payload
  // means the caller is not touching transport, which is not the same as
  // clearing it: nothing is written, and an existing charge survives.
  let derivedTransportGst;
  if (spec.transport && Object.prototype.hasOwnProperty.call(document, 'transport_charge')) {
    const check = validateTransportCharge(document.transport_charge);
    if (!check.valid) {
      const e = new Error(check.error); e.status = 400; e.expose = true; throw e;
    }
    // The supply type goes in for the reason a tax invoice passes it: the
    // figure sits beside the cgst/sgst/igst columns and has to be the same
    // tax they carry. See transportGstAmount().
    const gst = transportGstAmount(check.value, principalGstRate(items), document.supply_type);
    if (check.value > 0 && gst === null) {
      const e = new Error(
        'Transport is taxed at the rate of the principal supply, and this proforma does not have '
        + 'a single one — its products carry more than one GST rate (or it has no taxable product). '
        + 'Quote the delivery separately, or split the products.');
      e.status = 400; e.expose = true; e.code = 'transport_rate_indeterminate'; throw e;
    }
    document.transport_charge = check.value;
    derivedTransportGst = gst;
  }

  // What the quotation asks for up front. Judged against the total being
  // stored by this same save, so the pair on the row is always coherent.
  //
  // It changes nothing else: no tax column moves, no payment is recorded and
  // no receipt voucher is written. Absent from the payload means the caller is
  // not touching the advance, which is not the same as clearing it.
  // A quotation's advance is a TERM of that quotation, capped by its total.
  // receipt_vouchers.advance_amount is a different fact in a column of the
  // same name - money actually received - and validateReceiptPayment() is its
  // authority, so this rule is scoped to the document it was written for
  // rather than to every table that shares the column name.
  if (type === 'proforma_invoice' && Object.prototype.hasOwnProperty.call(document, 'advance_amount')) {
    const advance = validateAdvanceAmount(document.advance_amount, document.total_amount);
    if (!advance.valid) {
      const e = new Error(advance.error); e.status = 400; e.expose = true;
      e.code = 'advance_amount_invalid'; throw e;
    }
    document.advance_amount = advance.value;
  }

  // A table may declare columns that exist and are readable but must not be
  // written through a generic save - a purchase order's status and its
  // items' received_quantity are moved only by the transaction that also
  // writes the purchase and its stock movement. Honoured here as well as in
  // the generic router, or this path would be a way around it.
  const immutable = new Set(TABLES[table].immutable || []);
  const allowed = TABLES[table].columns.filter(c =>
    c !== 'id' && c !== 'user_id' && c !== 'created_at' && c !== 'updated_at' &&
    !immutable.has(c) &&
    Object.prototype.hasOwnProperty.call(document, c));
  if (!allowed.length) {
    const e = new Error('Nothing to save.'); e.status = 400; e.expose = true; throw e;
  }

  // ── Columns the database does not have yet ──
  //
  // Dropped from the write so one pending migration cannot fail the whole
  // save, and carried back in the response as `unsupported` so the caller
  // can tell the user which fields were not kept. Falls back to writing
  // everything if the lookup gave nothing, which is exactly the behaviour
  // this replaced.
  const presentColumns = await existingColumnsOn(pool, table);
  const unsupported = presentColumns.size
    ? allowed.filter(c => !presentColumns.has(c))
    : [];
  if (unsupported.length) {
    for (const c of unsupported) {
      const at = allowed.indexOf(c);
      if (at >= 0) allowed.splice(at, 1);
      delete document[c];
    }
    if (!allowed.length) {
      // Everything the caller sent needs a migration that has not been run.
      // Refused plainly rather than written as an empty row.
      const e = new Error('These fields need a database migration that has not been applied yet: '
        + unsupported.join(', ') + '.');
      e.status = 400; e.expose = true; e.code = 'migration_pending'; throw e;
    }
  }
  // ── The line-items table, decided BEFORE anything is written ──
  //
  // `items` has three states and they mean different things:
  //
  //   omitted      leave the stored rows alone
  //   []           clear them - an edit that removed every product
  //   [ ... ]      replace them with these
  //
  // So an empty array is NOT the same as no array, and must not be
  // discarded as "nothing to do": editing a voucher to remove its last
  // product has to work.
  //
  // A document type with line items may be in use before its items table
  // exists - receipt_voucher is, until migration_receipt_voucher_items.sql
  // runs. Three different answers follow, and which one is right depends
  // only on what the caller sent:
  //
  //   omitted      save the document; there were never any rows to keep
  //   []           save the document; there is nothing to clear
  //   [ ... ]      REFUSE. Products were submitted and cannot be stored,
  //                and a document saved without them would be a document
  //                claiming an order it does not carry.
  //
  // The refusal happens here, before the transaction opens, so nothing is
  // half-written and no DELETE or INSERT is ever aimed at a table that is
  // not there. to_regclass answers this, not the column helper: a missing
  // table and a failed lookup both leave that one empty, and for "may I
  // write here" the difference matters.
  const itemsRequested = !!(spec.items && Array.isArray(items));
  const itemsStorable = itemsRequested ? await tableExistsOn(pool, spec.items) : false;
  if (itemsRequested && !itemsStorable && items.length) {
    const e = new Error(
      `${numberLabel(type, true)} products cannot be saved yet: `
      + `${items.length} product ${items.length === 1 ? 'row was' : 'rows were'} submitted, and `
      + `the database migration that stores them (${spec.itemsMigration || spec.items})`
      + ' has not been applied. NOTHING was saved - not the products and not the document.'
      + ' Apply the migration and save again.');
    // No structured payload beyond this: the error handler forwards only
    // `message`, `code` and a field map, and the structured answer to
    // "can items be stored" already has its own endpoint in /field-support.
    e.status = 409; e.expose = true; e.code = 'migration_pending'; throw e;
  }

  // The derived tax joins the write HERE, past the immutable filter above. It
  // is immutable so that no caller can set it: this route is its one writer,
  // and it writes only the figure it derived.
  if (derivedTransportGst !== undefined) {
    allowed.push('transport_gst_amount');
    document.transport_gst_amount = derivedTransportGst;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── One lock for all numbering, automatic and manual alike ──
    //
    // The automatic path takes this lock inside reserveDocumentNumberOn. The
    // manual path took none, and that was a real hole: a typed number and an
    // issued one could pass each other, because the duplicate check below
    // cannot see a row another transaction has inserted but not committed.
    // Two saves racing for PI-00001 - one typing it, one being given it -
    // therefore both passed and both wrote, leaving two rows claiming the same
    // number. Two concurrent MANUAL saves of the same number did the same.
    //
    // routes/invoices.js takes this same lock in every one of its numbering
    // paths, the manual one included (applyManualInvoiceNumberOn), for exactly
    // this reason. Holding it here serializes all of this user's numbering for
    // the length of the transaction, so the scan and the duplicate check both
    // run against a book nobody else is writing.
    //
    // Taken FIRST, before the row locks below, so every transaction that needs
    // both acquires them in the same order and no pair of saves can deadlock.
    // Only when this save will actually touch a number - a plain edit that
    // sends none needs no lock and should not serialize against one.
    const numberCol = spec.numberCol || 'document_number';
    const willNumber = (spec.autoNumber && !editId)
      || Object.prototype.hasOwnProperty.call(document, numberCol);
    if (willNumber) {
      await client.query('SELECT 1 FROM profiles WHERE id = $1 FOR UPDATE', [req.userId]);
    }

    // A receipt voucher's payment details, and the room left on the quotation
    // it is received against. Judged here - inside the transaction, under the
    // quotation's own row lock - so it commits or rolls back with the voucher
    // and two receipts arriving together cannot jointly overshoot.
    if (type === 'receipt_voucher') {
      await validateReceiptPayment(client, req.userId, document, editId);
    }

    // ── The document number ──
    //
    // A number can be typed, and on an existing document it can be changed:
    // a proforma saved as PI-00002 and later corrected to PI-00025 is the
    // same offer, so it stays the same row. Two things have to hold for
    // that to be safe, and neither did before:
    //
    //   - it cannot be blank. The column is NOT NULL, but "   " satisfies
    //     that and leaves a document nobody can find.
    //   - it cannot be a number another document in the same book already
    //     has. Without this, renaming one document onto another's number
    //     silently produced two rows claiming to be the same document.
    //
    // Checked inside the transaction, and the book is scoped by user_id and
    // document_series exactly as reserveDocumentNumberOn() scopes it, so
    // another tenant using the same number is not a conflict.
    //
    // Both checks live in the second block below. The first issues a number
    // when the caller asked for one, and then falls into them - so an issued
    // number is held to exactly the same two rules as a typed one.

    // ── Automatic numbering, for a type that offers it ──
    //
    // A blank number on a NEW document of such a type means "issue me one",
    // and it is issued HERE - under the profile-row lock, inside the
    // transaction that writes the document. Two consequences, both the reason
    // this is not done in the browser beforehand:
    //
    //   - a save that then fails burns nothing. The counter moves only if
    //     this transaction commits, so a refused advance, a duplicate number
    //     or a dropped connection leaves no hole in the book.
    //   - two simultaneous saves cannot take the same number, because the
    //     lock serializes the scan that chooses it.
    //
    // On a document that ALREADY exists a blank number is a mistake, never a
    // reason to renumber an offer the customer may already be holding - so an
    // edit is deliberately excluded here and falls through to the refusal
    // below. Manual mode sends a number and simply never reaches this.
    if (spec.autoNumber && !editId
        && !String(document[numberCol] == null ? '' : document[numberCol]).trim()) {
      const issued = await reserveDocumentNumberOn(client, req.userId, type);
      document[numberCol] = issued.documentNumber;
      // `allowed` was computed from the keys the caller sent, before this
      // transaction opened. A caller that omitted the number entirely - rather
      // than sending it blank - would otherwise have the issued number
      // dropped from the INSERT and hit the NOT NULL constraint instead.
      if (!allowed.includes(numberCol)) allowed.push(numberCol);
    }

    if (Object.prototype.hasOwnProperty.call(document, numberCol)) {
      const number = String(document[numberCol] == null ? '' : document[numberCol]).trim();
      if (!number) {
        const e = new Error(`A ${numberLabel(type)} number is required.`);
        e.status = 400; e.expose = true; throw e;
      }
      // Written back trimmed, so a stray space cannot make two numbers that
      // look identical fail to match each other later.
      document[numberCol] = number;

      // The row being edited is not its own duplicate: saving PI-00002
      // unchanged has to keep working.
      const params = [req.userId, number];
      let where = `user_id = $1 AND UPPER(${numberCol}) = UPPER($2)`;
      if (spec.series) { params.push(spec.series); where += ` AND document_series = $${params.length}`; }
      if (editId) { params.push(editId); where += ` AND id <> $${params.length}`; }
      const { rows: clash } = await client.query(
        `SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, params);
      if (clash.length) {
        const e = new Error(`${numberLabel(type, true)} number already exists.`);
        e.status = 409; e.expose = true; throw e;
      }
    }

    let row;
    if (editId) {
      const setClause = allowed.map((c, i) => `${c} = $${i + 1}`).join(',');
      const values = allowed.map(c => document[c]);
      const { rows } = await client.query(
        `UPDATE ${table} SET ${setClause} WHERE id = $${values.length + 1} AND user_id = $${values.length + 2} RETURNING *`,
        [...values, editId, req.userId]);
      if (!rows.length) { const e = new Error('Document not found.'); e.status = 404; e.expose = true; throw e; }
      row = rows[0];
      await writeAudit(client, req.userId, type, table, row.id, row.document_number, 'updated',
        Object.fromEntries(allowed.map(c => [c, document[c]])));
    } else {
      const cols = allowed.concat('user_id');
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
      const values = cols.map(c => (c === 'user_id' ? req.userId : document[c]));
      const { rows } = await client.query(
        `INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders}) RETURNING *`, values);
      row = rows[0];
      await writeAudit(client, req.userId, type, table, row.id, row.document_number, 'created', {});
    }

    // Line items are replaced wholesale rather than merged: a challan's
    // lines are the challan, and reconciling them one by one would let a
    // half-applied edit through if anything failed midway. Same
    // transaction as the document, so either both land or neither does.
    let savedItems = [];
    // Decided above, before this transaction opened: a non-empty payload
    // with no table to put it in was refused outright, so the only case
    // that reaches here with itemsStorable false is an empty array - which
    // has nothing to clear. Either way no statement is aimed at a table
    // that does not exist.
    if (itemsRequested && itemsStorable) {
      await client.query(`DELETE FROM ${spec.items} WHERE ${spec.itemsFk} = $1 AND user_id = $2`,
        [row.id, req.userId]);
      const itemImmutable = new Set(TABLES[spec.items].immutable || []);
      const itemCols = TABLES[spec.items].columns.filter(c =>
        c !== 'id' && c !== 'user_id' && c !== 'created_at' && c !== 'updated_at'
        && c !== spec.itemsFk && !itemImmutable.has(c));
      for (let i = 0; i < items.length; i++) {
        const it = items[i] || {};
        const cols = itemCols.filter(c => Object.prototype.hasOwnProperty.call(it, c));
        if (!cols.length) continue;
        const all = cols.concat([spec.itemsFk, 'user_id']);
        const placeholders = all.map((_, n) => `$${n + 1}`).join(',');
        const values = all.map(c => (c === spec.itemsFk ? row.id : c === 'user_id' ? req.userId : it[c]));
        const { rows: ir } = await client.query(
          `INSERT INTO ${spec.items} (${all.join(',')}) VALUES (${placeholders}) RETURNING *`, values);
        savedItems.push(ir[0]);
      }
    }

    await client.query('COMMIT');
    // `unsupported` names any field the caller sent that this database
    // cannot store yet, so the screen can say so instead of implying it
    // was saved. Empty on an up-to-date schema, which is the normal case.
    res.json({ document: row, items: savedItems, unsupported });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── 3) Cancel, rather than delete ──
//
// GSTR-1 Table 13 reports how many documents were issued AND how many
// were cancelled. A deleted document cannot be counted in either, so a
// cancelled one keeps its row and its number — which also stops the
// number being silently reissued.
router.post('/:type/:id/cancel', asyncRoute(async (req, res) => {
  const type = String(req.params.type).trim().toLowerCase();
  const spec = docSpec(type);
  const { table } = spec;
  badId(req.params.id);

  // The registry decides what may be cancelled. Every type built so far
  // may be, so this refuses nothing today — it is here so a type that
  // must not be cancellable cannot be cancelled through this route by
  // omission.
  if (spec.cancellable === false) {
    const e = new Error(`A ${type.replace(/_/g, ' ')} cannot be cancelled.`);
    e.status = 409; e.expose = true; throw e;
  }

  // Tables that record when and why keep that; the others just change
  // status. Driven off the column list so neither has a special case.
  const cols = TABLES[table].columns;
  const stamps = [];
  if (cols.includes('cancelled_at')) stamps.push(`cancelled_at = NOW()`);
  if (cols.includes('cancel_reason')) stamps.push(`cancel_reason = $3`);
  const extra = stamps.length ? ', ' + stamps.join(', ') : '';
  const params = [req.params.id, req.userId];
  if (cols.includes('cancel_reason')) params.push((req.body && req.body.reason) || '');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE ${table} SET status = 'cancelled'${extra}
        WHERE id = $1 AND user_id = $2 AND status <> 'cancelled' RETURNING *`,
      params);
    if (!rows.length) {
      const e = new Error('Document not found, or already cancelled.'); e.status = 404; e.expose = true; throw e;
    }
    await writeAudit(client, req.userId, type, table, rows[0].id, rows[0].document_number,
      'cancelled', { reason: (req.body && req.body.reason) || '' });
    await client.query('COMMIT');
    res.json({ document: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── 4) Delete, only where nothing depends on the document ──
//
// A cancelled document is the normal way to withdraw one. Deletion is
// for a mistake made and caught immediately, and is refused where
// another document points at this one — a payment voucher settles a self
// invoice, a refund voucher reverses a receipt voucher, and removing the
// referenced document would leave the other explaining nothing.
router.delete('/:type/:id', asyncRoute(async (req, res) => {
  const type = String(req.params.type).trim().toLowerCase();
  const { table } = docSpec(type);
  badId(req.params.id);

  const dependants = {
    self_invoice:    [{ table: 'payment_vouchers', column: 'self_invoice_id', label: 'payment voucher' }],
    receipt_voucher: [{ table: 'refund_vouchers',  column: 'receipt_voucher_id', label: 'refund voucher' }]
  }[type] || [];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const dep of dependants) {
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM ${dep.table} WHERE ${dep.column} = $1 AND user_id = $2`,
        [req.params.id, req.userId]);
      if (rows[0].n) {
        const e = new Error(
          `${rows[0].n} ${dep.label}${rows[0].n === 1 ? '' : 's'} refer${rows[0].n === 1 ? 's' : ''} to this document — cancel it instead of deleting it.`);
        e.status = 409; e.expose = true; throw e;
      }
    }
    const { rows } = await client.query(
      `DELETE FROM ${table} WHERE id = $1 AND user_id = $2 RETURNING id, document_number`,
      [req.params.id, req.userId]);
    if (!rows.length) { const e = new Error('Document not found.'); e.status = 404; e.expose = true; throw e; }
    await writeAudit(client, req.userId, type, table, rows[0].id, rows[0].document_number, 'deleted', {});
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
module.exports.DOCUMENT_TABLES = DOCUMENT_TABLES;
module.exports.DEFAULT_DOCUMENT_FORMATS = DEFAULT_DOCUMENT_FORMATS;
// Exported so the invoice save can draw a warranty number inside its own
// transaction rather than over HTTP - one numbering implementation, two
// callers.
module.exports.reserveDocumentNumberOn = reserveDocumentNumberOn;
// Shared with routes/purchase-orders.js, which cannot use the generic save
// path: that replaces line items wholesale, which would reset the received
// quantity recorded against every one of them. It still needs the same
// audit trail and the same number rules, so it borrows them rather than
// growing a second copy.
module.exports.writeAudit = writeAudit;
module.exports.numberLabel = numberLabel;
