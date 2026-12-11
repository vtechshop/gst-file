// =============================================
// Asset Register — create, edit, search, delete (Phase 1)
// =============================================
// Every WRITE to the register comes through here. The generic router
// serves reads only (routes/generic.js, `assets: { readOnly: true }`),
// because the checks an asset write needs cannot be expressed as a column
// allow-list:
//
//   * the AST-##### number and the audit entry are drawn in the SAME
//     transaction as the insert, so a failed save leaves neither a hole in
//     the book nor a log line for a row that never existed;
//   * category_id, vendor_id and location_id are proved to belong to THIS
//     tenant. A foreign key only proves the row exists - an id belonging
//     to another company satisfies it perfectly well, which is exactly the
//     cross-tenant reference this module must never hold;
//   * `status` has five values in the database and only two of them
//     ('active', 'idle') belong to Phase 1. 'under_repair', 'transferred'
//     and 'disposed' are set by Phases 4, 6 and 7 alongside the record
//     that justifies them.
//
// WHOSE DATA. Every statement is scoped on ownerIdOf(req) -
// req.accountOwnerId, which middleware/access.js resolves from the
// database on every request: the Admin themselves, or an employee's
// employer. NOT req.userId. An employee's asset belongs to the company,
// not to the employee, and scoping on req.userId would file it under their
// own id where the Admin would never see it. req.userId is used for one
// thing only: recording WHO did it, in created_by and in the record-scope
// clause.
//
// WHAT THIS DOES NOT TOUCH. Nothing here writes to purchases, purchase
// items, invoices, payments, expenses, stock, stock movements, serials or
// any numbering book other than the asset book. An asset register is
// downstream of a purchase and never feeds back into one. Depreciation
// (Phase 3) is computed and stored, never posted to accounting.
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');
const { reserveDocumentNumberOn, writeAudit } = require('./documents');

const router = express.Router();
router.use(requireAuth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// The document type and table this router numbers and audits under. Fixed
// here, never taken from a request, so no caller can point an asset's
// number at another book.
const DOC_TYPE = 'asset';
const DOC_TABLE = 'assets';

// Phase 1 may set these two. The database CHECK allows five; the other
// three belong to the phase that owns the record justifying them.
const PHASE1_STATUSES = ['active', 'idle'];
const LATER_STATUS_PHASE = {
  under_repair: 'the Maintenance module (Phase 4)',
  transferred: 'Asset Transfers (Phase 6)',
  disposed: 'Asset Disposal (Phase 7)'
};

// Whose business data this request operates in. Same helper the generic
// router uses, and the same reasoning: the fallback keeps it correct for
// any path where loadAccount has not run, because for an Admin the two
// values are the same and so it can never widen access.
const ownerIdOf = (req) => req.accountOwnerId || req.userId;

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}

function badId(id, what) {
  if (!UUID_RE.test(String(id || ''))) throw bad('Invalid ' + what + '.');
}

// An employee limited to their own records only ever sees and edits rows
// they created. Added to the ownership clause, never instead of it, so a
// narrower scope can never widen the tenant. Mirrors scopeOf() in
// routes/generic.js, including the deliberate consequence that a row with
// created_by NULL is invisible at 'own' scope: it has no author to match,
// and showing it to whoever happens to be asking would be guessing.
//
// The column is always qualified by the table it belongs to. The register
// read joins stock_locations, which carries a created_by of its own, and an
// unqualified name there is ambiguous - which PostgreSQL rejects outright,
// so an employee at 'own' scope would meet an error instead of a list.
function scopeClause(req, params, table) {
  if (req.isAdmin || req.recordScope !== 'own') return '';
  params.push(req.userId);
  return ` AND ${table}.created_by = $${params.length}`;
}

function isoDay(value) {
  if (!value) return null;
  return String(value.toISOString ? value.toISOString() : value).slice(0, 10);
}

