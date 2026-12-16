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
const cap = require('../services/asset-capitalisation');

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
// Phase 2 writes the first four, but only through the capitalisation
// endpoints, where the asset, the stock movement and the serial are
// settled together. Set from here they would claim a purchase the stock
// never left, which is exactly the inconsistency this module exists to
// make impossible - so they stay refused, with the way in named.
const CAPITALISE_HERE = 'capitalising it (Asset Register → New Asset → from a purchase or from stock)';
const NOT_YET = {
  purchase_id: CAPITALISE_HERE,
  purchase_item_id: CAPITALISE_HERE,
  product_id: CAPITALISE_HERE,
  serial_id: CAPITALISE_HERE,
  capitalised_from: CAPITALISE_HERE,
  capitalised_at: CAPITALISE_HERE,
  capitalised_by: CAPITALISE_HERE,
  purchase_line_key: CAPITALISE_HERE,
  stock_movement_id: CAPITALISE_HERE,
  purchase_taxable_value: CAPITALISE_HERE,
  purchase_gst_percentage: CAPITALISE_HERE,
  purchase_gst_amount: CAPITALISE_HERE,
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

// ══ Capitalisation helpers (Phase 2) ═════════════════════════════════

// The permitted tax vocabulary. Validated HERE and not by a CHECK
// constraint, deliberately: the list is a tax question the CA has not
// settled, and a list in code is a one-line change where a CHECK on a
// table holding live asset data is a migration. The constraint ships
// once the answer does.
const ITC_TREATMENTS = ['claimed_as_input', 'claimed_as_capital_goods',
  'not_claimed_gst_in_cost', 'blocked_17_5', 'for_review'];
const INTENDED_USES = ['wholly_taxable', 'mixed', 'exempt', 'non_business'];
const PERIOD_RE = /^\d{4}-\d{2}$/;

// Nothing is assumed about the tax position. The default is the flag
// that says a person still has to look at it.
function itcFields(body) {
  const treatment = body.itc_treatment === undefined || body.itc_treatment === null
    || body.itc_treatment === '' ? 'for_review' : String(body.itc_treatment);
  if (!ITC_TREATMENTS.includes(treatment)) {
    throw bad('ITC treatment must be one of: ' + ITC_TREATMENTS.join(', ') + '.');
  }
  let use = body.intended_use === undefined || body.intended_use === null
    || body.intended_use === '' ? null : String(body.intended_use);
  if (use && !INTENDED_USES.includes(use)) {
    throw bad('Intended use must be one of: ' + INTENDED_USES.join(', ') + '.');
  }
  let period = body.itc_claimed_period === undefined || body.itc_claimed_period === null
    || body.itc_claimed_period === '' ? null : String(body.itc_claimed_period).trim();
  if (period && !PERIOD_RE.test(period)) {
    throw bad('The ITC period must be written as YYYY-MM, for example 2026-04.');
  }
  return {
    itc_treatment: treatment,
    intended_use: use,
    itc_claimed_period: period,
    itc_note: optionalText(body.itc_note, 'ITC note', 4000)
  };
}

// Which line of the bill. Three ways to say it, because the form knows
// the key, the purchase list knows the row id, and a script may only
// know the product and which of its lines.
function pickLine(lines, body) {
  if (!lines.length) throw bad('That purchase has no lines to capitalise.');

  if (body.line_key) {
    const hit = lines.find(l => l.line_key === String(body.line_key));
    if (!hit) throw bad('That purchase line is no longer on the bill. Reload and try again.', 409);
    return hit;
  }
  if (body.purchase_item_id) {
    badId(body.purchase_item_id, 'purchase line id');
    const hit = lines.find(l => l.id === String(body.purchase_item_id));
    if (!hit) throw bad('That purchase line is no longer on the bill. Reload and try again.', 409);
    return hit;
  }
  if (body.product_id) {
    badId(body.product_id, 'product id');
    const same = lines.filter(l => l.product_id === String(body.product_id));
    if (!same.length) throw bad('That product is not on this purchase.', 404);
    const idx = body.line_index === undefined ? 0 : Number(body.line_index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= same.length) {
      throw bad(`That product is on ${same.length} line(s) of this bill; line_index must be 0 to ${same.length - 1}.`);
    }
    return same[idx];
  }
  throw bad('Say which line to capitalise: line_key, purchase_item_id, or product_id with line_index.');
}

// ── One capitalisation, start to finish, on the caller's client ──────
//
// Runs entirely inside the route's transaction. Order matters and is the
// order every other document in this application uses: identity checks
// first, then the serial units, then the quantity - so a unit that
// cannot move fails by name rather than as "insufficient stock".
async function capitaliseOne(client, req, { from, purchase, line, lineKey, body }) {
  const ownerId = ownerIdOf(req);
  const itc = itcFields(body);

  // ── What kind of goods ──
  let product = null;
  if (line.product_id) {
    const { rows } = await client.query(
      'SELECT id, name, unit, stock, serial_tracking FROM products WHERE id = $1 AND user_id = $2',
      [line.product_id, ownerId]);
    // Scoped, not trusted to the foreign key: a key only proves the row
    // exists, never that it is this company's.
    if (!rows[0]) throw bad('That product was not found.', 404);
    product = rows[0];
  }
  const serialTracked = !!(product && product.serial_tracking);

  const serialIds = Array.isArray(body.serial_ids) ? body.serial_ids.map(String) : [];
  for (const sid of serialIds) badId(sid, 'serial id');
  if (serialTracked && !serialIds.length) {
    throw bad('This product is tracked unit by unit. Choose which units are being capitalised.');
  }
  if (!serialTracked && serialIds.length) {
    throw bad('This product is not tracked unit by unit, so there are no units to choose.');
  }
  if (new Set(serialIds).size !== serialIds.length) {
    throw bad('The same unit was listed twice.');
  }

  // ── How many ──
  const lineQty = Number(line.quantity) || 0;
  let units;
  if (serialTracked) {
    units = serialIds.length;
  } else if (body.units === undefined || body.units === null || body.units === '') {
    // Off a bill, the default is the whole line: that is what "this line
    // is a machine, not stock" means. Off the shelf there is no sensible
    // default, so it must be said.
    if (from === 'purchase') units = lineQty;
    else throw bad('Say how many units are being issued.');
  } else {
    units = Number(body.units);
  }
  if (!Number.isFinite(units) || units <= 0) {
    throw bad('Units must be a number greater than zero.');
  }
  units = cap.round3(units);
  if (units > lineQty) {
    throw bad(`That purchase line brought in ${lineQty}${product && product.unit ? ' ' + product.unit : ''}; `
      + `${units} cannot be capitalised from it.`);
  }

  // ── Has this already been done ──
  //
  // purchase_line_key is set only when capitalising OFF A BILL, where the
  // line is used up by the act. Issuing from the shelf leaves it NULL on
  // purpose: taking two bolts today and three tomorrow off the same bill
  // is ordinary, and the only real limit there is the balance. A
  // serialised unit is guarded either way by uq_assets_serial and by the
  // one-way AVAILABLE -> IN_USE transition.
  const keyFor = (serialId) => (from !== 'purchase' ? null
    : (serialId ? `${lineKey}:${serialId}` : lineKey));

  if (from === 'purchase') {
    const keys = serialTracked ? serialIds.map(keyFor) : [keyFor(null)];
    const { rows: clash } = await client.query(
      `SELECT asset_number, purchase_line_key FROM assets
        WHERE user_id = $1 AND purchase_line_key = ANY($2) LIMIT 1`, [ownerId, keys]);
    if (clash.length) {
      throw bad(`That purchase line has already been capitalised as ${clash[0].asset_number}.`,
        409, 'already_capitalised');
    }
  }

  // ── The units themselves, before the quantity ──
  let serialRows = [];
  if (serialTracked) {
    if (from === 'purchase') {
      // Capitalising off a bill means capitalising what that bill brought
      // in. A unit from a different purchase would record a cost that is
      // not this unit's.
      const { rows: owned } = await client.query(
        `SELECT id FROM stock_serials
          WHERE user_id = $1 AND id = ANY($2) AND source_type = 'purchase' AND source_id = $3`,
        [ownerId, serialIds, purchase.id]);
      if (owned.length !== serialIds.length) {
        throw bad('One of those units did not come in on this purchase.', 409, 'serial_wrong_purchase');
      }
    }
    serialRows = await cap.serialsSvc.capitaliseSerials(client, ownerId, serialIds, {
      productId: product.id,
      locationId: body.from_location_id || null
    });
  }

  // ── The money, read off the line ──
  const totalMoney = cap.perUnitMoney(line, units);
  const eachMoney = serialTracked ? cap.perUnitMoney(line, 1) : totalMoney;

  // ── Mint the asset(s) ──
  const made = [];
  const targets = serialTracked ? serialRows : [null];

  for (const serial of targets) {
    const money = serialTracked ? eachMoney : totalMoney;
    const synthetic = {
      name: body.name || (product ? product.name : line.product_name),
      category_id: body.category_id,
      location_id: body.location_id,
      vendor_id: body.vendor_id === undefined ? purchase.vendor_id : body.vendor_id,
      vendor_name: body.vendor_name,
      invoice_reference: body.invoice_reference === undefined
        ? purchase.purchase_number : body.invoice_reference,
      purchase_date: body.purchase_date === undefined
        ? isoDay(purchase.purchase_date) : body.purchase_date,
      in_service_date: body.in_service_date,
      serial_number: serial ? serial.serial_no : body.serial_number,
      asset_tag: body.asset_tag,
      notes: body.notes,
      status: body.status,
      purchase_cost: cap.capitalisedCost(money, itc.itc_treatment)
    };
    // Reuses the Phase 1 resolver, so a category, vendor or location from
    // another company is refused here exactly as it is on a hand-typed
    // asset, and the date rules are the same ones.
    const f = await resolveFields(client, req, synthetic, null);

    const clash = await tagClash(client, ownerId, f.asset_tag, null);
    if (clash) {
      throw bad('Tag "' + f.asset_tag + '" is already on ' + clash.asset_number + '.', 409);
    }

    // Drawn in THIS transaction, so a failure leaves no hole in the book.
    const { documentNumber } = await reserveDocumentNumberOn(client, ownerId, DOC_TYPE);

    const { rows } = await client.query(
      `INSERT INTO assets
         (user_id, created_by, asset_number, document_series, name,
          category_id, category_name, asset_tag, serial_number,
          purchase_date, purchase_cost, vendor_id, vendor_name, invoice_reference,
          in_service_date, location_id, status, notes,
          purchase_id, purchase_item_id, product_id, serial_id,
          capitalised_from, capitalised_at, capitalised_by, purchase_line_key,
          purchase_taxable_value, purchase_gst_percentage, purchase_gst_amount,
          itc_treatment, itc_claimed_period, intended_use, itc_note)
       VALUES ($1,$2,$3,'asset',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
               $18,$19,$20,$21,$22,NOW(),$2,$23,$24,$25,$26,$27,$28,$29,$30)
       RETURNING *`,
      [ownerId, req.userId, documentNumber, f.name,
        f.category_id, f.category_name, f.asset_tag, f.serial_number,
        f.purchase_date, f.purchase_cost, f.vendor_id, f.vendor_name, f.invoice_reference,
        f.in_service_date, f.location_id, f.status, f.notes,
        purchase.id, line.id, line.product_id || null, serial ? serial.id : null,
        from, keyFor(serial ? serial.id : null),
        money.taxable_value, money.gst_percentage, money.gst_amount,
        itc.itc_treatment, itc.itc_claimed_period, itc.intended_use, itc.itc_note]);

    made.push(rows[0]);
  }

  // ── The quantity ──
  //
  // One movement of 1 per serialised unit, each naming the unit it moved,
  // which is the shape movePerUnit uses on a purchase. Counted goods net
  // into a single movement. applyStockDelta returns null and writes
  // nothing when the product is not stock-tracked, so "capitalise a
  // service line" needs no special case here.
  if (product) {
    if (serialTracked) {
      for (let i = 0; i < serialRows.length; i++) {
        await moveOutFor(client, ownerId, product, made[i], 1, {
          serialId: serialRows[i].id,
          locationId: body.from_location_id || serialRows[i].location_id || null,
          rate: eachMoney.taxable_value
        });
      }
    } else {
      await moveOutFor(client, ownerId, product, made[0], units, {
        locationId: body.from_location_id || body.location_id || null,
        rate: units ? cap.round2(totalMoney.taxable_value / units) : 0
      });
    }
  }

  // ── The record of how it got there ──
  for (const a of made) {
    await writeAudit(client, ownerId, DOC_TYPE, DOC_TABLE, a.id, a.asset_number, 'created', {
      capitalised_from: from,
      purchase_number: purchase.purchase_number,
      purchase_line: line.product_name,
      units: serialTracked ? 1 : units,
      serial_number: a.serial_number || null,
      taxable_value: a.purchase_taxable_value,
      gst_amount: a.purchase_gst_amount,
      itc_treatment: a.itc_treatment
    });
  }

  return serialTracked ? { assets: made, units: made.length } : { assets: made, units };
}

// The CONSUMPTION movement, and the pointer back to it.
//
// applyStockDelta returns the new balance rather than the movement it
// wrote, and widening its signature is out of scope for this phase - it
// is the single stock engine every document in the application shares.
// The movement is found instead by the asset id it carries, which is
// exact and not a guess: the id was minted moments ago in this
// transaction, so exactly one movement can name it.
async function moveOutFor(client, ownerId, product, asset, qty, opts) {
  const balance = await cap.applyStockDelta(client, ownerId, product.id, -qty, {
    type: 'CONSUMPTION',
    sourceType: 'asset',
    sourceId: asset.id,
    reason: 'Capitalised into the Asset Register',
    unit: product.unit || null,
    rate: opts.rate,
    locationId: opts.locationId || null,
    serialId: opts.serialId || null
  });
  if (balance === null) return null;   // not stock-tracked: nothing moved

  const { rows } = await client.query(
    `SELECT id FROM stock_movements
      WHERE user_id = $1 AND source_type = 'asset' AND source_id = $2
      ORDER BY created_at DESC LIMIT 1`, [ownerId, asset.id]);
  if (rows[0]) {
    await client.query('UPDATE assets SET stock_movement_id = $1 WHERE id = $2 AND user_id = $3',
      [rows[0].id, asset.id, ownerId]);
    asset.stock_movement_id = rows[0].id;
  }
  return rows[0] ? rows[0].id : null;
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
// ══ Capitalisation (Phase 2) ═════════════════════════════════════════
//
// Declared BEFORE '/:id', because Express matches in order and
// '/capitalise/stock' would otherwise be read as an asset whose id is
// the word "capitalise".
//
// Both POSTs do the same three things in one transaction, or none of
// them: mint the asset, take the quantity out of the stock ledger, and
// - for a serialised unit - mark that unit in use. The service holds the
// parts that are shared with routes/purchases.js; the ordering, the
// locks and the audit row are here.

// What a bill still has left to capitalise, so the form can show it
// rather than discovering it on submit.
router.get('/capitalise/purchase/:id', asyncRoute(async (req, res) => {
  badId(req.params.id, 'purchase id');
  const client = await pool.connect();
  try {
    res.json(await cap.purchaseCapitalisationView(client, ownerIdOf(req), req.params.id));
  } finally {
    client.release();
  }
}));

// ── Purchase line → asset ────────────────────────────────────────────
router.post('/capitalise/purchase-line', asyncRoute(async (req, res) => {
  const body = req.body || {};
  const ownerId = ownerIdOf(req);
  badId(body.purchase_id, 'purchase id');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // The bill first, and locked: every later decision reads from it, and
    // a concurrent save of the same purchase must queue behind this rather
    // than re-insert its lines underneath us.
    const { rows: head } = await client.query(
      `SELECT id, purchase_number, purchase_date, vendor_id, vendor_name
         FROM purchases WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [body.purchase_id, ownerId]);
    if (!head.length) throw cap.notFoundPurchase();
    const purchase = head[0];

    const lines = await cap.linesOf(client, ownerId, purchase.id);
    const line = pickLine(lines, body);

    const created = await capitaliseOne(client, req, {
      from: 'purchase',
      purchase,
      line,
      lineKey: line.line_key,
      body
    });

    await client.query('COMMIT');
    res.status(201).json(created);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── Stock on the shelf → asset ("issue for company use") ─────────────
router.post('/capitalise/stock', asyncRoute(async (req, res) => {
  const body = req.body || {};
  const ownerId = ownerIdOf(req);
  // Decision 2A: the purchase line the units came from is REQUIRED. There
  // is no valuation engine in this application - products.default_rate is
  // a selling price - so the only honest cost for a capitalised unit is
  // the bill that brought it in. Asking for it is better than inventing
  // a number that would then be depreciated for years.
  badId(body.purchase_id, 'purchase id');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: head } = await client.query(
      `SELECT id, purchase_number, purchase_date, vendor_id, vendor_name
         FROM purchases WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [body.purchase_id, ownerId]);
    if (!head.length) throw cap.notFoundPurchase();

    const lines = await cap.linesOf(client, ownerId, head[0].id);
    const line = pickLine(lines, body);
    if (!line.product_id) {
      throw bad('That purchase line has no product, so there is no stock to issue from it.');
    }

    const created = await capitaliseOne(client, req, {
      from: 'stock',
      purchase: head[0],
      line,
      lineKey: line.line_key,
      body
    });

    await client.query('COMMIT');
    res.status(201).json(created);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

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

  // The ITC review filter. 'none' means an asset nobody capitalised - one
  // typed in by hand - which has no ITC position to review and is a
  // legitimate thing to ask for separately. Every other value is checked
  // against the same vocabulary the capitalisation routes accept, so a
  // typed query cannot ask for a treatment this application never writes.
  const itc = String(req.query.itc || '').trim();
  if (itc) {
    if (itc === 'none') {
      where += ' AND a.capitalised_from IS NULL';
    } else {
      if (!ITC_TREATMENTS.includes(itc)) throw bad('Unknown ITC filter.');
      params.push(itc);
      where += ` AND a.itc_treatment = $${params.length}`;
    }
  }

  // Where it came from: 'purchase', 'stock', or 'any' for anything that
  // was capitalised at all.
  const from = String(req.query.capitalised || '').trim();
  if (from) {
    if (from === 'any') {
      where += ' AND a.capitalised_from IS NOT NULL';
    } else {
      if (!['purchase', 'stock'].includes(from)) throw bad('Unknown source filter.');
      params.push(from);
      where += ` AND a.capitalised_from = $${params.length}`;
    }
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

// Where a capitalised asset came from, in words rather than uuids: the
// bill it was capitalised off, the product it was issued from, the unit
// that left the shelf. A SECOND query, run only for an asset that has a
// provenance, and deliberately not folded into readAssets(): that one
// draws the whole register, and three more joins on every row of a list
// that has no LIMIT would be paid by every page of it to answer a
// question only the detail page asks.
//
// Every join is scoped on the owner as well as the id, exactly as the
// location join is. A join on the id alone would be a path by which
// another tenant's bill number or product name could be read.
async function readAssetSource(ownerId, assetId) {
  const { rows } = await pool.query(
    `SELECT p.purchase_number, p.purchase_date AS source_bill_date,
            pr.name AS product_name, pr.unit AS product_unit,
            s.serial_no, s.status AS serial_status,
            u.name AS capitalised_by_name
       FROM assets a
       LEFT JOIN purchases p     ON p.id  = a.purchase_id AND p.user_id  = a.user_id
       LEFT JOIN products pr     ON pr.id = a.product_id  AND pr.user_id = a.user_id
       LEFT JOIN stock_serials s ON s.id  = a.serial_id   AND s.user_id  = a.user_id
       LEFT JOIN users u         ON u.id  = a.capitalised_by
      WHERE a.user_id = $1 AND a.id = $2`, [ownerId, assetId]);
  return rows[0] || {};
}

// ── One asset ────────────────────────────────────────────────────────
router.get('/:id', asyncRoute(async (req, res) => {
  badId(req.params.id, 'asset id');
  const params = [ownerIdOf(req), req.params.id];
  const where = 'WHERE a.user_id = $1 AND a.id = $2' + scopeClause(req, params, 'a');
  const rows = await readAssets(where, params);
  if (!rows[0]) throw bad('That asset was not found.', 404);
  const asset = rows[0];
  // Only for an asset that HAS a provenance. A hand-typed one carries no
  // source and must not be made to look as though it does.
  if (asset.capitalised_from || asset.purchase_id || asset.product_id || asset.serial_id) {
    Object.assign(asset, await readAssetSource(ownerIdOf(req), asset.id));
  }
  res.json(asset);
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
      `SELECT * FROM assets
        WHERE user_id = $1 AND id = $2${scope} FOR UPDATE`, params);
    const asset = found[0];
    if (!asset) throw bad('That asset was not found.', 404);

    // ── Reversing a capitalisation ───────────────────────────────────
    //
    // A hand-typed asset is just deleted, as it always was. A CAPITALISED
    // one took quantity out of the stock ledger and may hold a unit in
    // use, and deleting it alone would strand both: the goods would be
    // gone from stock with nothing left saying where they went. So the
    // stock comes back first, in this same transaction.
    //
    // The movement is written, never un-written. The CONSUMPTION row
    // stays and a reversing ADJUSTMENT_IN is added beside it, because the
    // ledger is a history and history does not get edited - the same rule
    // every other document here follows.
    const reversal = { stock_returned: 0, serial_returned: 0 };
    if (asset.capitalised_from && asset.product_id) {
      const { rows: moves } = await client.query(
        `SELECT id, quantity, unit, rate, location_id, serial_id
           FROM stock_movements
          WHERE user_id = $1 AND source_type = 'asset' AND source_id = $2
            AND movement_type = 'CONSUMPTION'`, [ownerId, asset.id]);

      for (const m of moves) {
        await cap.applyStockDelta(client, ownerId, asset.product_id, +Number(m.quantity), {
          type: 'ADJUSTMENT_IN',
          sourceType: 'asset',
          sourceId: asset.id,
          reason: 'Capitalisation reversed — ' + asset.asset_number,
          unit: m.unit || null,
          rate: m.rate == null ? null : Number(m.rate),
          locationId: m.location_id || null,
          serialId: m.serial_id || null
        });
        reversal.stock_returned += Number(m.quantity);
      }

      if (asset.serial_id) {
        const locked = await cap.serialsSvc.lockSerials(client, ownerId, [asset.serial_id]);
        const row = locked.get(asset.serial_id);
        // Only a unit still IN_USE is given back. One that has moved on
        // since is not this reversal's to touch.
        if (row) {
          reversal.serial_returned =
            await cap.serialsSvc.releaseCapitalisedSerials(client, ownerId, [row]);
        }
      }
    }

    await writeAudit(client, ownerId, DOC_TYPE, DOC_TABLE, asset.id,
      asset.asset_number, 'deleted', {
        name: asset.name,
        capitalised_from: asset.capitalised_from || null,
        stock_returned: reversal.stock_returned || null,
        serial_returned: reversal.serial_returned || null
      });
    await client.query('DELETE FROM assets WHERE user_id = $1 AND id = $2',
      [ownerId, asset.id]);

    await client.query('COMMIT');
    res.json({ ok: true, asset_number: asset.asset_number, reversed: reversal });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