// A value in the shape its column stores it in, so that a comparison is
// between two of the same kind of thing. A date sent as '2026-06-01' and
// the same date read back as a Date are one day; 250.5 and the '250.50'
// a DECIMAL(15,2) column hands back are one amount. Without this, saving
// a form that changed one field would record a change to every field.
function storedShape(col, value) {
  if (value === null || value === undefined || value === '') return null;
  if (col.endsWith('_date')) return isoDay(value);
  if (col === 'purchase_cost') return (Math.round(Number(value) * 100) / 100).toFixed(2);
  return String(value);
}

function todayYmd() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function optionalDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).slice(0, 10);
  if (!DATE_RE.test(s)) throw bad(label + ' must be a valid date.');
  // Rejected rather than coerced: 2026-02-31 passes the pattern and is not
  // a day, and a silently shifted date in an asset register is worse than
  // a refusal.
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw bad(label + ' must be a valid date.');
  }
  return s;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.length > max) throw bad(label + ' cannot be longer than ' + max + ' characters.');
  return s;
}

function requiredText(value, label, max) {
  const s = optionalText(value, label, max);
  if (!s) throw bad(label + ' is required.');
  return s;
}

function optionalUuid(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (!UUID_RE.test(String(value))) throw bad('Choose a valid ' + label + '.');
  return String(value);
}

// Money, as a number the database can hold. A blank is zero rather than a
// refusal: an asset that was donated, inherited or found in a cupboard is
// a real asset with no price, and refusing it would push it out of the
// register altogether.
function cost(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad('Purchase cost must be a number.');
  if (n < 0) throw bad('Purchase cost cannot be negative.');
  if (n > 999999999999.99) throw bad('Purchase cost is too large.');
  return Math.round(n * 100) / 100;
}

function statusOf(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (PHASE1_STATUSES.includes(s)) return s;
  if (LATER_STATUS_PHASE[s]) {
    throw bad('"' + s.replace(/_/g, ' ') + '" is set by ' + LATER_STATUS_PHASE[s]
      + ', not from the register. Use Active or Idle.');
  }
  throw bad('Status must be Active or Idle.');
}

// ── The fields a person may send, resolved against this tenant ────────
//
// Every linked row is looked up HERE, scoped to the owner, and the names
// written to the asset are copied from what the lookup returned - never
// from the request. That is what makes a vendor name that was never a
// vendor, or a category belonging to another company, impossible to store.
async function resolveFields(client, req, body, existing) {
  const ownerId = ownerIdOf(req);
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const prev = existing || {};
  const out = {};

  out.name = has('name') || !existing
    ? requiredText(body.name, 'Asset name', 200) : prev.name;

  out.asset_tag = has('asset_tag') ? optionalText(body.asset_tag, 'Asset tag', 60) : (prev.asset_tag || null);
  out.serial_number = has('serial_number')
    ? optionalText(body.serial_number, 'Serial number', 120) : (prev.serial_number || null);
  out.invoice_reference = has('invoice_reference')
    ? optionalText(body.invoice_reference, 'Bill reference', 120) : (prev.invoice_reference || null);
  out.notes = has('notes') ? optionalText(body.notes, 'Notes', 4000) : (prev.notes || null);

  out.purchase_cost = has('purchase_cost') ? cost(body.purchase_cost)
    : (existing ? Number(prev.purchase_cost) || 0 : 0);

  out.purchase_date = has('purchase_date')
    ? optionalDate(body.purchase_date, 'Purchase date') : (isoDay(prev.purchase_date) || null);
  out.in_service_date = has('in_service_date')
    ? optionalDate(body.in_service_date, 'In-service date') : (isoDay(prev.in_service_date) || null);

  // A purchase cannot be in the future. An in-service date can be: a
  // machine on order with a known commissioning date is ordinary.
  if (out.purchase_date && out.purchase_date > todayYmd()) {
    throw bad('Purchase date cannot be in the future.');
  }
  // Phase 3 counts days from the in-service date for the Income Tax
  // half-year rule, so a date before the purchase would make that count
  // meaningless. The database holds the same rule; this is the readable
  // refusal in front of it.
  if (out.in_service_date && out.purchase_date && out.in_service_date < out.purchase_date) {
    throw bad('In-service date cannot be before the purchase date.');
  }

  out.status = has('status')
    ? statusOf(body.status, 'active')
    : (existing ? prev.status : 'active');

  // ── Category ──
  out.category_id = has('category_id')
    ? optionalUuid(body.category_id, 'category') : (prev.category_id || null);
  if (out.category_id) {
    const { rows } = await client.query(
      `SELECT id, name, active FROM asset_categories WHERE id = $1 AND user_id = $2`,
      [out.category_id, ownerId]);
    if (!rows[0]) throw bad('That asset category was not found.');
    // An inactive category may stay on an asset that already carries it,
    // but cannot be newly chosen - otherwise deactivating a category
    // would be undone by the next person who picked it from a stale page.
    if (!rows[0].active && prev.category_id !== out.category_id) {
      throw bad('That asset category is no longer in use. Choose an active one.');
    }
    out.category_name = rows[0].name;
  } else {
    out.category_name = null;
  }

  // ── Vendor ──
  out.vendor_id = has('vendor_id') ? optionalUuid(body.vendor_id, 'vendor') : (prev.vendor_id || null);
  if (out.vendor_id) {
    const { rows } = await client.query(
      `SELECT id, name FROM vendors WHERE id = $1 AND user_id = $2`, [out.vendor_id, ownerId]);
    if (!rows[0]) throw bad('That vendor was not found.');
    out.vendor_name = rows[0].name;
  } else {
    // No vendor chosen: a typed name is still allowed, because an asset
    // bought years ago from someone who is not in the vendor master has a
    // supplier worth recording.
    out.vendor_name = has('vendor_name')
      ? optionalText(body.vendor_name, 'Vendor name', 200)
      : (has('vendor_id') ? null : (prev.vendor_name || null));
  }

  // ── Location ──
  out.location_id = has('location_id')
    ? optionalUuid(body.location_id, 'location') : (prev.location_id || null);
  if (out.location_id) {
    const { rows } = await client.query(
      `SELECT id, active FROM stock_locations WHERE id = $1 AND user_id = $2`,
      [out.location_id, ownerId]);
    if (!rows[0]) throw bad('That location was not found.');
    if (!rows[0].active && prev.location_id !== out.location_id) {
      throw bad('That location is inactive. Choose an active one.');
    }
  }

  return out;
}

// One tag per company, compared the way the unique index compares it. The
// index is the real guarantee; this exists so the refusal can name the
// asset already wearing the tag instead of surfacing a constraint error.
async function tagClash(client, ownerId, tag, exceptId) {
  if (!tag) return null;
  const params = [ownerId, tag];
  let sql = `SELECT asset_number, name FROM assets
              WHERE user_id = $1 AND upper(btrim(asset_tag)) = upper(btrim($2))`;
  if (exceptId) { params.push(exceptId); sql += ` AND id <> $${params.length}`; }
  const { rows } = await client.query(sql + ' LIMIT 1', params);
  return rows[0] || null;
}

const WRITABLE = ['name', 'category_id', 'category_name', 'asset_tag', 'serial_number',
  'purchase_date', 'purchase_cost', 'vendor_id', 'vendor_name', 'invoice_reference',
  'in_service_date', 'location_id', 'status', 'notes'];

// Columns declared ahead of the phase that writes them (decisions D5, D3,
// D4). Refused with the phase named rather than ignored silently, so a
// caller is told why instead of wondering where their value went.
const NOT_YET = {
  purchase_id: 'Phase 2 (capitalising a purchase)',
  purchase_item_id: 'Phase 2 (capitalising a purchase)',
  product_id: 'Phase 2 (capitalising a stock item)',
  serial_id: 'Phase 2 (capitalising a stock item)',
  assigned_employee_id: 'Phase 6 (the Staff master)'
};

function refuseNotYet(body) {
  for (const k of Object.keys(NOT_YET)) {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      throw bad(k.replace(/_/g, ' ') + ' is written by ' + NOT_YET[k] + ', not here.');
    }
  }
  // The number is the book's, not the caller's.
  for (const k of ['asset_number', 'document_series', 'user_id', 'created_by', 'id']) {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      throw bad(k.replace(/_/g, ' ') + ' cannot be set from a request.');
    }
  }
}

// The register read, with the location name joined so the list does not
// have to fetch the location master to draw a row. stock_locations is
// joined on the owner as well as the id: a join on the id alone would be
// a path by which another tenant's location name could be read.
async function readAssets(where, params) {
  const { rows } = await pool.query(
    `SELECT a.*, l.name AS location_name, l.code AS location_code
       FROM assets a
       LEFT JOIN stock_locations l ON l.id = a.location_id AND l.user_id = a.user_id
       ${where}
      ORDER BY a.created_at DESC, a.asset_number DESC`, params);
  return rows;
}

// ── Create one asset ─────────────────────────────────────────────────
router.post('/', asyncRoute(async (req, res) => {
  const body = req.body || {};
  refuseNotYet(body);
  const ownerId = ownerIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const f = await resolveFields(client, req, body, null);

    const clash = await tagClash(client, ownerId, f.asset_tag, null);
    if (clash) {
      throw bad('Tag "' + f.asset_tag + '" is already on ' + clash.asset_number
        + ' (' + clash.name + ').', 409);
    }

    // Its own book (AST-#####), drawn in THIS transaction so a failed
    // insert rolls the number back instead of leaving a hole. The series
    // comes from the fixed registry in routes/documents.js, never from the
    // request, so this cannot reach a tax invoice counter.
    const { documentNumber } = await reserveDocumentNumberOn(client, ownerId, DOC_TYPE);

    const { rows } = await client.query(
      `INSERT INTO assets
         (user_id, created_by, asset_number, document_series, name,
          category_id, category_name, asset_tag, serial_number,
          purchase_date, purchase_cost, vendor_id, vendor_name, invoice_reference,
          in_service_date, location_id, status, notes)
       VALUES ($1,$2,$3,'asset',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [ownerId, req.userId, documentNumber, f.name,
        f.category_id, f.category_name, f.asset_tag, f.serial_number,
        f.purchase_date, f.purchase_cost, f.vendor_id, f.vendor_name, f.invoice_reference,
        f.in_service_date, f.location_id, f.status, f.notes]);

    // Same transaction as the insert, so an asset can never exist without
    // a record of how it got there, and a rolled-back insert leaves no
    // orphan log line either.
    await writeAudit(client, ownerId, DOC_TYPE, DOC_TABLE, rows[0].id,
      documentNumber, 'created', { name: f.name, status: f.status });

    await client.query('COMMIT');
    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── The locations an asset may be placed in ──────────────────────────
//
// The register needs a location picker, and an asset's location is a
// stock_locations row (approved decision D6 - no separate asset location
// master). It cannot read GET /stock/locations to get one: that path
// belongs to the Stock module, so an employee granted only the Asset
// Register is refused it, and granting them Stock so a dropdown can be
// filled would hand over the whole stock ledger to fix a dropdown.
//
// So the register reads locations through its OWN module, and this
// endpoint is deliberately the smallest thing that fills a picker:
//
//   * it is READ-ONLY. Creating, renaming, deactivating and deleting a
//     location stay exactly where they were, in routes/stock.js under the
//     Stock module. Nothing here changes who may do those.
//   * it returns the NAME of a location and nothing about its contents.
//     No quantity, no product count, no balance - an asset-only employee
//     learns which places exist, which they can already see on every
//     asset in the register, and not what is stored in them.
//   * it is scoped on ownerIdOf(req) - the company - so an employee sees
//     their employer's locations, which is the whole point, and no other
//     company's under any circumstances.
//
// Inactive locations are included and flagged rather than filtered out:
// an asset already standing in a location that was later deactivated must
// still show where it is. The page offers only the active ones for a NEW
// placement, and resolveFields refuses a newly-chosen inactive one.
router.get('/locations', asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, code, is_default, active
       FROM stock_locations
      WHERE user_id = $1
      ORDER BY is_default DESC, active DESC, name ASC`, [ownerIdOf(req)]);
  res.json({ rows });
}));

// ── The suppliers an asset may be attributed to ──────────────────────
//
// Same reasoning as /locations above, for the same reason. An asset
// records who it was bought from, and vendors are their own module: an
// employee granted only the Asset Register is refused GET /vendors, and
// granting them the Vendors module - every vendor's GSTIN, address, phone
// and ledger - to fill one dropdown is not a trade worth making.
//
// So: names and ids, nothing else. Enough to attribute an asset to a
// supplier and to show that attribution back, and not a copy of the
// vendor master. Who may add, edit or delete a vendor is untouched; that
// is still the Vendors module, through the generic router.
//
// A vendor is optional on an asset, and a typed vendor_name without an id
// is accepted (routes/assets.js resolveFields) - a machine bought from
// someone who was never set up as a vendor is still an asset.
router.get('/vendors', asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name FROM vendors WHERE user_id = $1 ORDER BY name ASC`,
    [ownerIdOf(req)]);
  res.json({ rows });
}));

// ── The register, searched and filtered ──────────────────────────────
//
// The ONE read the Asset Register page uses, so there is a single place
// where "which assets can this person see" is decided. Filtering happens
// in SQL rather than in the browser, so a match is found whether or not
// its row happens to be loaded.
//
// Every value is bound as a parameter. The search term's own ILIKE
// wildcards are escaped, so a typed '%' searches for a percent sign
// instead of matching everything.
router.get('/search', asyncRoute(async (req, res) => {
  const params = [ownerIdOf(req)];
  let where = 'WHERE a.user_id = $1' + scopeClause(req, params, 'a');

  const q = String(req.query.q || '').trim();
  if (q) {
    const term = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    params.push(term);
    const i = params.length;
    where += ` AND (a.asset_number ILIKE $${i} ESCAPE '\\'`
      + ` OR a.name ILIKE $${i} ESCAPE '\\'`
      + ` OR COALESCE(a.asset_tag,'') ILIKE $${i} ESCAPE '\\'`
      + ` OR COALESCE(a.serial_number,'') ILIKE $${i} ESCAPE '\\'`
      + ` OR COALESCE(a.vendor_name,'') ILIKE $${i} ESCAPE '\\'`
      + ` OR COALESCE(a.category_name,'') ILIKE $${i} ESCAPE '\\')`;
  }

  const status = String(req.query.status || '').trim().toLowerCase();
  if (status) {
    // Any of the five is a legitimate thing to FILTER by, even the three
    // Phase 1 cannot set - a later phase's rows must still be findable.
    if (!PHASE1_STATUSES.includes(status) && !LATER_STATUS_PHASE[status]) {
      throw bad('Unknown status filter.');
    }
    params.push(status);
    where += ` AND a.status = $${params.length}`;
  }

  for (const [key, col] of [['category_id', 'a.category_id'], ['location_id', 'a.location_id']]) {
    const v = String(req.query[key] || '').trim();
    if (!v) continue;
    if (v === 'none') { where += ` AND ${col} IS NULL`; continue; }
    if (!UUID_RE.test(v)) throw bad('Invalid ' + key.replace('_id', '') + ' filter.');
    params.push(v);
    where += ` AND ${col} = $${params.length}`;
  }

  for (const [key, op, label] of [['from', '>=', 'From date'], ['to', '<=', 'To date']]) {
    const v = optionalDate(req.query[key], label);
    if (!v) continue;
    params.push(v);
    where += ` AND a.purchase_date ${op} $${params.length}`;
  }

  const rows = await readAssets(where, params);
  // Totals over the WHOLE filtered set, not just what is drawn, so the
  // tiles agree with the filter rather than with the page.
  const totals = rows.reduce((t, r) => {
    t.count += 1;
    t.cost += Number(r.purchase_cost) || 0;
    t.byStatus[r.status] = (t.byStatus[r.status] || 0) + 1;
    return t;
  }, { count: 0, cost: 0, byStatus: {} });
  totals.cost = Math.round(totals.cost * 100) / 100;
  res.json({ rows, totals });
}));

// ── One asset ────────────────────────────────────────────────────────
router.get('/:id', asyncRoute(async (req, res) => {
  badId(req.params.id, 'asset id');
  const params = [ownerIdOf(req), req.params.id];
  const where = 'WHERE a.user_id = $1 AND a.id = $2' + scopeClause(req, params, 'a');
  const rows = await readAssets(where, params);
  if (!rows[0]) throw bad('That asset was not found.', 404);
  res.json(rows[0]);
}));

// ── Edit one asset ───────────────────────────────────────────────────
router.patch('/:id', asyncRoute(async (req, res) => {
  badId(req.params.id, 'asset id');
  const body = req.body || {};
  refuseNotYet(body);
  const ownerId = ownerIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // FOR UPDATE: the row is read, checked and rewritten, and two
    // simultaneous edits must not each decide against a stale copy.
    const params = [ownerId, req.params.id];
    const scope = scopeClause(req, params, 'assets');
    const { rows: found } = await client.query(
      `SELECT * FROM assets WHERE user_id = $1 AND id = $2${scope} FOR UPDATE`, params);
    const existing = found[0];
    if (!existing) throw bad('That asset was not found.', 404);

    const f = await resolveFields(client, req, body, existing);

    const clash = await tagClash(client, ownerId, f.asset_tag, existing.id);
    if (clash) {
      throw bad('Tag "' + f.asset_tag + '" is already on ' + clash.asset_number
        + ' (' + clash.name + ').', 409);
    }

    // What actually changed, for the audit entry. Both sides go through
    // storedShape first, so what is recorded is a real difference and not
    // the same value in two spellings - the trail is worth nothing if a
    // save that changed one field claims to have changed all of them.
    const changes = {};
    for (const col of WRITABLE) {
      const before = storedShape(col, existing[col]);
      const after = storedShape(col, f[col]);
      if (before !== after) changes[col] = { from: before, to: after };
    }

    const { rows } = await client.query(
      `UPDATE assets SET
         name = $3, category_id = $4, category_name = $5, asset_tag = $6,
         serial_number = $7, purchase_date = $8, purchase_cost = $9,
         vendor_id = $10, vendor_name = $11, invoice_reference = $12,
         in_service_date = $13, location_id = $14, status = $15, notes = $16
       WHERE user_id = $1 AND id = $2
       RETURNING *`,
      [ownerId, existing.id, f.name, f.category_id, f.category_name, f.asset_tag,
        f.serial_number, f.purchase_date, f.purchase_cost, f.vendor_id, f.vendor_name,
        f.invoice_reference, f.in_service_date, f.location_id, f.status, f.notes]);

    // An edit that changed nothing still records that someone looked and
    // saved - but with an empty change set, so the trail does not claim a
    // change that did not happen.
    await writeAudit(client, ownerId, DOC_TYPE, DOC_TABLE, existing.id,
      existing.asset_number, 'updated', changes);

    await client.query('COMMIT');
    res.json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── Delete one asset ─────────────────────────────────────────────────
//
// Safe in Phase 1 because nothing references an asset yet. From Phase 3
// onward (depreciation entries, maintenance jobs, contracts, transfers,
// disposals) this must refuse an asset with history - those foreign keys
// are RESTRICT, so the database will refuse it in any case, and this
// endpoint should say so before the click rather than after it.
//
// The audit entry is written BEFORE the delete, in the same transaction:
// document_audit_log holds no foreign key to the asset, so the trail
// survives the row it describes. That is the point of a trail.
router.delete('/:id', asyncRoute(async (req, res) => {
  badId(req.params.id, 'asset id');
  const ownerId = ownerIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const params = [ownerId, req.params.id];
    const scope = scopeClause(req, params, 'assets');
    const { rows: found } = await client.query(
      `SELECT id, asset_number, name FROM assets
        WHERE user_id = $1 AND id = $2${scope} FOR UPDATE`, params);
    const asset = found[0];
    if (!asset) throw bad('That asset was not found.', 404);

    await writeAudit(client, ownerId, DOC_TYPE, DOC_TABLE, asset.id,
      asset.asset_number, 'deleted', { name: asset.name });
    await client.query('DELETE FROM assets WHERE user_id = $1 AND id = $2',
      [ownerId, asset.id]);

    await client.query('COMMIT');
    res.json({ ok: true, asset_number: asset.asset_number });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
