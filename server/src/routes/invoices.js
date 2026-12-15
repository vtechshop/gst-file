// Bespoke transactional endpoints — the three places in the app that do
// multi-step orchestration across several tables and need real Postgres
// transactions (BEGIN/COMMIT/ROLLBACK) rather than the generic
// single-table CRUD router (routes/generic.js):
//   1. POST /:type/save-with-items   — invoice header + line items + stock
//   2. GET  /next-number              — preview of the next number
//      POST /reserve-number           — same answer, for cached pages
//   3. POST /:type/:id/cascade-delete — permanent delete cascade (items +
//                                       HSN + stock reversal)
//
// Frontend call sites: js/invoice-items.js's saveInvoiceWithItems() and
// cascadeInvoiceItemsDelete(), and js/invoice-entry.js's
// generateInvoiceNo(), which reads the preview.
const express = require('express');
const pool = require('../config/pool');
const { syncWarrantiesForInvoice } = require('../services/warranty-sync');
const { reserveDocumentNumberOn } = require('./documents');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');
const { applyInvoiceNumberFormat, invoiceSeriesFormat,
        sequenceFromInvoiceNumber } = require('../utils/invoiceNumberFormat');
const { TABLES } = require('./generic');
const { applyStockDelta } = require('../services/stock-ledger');
// Serial units move with the sale that moves them, in its transaction.
const serialsSvc = require('../services/stock-serials');
const { validateTransportCharge, transportGstAmount, principalGstRate } = require('../utils/validation');
// Old machines taken in part exchange. Recorded against the invoice and its
// lines; deliberately changes no total — see the service's header note.
const { syncReturnAdjustmentsForInvoice } = require('../services/return-adjustments');
const { syncExchangePayment } = require('../services/exchange-payment');

const router = express.Router();
router.use(requireAuth);

function invoiceTable(type) { return type === 'b2b' ? 'b2b_invoices' : 'b2c_invoices'; }

// Which numbering series an invoice belongs to. Anything unrecognised —
// including every invoice saved before series existed — is the shop
// series, which is what those invoices were.
//
// Not restricted to a fixed list: a business that starts selling through
// another channel gets that series numbered and reported without a code
// change.
const DEFAULT_INVOICE_SOURCE = 'offline';
function normaliseSource(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return v || DEFAULT_INVOICE_SOURCE;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function badId(id) {
  if (!UUID_RE.test(id)) { const e = new Error('Invalid invoice id.'); e.status = 400; e.expose = true; throw e; }
}
function hsnTable(type) { return type === 'b2b' ? 'b2b_hsn' : 'b2c_hsn'; }
function badType(type) {
  if (type !== 'b2b' && type !== 'b2c') { const e = new Error('type must be b2b or b2c.'); e.status = 400; e.expose = true; throw e; }
}

// The row-locked stock helper now lives in services/stock-ledger.js, where
// the same statement pair that moves the balance also writes the movement
// explaining it and enforces the negative-stock guard. Re-exported at the
// foot of this file under its original name, so purchases.js and
// sales-returns.js keep importing it from here as they always have.

// ── 1) Save invoice header + line items + stock, one transaction ──
// ── The serial side of a sale ─────────────────────────────────────────
//
// A serialised product is sold by NAME: two units means two numbers, and
// the count must match the quantity exactly. Anything else would put stock
// out of the door that no unit accounts for.
//
// Which units an invoice sold is read from the INVOICE HEADER, never from
// its line rows — save-with-items deletes and re-inserts every line, so
// invoice_items.id is a different value after each edit. On an edit the
// payload says which units the invoice now sells and the database says
// which it sold before, so the ones to give back are the difference
// between two explicit lists. Nothing is chosen for the user.
async function planInvoiceSerials(client, userId, items) {
  const productIds = items.map(i => i.product_id).filter(Boolean);
  const tracked = await serialsSvc.serialTrackedProducts(client, userId, productIds);
  if (!tracked.size) return null;

  const wanted = [];
  const seen = new Map();
  for (const [index, item] of items.entries()) {
    if (!item.product_id || !tracked.has(item.product_id)) continue;
    const where = `Line ${index + 1} ("${item.product_name || 'product'}")`;
    const serials = serialsSvc.readSerialList(item.serials, { where });
    const quantity = Number(item.quantity) || 0;
    if (serials.length !== quantity) {
      const e = new Error(
        `${where} is serial-tracked: ${quantity} sold needs exactly ${quantity} serial `
        + `number${quantity === 1 ? '' : 's'}, but ${serials.length} `
        + `${serials.length === 1 ? 'was' : 'were'} selected.`);
      e.status = 409; e.expose = true; throw e;
    }
    for (const value of serials) {
      const key = serialsSvc.serialKey(value);
      if (seen.has(key)) {
        const e = new Error(`Serial "${value}" is on more than one line of this invoice.`);
        e.status = 409; e.expose = true; throw e;
      }
      seen.set(key, item.product_id);
    }
    wanted.push({ productId: item.product_id, serials });
  }
  return { wanted, keys: seen };
}

async function applyInvoiceSerials(client, userId, type, invoiceId, plan) {
  const sold = await serialsSvc.serialsSoldBy(client, userId, type, invoiceId);
  const soldByKey = new Map(sold.map(r => [serialsSvc.serialKey(r.serial_no), r]));

  if (!plan) {
    // Nothing serialised now; anything this invoice used to sell is given
    // back, because the invoice no longer says it sold it.
    if (sold.length) await serialsSvc.unsellSerials(client, userId, sold);
    return { sold: [], released: sold };
  }

  const dropped = sold.filter(r => !plan.keys.has(serialsSvc.serialKey(r.serial_no)));
  if (dropped.length) await serialsSvc.unsellSerials(client, userId, dropped);

  const soldNow = [];
  for (const line of plan.wanted) {
    const fresh = line.serials.filter(v => !soldByKey.has(serialsSvc.serialKey(v)));
    if (!fresh.length) continue;
    const rows = await serialsSvc.sellSerials(client, userId, {
      productId: line.productId, serials: fresh, sourceType: type, sourceId: invoiceId
    });
    soldNow.push(...rows);
  }
  return { sold: soldNow, released: dropped };
}

// -- Invoice numbering ------------------------------------------------
//
// An invoice number is issued by the server and only by the server. The
// browser has no say in it: the field on the page is a read-only preview,
// and whatever number a payload happens to carry is discarded on the way
// in (see the save route below). That is what makes the number on a saved
// invoice trustworthy - it was computed from this database, inside the
// transaction that wrote the invoice.
//
// Which numbers count as taken: only this user's, and only in this series.
// Two series may legitimately both hold a 5 - they are different documents
// in different books, and GSTR-1 reports them as such. Soft-deleted rows
// still count, because a deleted invoice's number must never be reissued.
async function takenNumbersFor(client, userId, series) {
  const [{ rows: b2bRows }, { rows: b2cRows }] = await Promise.all([
    client.query('SELECT invoice_number FROM b2b_invoices WHERE user_id = $1 AND invoice_source = $2', [userId, series]),
    client.query('SELECT invoice_number FROM b2c_invoices WHERE user_id = $1 AND invoice_source = $2', [userId, series])
  ]);
  return new Set([...b2bRows, ...b2cRows].map(r => (r.invoice_number || '').toUpperCase()));
}

// Where this series' counter stands, and how it writes its numbers.
//
// The offline series keeps using invoice_number_format and
// invoice_current_sequence - the format and counter that existed before
// series did - so a business already numbering 138, 139, 140 carries on at
// 141. Every other series reads its own entry in invoice_series_formats /
// invoice_series_sequences.
function seriesState(profile, series) {
  const seriesSeqs = (profile && profile.invoice_series_sequences) || {};
  const stored = series === DEFAULT_INVOICE_SOURCE
    ? (profile && profile.invoice_current_sequence)
    : seriesSeqs[series];
  return {
    format: invoiceSeriesFormat(profile, series),
    seq: Math.max(1, parseInt(stored, 10) || 1)
  };
}

// The next free number in a series, and the sequence value that produced
// it. The counter is only a starting point: the scan walks forward past
// anything already issued, so a counter that has fallen behind the saved
// invoices - however it got there - heals itself on the next invoice
// instead of colliding. It is never walked backwards, because a number
// that was issued and then deleted must not come round again.
function nextFreeNumber(profile, series, taken) {
  const { format, seq: start } = seriesState(profile, series);
  let seq = start;
  let candidate = applyInvoiceNumberFormat(format, seq);
  let guard = 0;
  while (taken.has(candidate.toUpperCase()) && guard < 100000) {
    seq++;
    candidate = applyInvoiceNumberFormat(format, seq);
    guard++;
  }
  // A format with no # in it cannot count, so uniqueness is bought the
  // only other way available rather than handing out a duplicate.
  if (guard >= 100000) candidate = candidate + '-' + Date.now();
  return { invoiceNumber: candidate, seq, format };
}

const PROFILE_NUMBERING_COLS =
  'invoice_number_format, invoice_current_sequence, invoice_series_sequences, invoice_series_formats';

// What the next invoice in this series WOULD be. Reads only - no lock, no
// counter movement - so the page can show it, redraw it and refresh it as
// often as it likes without consuming anything.
async function previewInvoiceNumberOn(client, userId, series) {
  const { rows } = await client.query(
    `SELECT ${PROFILE_NUMBERING_COLS} FROM profiles WHERE id = $1`, [userId]);
  return nextFreeNumber(rows[0], series, await takenNumbersFor(client, userId, series));
}

// Issue the number, inside the caller's transaction.
//
// The profile row is locked FIRST, which serializes concurrent issues for
// this user: the taken-numbers scan only runs once that lock is held, so
// two simultaneous saves can never both read the same "next" number before
// either commits. Reading before locking would reopen exactly the race
// this exists to close.
//
// The counter moves on the caller's client, so it moves if and only if the
// caller's transaction commits. An invoice that fails to save - a serial
// mismatch, a stock guard, a dropped connection - leaves the counter where
// it was, and the number it nearly took goes to the next invoice instead.
// Where this series' counter is left pointing. The offline series keeps
// using the column that existed before series did; every other series has its
// own entry. One writer, so the two numbering modes cannot disagree about
// where the counter lives.
async function setSeriesCounterOn(client, userId, series, next) {
  if (series === DEFAULT_INVOICE_SOURCE) {
    await client.query('UPDATE profiles SET invoice_current_sequence = $1 WHERE id = $2',
      [next, userId]);
  } else {
    await client.query(
      `UPDATE profiles
          SET invoice_series_sequences = COALESCE(invoice_series_sequences, '{}'::jsonb) || jsonb_build_object($1::text, $2::int)
        WHERE id = $3`, [series, next, userId]);
  }
}

async function assignInvoiceNumberOn(client, userId, series) {
  const { rows } = await client.query(
    `SELECT ${PROFILE_NUMBERING_COLS} FROM profiles WHERE id = $1 FOR UPDATE`, [userId]);
  const issued = nextFreeNumber(rows[0], series, await takenNumbersFor(client, userId, series));
  await setSeriesCounterOn(client, userId, series, issued.seq + 1);
  return issued;
}

// A number the user typed, for an invoice being created in Manual mode.
//
// Manual is a choice about THIS invoice, not a mode the business is left in:
// the page returns to Automatic for the next one. What the typed number does
// leave behind is where the book now stands - type 1 and the next automatic
// number is 2, even if the counter had wandered to 7. That is the whole point
// of typing it, and it is why this moves the counter rather than merely
// allowing the number through.
//
// The counter is set, not raised: a lower number is a correction, and
// refusing to follow it downwards would mean the automatic sequence quietly
// disagreed with the book the business is actually keeping. Nothing can
// collide as a result, because the automatic side scans the numbers already
// issued and walks past them.
//
// Everything here runs on the caller's client, under the same profile-row
// lock the automatic path takes, and therefore commits or rolls back with the
// invoice itself.
async function applyManualInvoiceNumberOn(client, userId, series, raw) {
  // Trimmed before it is judged OR stored, so a stray space cannot make two
  // numbers that look identical fail to match each other later.
  const number = String(raw == null ? '' : raw).trim();
  if (!number) {
    const e = new Error('Enter an invoice number, or switch back to automatic numbering.');
    e.status = 400; e.expose = true; e.code = 'invoice_number_required'; throw e;
  }

  const { rows } = await client.query(
    `SELECT ${PROFILE_NUMBERING_COLS} FROM profiles WHERE id = $1 FOR UPDATE`, [userId]);

  // Only this series' numbers are "taken" - two books may legitimately both
  // hold a 5. Compared case-insensitively, as the automatic side compares.
  const taken = await takenNumbersFor(client, userId, series);
  if (taken.has(number.toUpperCase())) {
    const e = new Error(`Invoice number ${number} already exists in this series.`);
    e.status = 409; e.expose = true; e.code = 'invoice_number_taken'; throw e;
  }

  // Where the book stands now. A number that did not come out of this
  // series' format carries no sequence to read, so the counter is left
  // exactly where it was rather than being moved on a guess.
  const { format } = seriesState(rows[0], series);
  const seq = sequenceFromInvoiceNumber(format, number);
  if (seq !== null) await setSeriesCounterOn(client, userId, series, seq + 1);

  return { invoiceNumber: number, seq, format };
}

// Documents that name an invoice by its NUMBER as well as by its id.
//
// Every one of them links by id too, so a renumber never breaks a
// relationship. What it would break is the text: an e-way bill filed with the
// portal, a credit note's "original invoice", a revised invoice, a GSTR-1
// 11B adjustment or a warranty certificate would go on naming a number the
// invoice no longer carries. Those copies are deliberate historical
// snapshots - schema.sql says so beside advance_adjustments - and rewriting
// them would alter records that have already been filed or handed out.
//
// So the number is not changed once any of them exists. That is a refusal,
// not a silent rewrite and not a guess: the caller is told exactly which
// documents are in the way.
const INVOICE_NUMBER_REFERENCES = [
  { table: 'eway_bills', column: 'invoice_id', label: 'e-way bill' },
  { table: 'sales_returns', column: 'original_invoice_id', label: 'sales return' },
  { table: 'revised_invoices', column: 'original_invoice_id', label: 'revised invoice' },
  { table: 'cdn_notes', column: 'original_invoice_id', label: 'credit/debit note' },
  { table: 'advance_adjustments', column: 'invoice_id', label: 'advance adjustment' },
  { table: 'warranties', column: 'invoice_id', label: 'warranty record' }
];

// Matched on the id alone. The id is a UUID and unique across both invoice
// tables, so this needs no guess about how each table spells which table the
// invoice came from, and a table an older database has not got is skipped.
async function documentsNamingInvoice(client, userId, invoiceId) {
  const found = [];
  for (const ref of INVOICE_NUMBER_REFERENCES) {
    const { rows: exists } = await client.query('SELECT to_regclass($1) AS t', ['public.' + ref.table]);
    if (!exists[0].t) continue;
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${ref.table} WHERE user_id = $1 AND ${ref.column} = $2`,
      [userId, invoiceId]);
    if (rows[0].n > 0) found.push(`${rows[0].n} ${ref.label}${rows[0].n === 1 ? '' : 's'}`);
  }
  return found;
}

// Changing the number on an invoice that already exists.
//
// Returns the new number when there is one to write, or null when the user
// sent the number it already has - in which case nothing is written and the
// counter is left alone, so re-saving an invoice unchanged is free.
//
// Runs on the caller's client, inside the save's transaction: the number, the
// counter and the invoice itself commit together or not at all.
async function renameInvoiceNumberOn(client, userId, type, editId, raw) {
  const number = String(raw == null ? '' : raw).trim();
  if (!number) {
    const e = new Error('Enter an invoice number, or switch back to automatic numbering.');
    e.status = 400; e.expose = true; e.code = 'invoice_number_required'; throw e;
  }

  // The row being renamed, locked for the rest of this transaction. Its own
  // series is read from the database rather than taken from the payload: the
  // book an invoice belongs to is not something a rename gets to change.
  const { rows: current } = await client.query(
    `SELECT invoice_number, invoice_source FROM ${invoiceTable(type)}
      WHERE id = $1 AND user_id = $2 FOR UPDATE`, [editId, userId]);
  if (!current.length) { const e = new Error('Invoice not found.'); e.status = 404; e.expose = true; throw e; }
  if (current[0].invoice_number === number) return null;

  const series = normaliseSource(current[0].invoice_source);

  // Nothing else may already be naming it - see the note above.
  const naming = await documentsNamingInvoice(client, userId, editId);
  if (naming.length) {
    const e = new Error(
      `This invoice's number cannot be changed: ${naming.join(', ')} already name it. `
      + 'Those records keep the number as it was issued, and rewriting them would change '
      + 'documents that have already been filed or given to a customer.');
    e.status = 409; e.expose = true; e.code = 'invoice_number_referenced'; throw e;
  }

  // Free within this series, with the invoice being renamed excluded from
  // the comparison against itself.
  for (const t of ['b2b_invoices', 'b2c_invoices']) {
    const params = [userId, number, series];
    let where = 'user_id = $1 AND UPPER(invoice_number) = UPPER($2) AND invoice_source = $3';
    if (t === invoiceTable(type)) { params.push(editId); where += ` AND id <> $${params.length}`; }
    const { rows: clash } = await client.query(`SELECT 1 FROM ${t} WHERE ${where} LIMIT 1`, params);
    if (clash.length) {
      const e = new Error(`Invoice number ${number} already exists in this series.`);
      e.status = 409; e.expose = true; e.code = 'invoice_number_taken'; throw e;
    }
  }

  // The book follows the number that was actually issued, exactly as it does
  // when one is typed on a new invoice. A number that did not come out of
  // this series' format carries no sequence to read, so the counter stays.
  const { rows: prof } = await client.query(
    `SELECT ${PROFILE_NUMBERING_COLS} FROM profiles WHERE id = $1 FOR UPDATE`, [userId]);
  const { format } = seriesState(prof[0], series);
  const seq = sequenceFromInvoiceNumber(format, number);
  if (seq !== null) await setSeriesCounterOn(client, userId, series, seq + 1);

  return number;
}

// Reclassifying a saved invoice (B2B <-> B2C) moves it to the other table,
// which is an INSERT - but it is the same invoice and it keeps its own
// number. The number is read from the row being moved, in this database,
// so nothing is taken on trust from the payload beyond which row it is.
async function numberOfMovedInvoice(client, userId, movedFrom) {
  if (!movedFrom || typeof movedFrom !== 'object') return null;
  const { type, id } = movedFrom;
  if (type !== 'b2b' && type !== 'b2c') return null;
  badId(id);
  const { rows } = await client.query(
    `SELECT invoice_number FROM ${invoiceTable(type)} WHERE id = $1 AND user_id = $2`,
    [id, userId]);
  if (!rows.length) {
    const e = new Error('The invoice being reclassified no longer exists.');
    e.status = 404; e.expose = true; throw e;
  }
  return rows[0].invoice_number;
}

router.post('/:type/save-with-items', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const type = req.params.type;
  const table = invoiceTable(type);
  const { editId, header, items, movedFrom, numberingMode } = req.body;
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    const e = new Error('Invoice header is missing or malformed.'); e.status = 400; e.expose = true; throw e;
  }
  if (!Array.isArray(items) || !items.length) {
    const e = new Error('Add at least one product with a quantity and rate.'); e.status = 400; e.expose = true; throw e;
  }
  if (editId) badId(editId);

  // B2B or B2C follows the customer's GST Number: a B2B invoice names the
  // registered customer's GSTIN, a B2C invoice names none. The invoice page
  // keeps the two in step as the user types; this refuses the combination
  // whoever sent it, before anything is written. An edit whose payload does
  // not mention gst_number is not changing it, so only a create, or a payload
  // that sets it, is judged.
  if (!editId || Object.prototype.hasOwnProperty.call(header, 'gst_number')) {
    const gstNumber = String(header.gst_number == null ? '' : header.gst_number).trim();
    if (type === 'b2b' && !gstNumber) {
      const e = new Error('A B2B invoice needs the customer\'s GST Number. Enter it, or save the invoice as B2C.');
      e.status = 400; e.expose = true; e.code = 'b2b_gstin_required'; throw e;
    }
    if (type === 'b2c' && gstNumber) {
      const e = new Error('A B2C invoice cannot carry a GST Number. Clear it, or save the invoice as B2B.');
      e.status = 400; e.expose = true; e.code = 'b2c_gstin_not_allowed'; throw e;
    }
  }

  // Whatever the client sends, the stored series is lower-cased and
  // never blank, so 'Online', 'online' and ' Online ' are one series and
  // an omitted source is the shop series.
  if (Object.prototype.hasOwnProperty.call(header, 'invoice_source')) {
    header.invoice_source = normaliseSource(header.invoice_source);
  }

  // Transport charge: checked here, and its tax DERIVED here.
  //
  // The charge is the only part of this the browser gets to decide. The
  // 18% on it is computed from the charge that just passed validation, so
  // a client that sends a charge of 1000 with a tax of 5000 - or with no
  // tax at all - stores 180 either way. Absent from the payload means the
  // caller is not touching transport, which is not the same as clearing it,
  // so nothing is written and an existing charge survives the save.
  if (Object.prototype.hasOwnProperty.call(header, 'transport_charge')) {
    const check = validateTransportCharge(header.transport_charge);
    if (!check.valid) {
      const e = new Error(check.error); e.status = 400; e.expose = true; throw e;
    }
    // The rate comes from the LINE ITEMS being stored, not from the caller:
    // delivery is taxed at the principal supply's rate, and letting the
    // browser name that rate would let it choose its own tax.
    const rate = principalGstRate(items);
    // The supply type goes in because this figure sits on the same row as
    // the cgst/sgst/igst columns and has to be the same tax they carry: an
    // intra-state charge is taxed as two halves, so its tax is the sum of
    // them. See transportGstAmount(). A payload that names no supply type
    // gets the single-step rounding this has always used.
    const gst = transportGstAmount(check.value, rate, header.supply_type);
    if (check.value > 0 && gst === null) {
      const e = new Error(
        'Transport is taxed at the rate of the principal supply, and this invoice does not have '
        + 'a single one — its products carry more than one GST rate (or it has no taxable product). '
        + 'Bill the delivery on its own invoice, or split the products.');
      e.status = 400; e.expose = true; e.code = 'transport_rate_indeterminate'; throw e;
    }
    header.transport_charge = check.value;
    header.transport_gst_amount = gst;
  } else {
    // Never writable on its own: the tax exists only as a function of the
    // charge, so a payload naming it without the charge is refused rather
    // than quietly storing a figure nothing derived.
    delete header.transport_gst_amount;
  }

  // Which numbering this invoice is being created under. Automatic unless
  // the caller says otherwise, so a payload that says nothing - including one
  // from an older page - is numbered by the server exactly as before.
  const manualNumbering = numberingMode === 'manual';
  // The typed number is read here and then removed from the header on every
  // path, so the column is never written from the payload directly: an edit
  // keeps the number the invoice already has, and a create is given one below
  // - either issued from this database or the typed one, once it has been
  // judged against it.
  const typedNumber = header.invoice_number;
  delete header.invoice_number;

  const headerCols = TABLES[table].columns.filter(c => c !== 'id' && c !== 'user_id' && header && Object.prototype.hasOwnProperty.call(header, c));
  const itemCols = TABLES.invoice_items.columns.filter(c => !['id','user_id','invoice_id','invoice_type','sort_order','created_at','updated_at'].includes(c));

  // ── Every billed line names a unit ──
  //
  // The browser makes the person choose one and refuses to save without it.
  // This is the same rule where it cannot be skipped: a caller that posts
  // straight to the API gets the same answer as the form does.
  //
  // Scoped to THIS route on purpose. invoice_items is also written by backup
  // restore, sales returns, credit/debit notes and the generic CRUD, and a
  // rule there would refuse to restore a backup of invoices raised before
  // any of this existed. /invoices/:type/save-with-items is the New Invoice
  // form and has exactly one caller.
  //
  // The test is the VALUE and nothing else, which is exactly the rule the
  // grid applies (itemsUnitIsRequired / unitError in invoice-items.js). The
  // browser once also tracked whether a person had re-picked the unit by
  // hand; that described what happened on a screen, which a direct caller
  // could simply assert, so it never protected anything here and no longer
  // exists anywhere. Nothing transient reaches the database, so nothing has
  // to be stripped before the insert and no column is needed for any of this.
  for (let i = 0; i < (items || []).length; i++) {
    const it = items[i] || {};
    const named = String(it.product_name == null ? '' : it.product_name).trim();
    if (!named) continue;                      // a blank spare row, ignored as before
    if (!String(it.unit == null ? '' : it.unit).trim()) {
      const e = new Error('Line ' + (i + 1) + ' ("' + named + '") has no unit. Every invoice '
        + 'line must name the unit its quantity is counted in (UQC).');
      e.status = 400; e.expose = true; e.code = 'item_unit_required'; throw e;
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let invoiceId = editId;
    let invoiceNumber = null;
    let oldItems = [];
    // Checked before the first write: a mismatched selection must leave the
    // invoice, the stock and the units exactly as they were.
    const serialPlan = await planInvoiceSerials(client, req.userId, items);

    if (editId) {
      // An existing invoice keeps its number unless the user explicitly chose
      // Manual and sent a different one. Judged before anything is written,
      // and written in the same statement as the rest of the edit.
      const renamedTo = manualNumbering
        ? await renameInvoiceNumberOn(client, req.userId, type, editId, typedNumber)
        : null;
      const editCols = renamedTo === null ? headerCols : headerCols.concat('invoice_number');
      const values = editCols.map(c => (c === 'invoice_number' ? renamedTo : header[c]));
      const setClause = editCols.map((c, i) => `${c} = $${i + 1}`).join(',');
      const { rows } = await client.query(
        `UPDATE ${table} SET ${setClause} WHERE id = $${values.length + 1} AND user_id = $${values.length + 2} RETURNING id, invoice_number`,
        [...values, editId, req.userId]
      );
      if (!rows.length) { const e = new Error('Invoice not found.'); e.status = 404; e.expose = true; throw e; }
      invoiceId = rows[0].id;
      invoiceNumber = rows[0].invoice_number;

      const { rows: oldRows } = await client.query(
        'SELECT product_id, quantity FROM invoice_items WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3',
        [editId, type, req.userId]
      );
      oldItems = oldRows;
    } else {
      // Issued inside this transaction, so the counter advances only if the
      // invoice below actually commits - and under the profile-row lock, so
      // two simultaneous creates cannot land on the same number.
      const series = normaliseSource(header.invoice_source);
      const moved = await numberOfMovedInvoice(client, req.userId, movedFrom);
      if (moved) {
        invoiceNumber = moved;
      } else if (manualNumbering) {
        invoiceNumber = (await applyManualInvoiceNumberOn(client, req.userId, series, typedNumber)).invoiceNumber;
      } else {
        invoiceNumber = (await assignInvoiceNumberOn(client, req.userId, series)).invoiceNumber;
      }
      const payload = { ...header, invoice_number: invoiceNumber, user_id: req.userId };
      const cols = headerCols.concat('invoice_number', 'user_id');
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
      const values = cols.map(c => payload[c]);
      const { rows } = await client.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders}) RETURNING id`, values);
      invoiceId = rows[0].id;
    }

    await client.query('DELETE FROM invoice_items WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3', [invoiceId, type, req.userId]);

    const savedItems = [];
    const newQtyByProduct = {};
    // What the ledger records each movement was counted and priced in,
    // gathered from the lines as they are written.
    const unitByProduct = {};
    const rateByProduct = {};
    for (let i = 0; i < items.length; i++) {
      const payload = { ...items[i], user_id: req.userId, invoice_id: invoiceId, invoice_type: type, sort_order: i };
      const cols = itemCols.concat(['user_id', 'invoice_id', 'invoice_type', 'sort_order']).filter(c => Object.prototype.hasOwnProperty.call(payload, c));
      const placeholders = cols.map((_, j) => `$${j + 1}`).join(',');
      const values = cols.map(c => payload[c]);
      const { rows: itemRows } = await client.query(
        `INSERT INTO invoice_items (${cols.join(',')}) VALUES (${placeholders}) RETURNING id`, values);
      // Kept for the warranty sync below: the register stores the line's id,
      // and every save re-creates these rows with new ones.
      savedItems.push({ ...payload, id: itemRows[0].id });
      if (payload.product_id) {
        newQtyByProduct[payload.product_id] = (newQtyByProduct[payload.product_id] || 0) + (+payload.quantity || 0);
        unitByProduct[payload.product_id] = payload.unit;
        rateByProduct[payload.product_id] = payload.rate;
      }
    }

    // The units this invoice sells, settled BEFORE the quantity moves.
    // Order matters for the message the user gets: run the other way round,
    // a sale of a unit that is already sold fails as "insufficient stock",
    // which is true but useless — the person needs to be told WHICH serial
    // is unavailable, not that the shelf is empty.
    const serials = await applyInvoiceSerials(client, req.userId, type, invoiceId, serialPlan);

    // Serialised goods move a unit at a time so each movement can name the
    // unit it moved; a counted product nets, exactly as before. One row of
    // three can only carry one serial_id, which is why three units bought
    // are three movements of one.
    //
    // The arithmetic is identical either way — three of one come to the
    // same balance as one of three — and it is the SAME applyStockDelta.
    // There is no second stock engine here.
    for (const row of serials.sold || []) {
      await applyStockDelta(client, req.userId, row.product_id, -1, {
        type: 'SALE', sourceType: type, sourceId: invoiceId, serialId: row.id
      });
    }
    for (const row of serials.released || []) {
      await applyStockDelta(client, req.userId, row.product_id, 1, {
        type: 'SALE', sourceType: type, sourceId: invoiceId, serialId: row.id,
        reason: 'Serial removed from the invoice', locationId: row.location_id || null
      });
    }
    // Those products are accounted for one unit at a time above; netting
    // their quantity again below would move the same goods twice.
    const serialProducts = new Set(
      (serialPlan ? serialPlan.wanted.map(l => l.productId) : [])
        .concat([...(serials.sold || []), ...(serials.released || [])].map(r => r.product_id)));

    const oldQtyByProduct = {};
    oldItems.forEach(r => { if (r.product_id) oldQtyByProduct[r.product_id] = (oldQtyByProduct[r.product_id] || 0) + (+r.quantity || 0); });

    const productIds = new Set([...Object.keys(oldQtyByProduct), ...Object.keys(newQtyByProduct)]);
    for (const pid of productIds) {
      if (serialProducts.has(pid)) continue;
      // A sale decrements stock — delta here is "more sold" (positive =
      // stock should go down), so it's applied negated, same sign
      // convention the old client-side applyStockDeltaForSave() used.
      const delta = (newQtyByProduct[pid] || 0) - (oldQtyByProduct[pid] || 0);
      // One movement per product per save, carrying the NET change. On a
      // first save that net IS the whole quantity; on an edit from 5 to 8
      // it is the extra 3. Re-saving an unchanged invoice gives a delta of
      // zero and writes no row at all - a stronger idempotency guarantee
      // than a reversal pair that merely nets to zero.
      if (delta) await applyStockDelta(client, req.userId, pid, -delta, {
        type: 'SALE', sourceType: type, sourceId: invoiceId,
        unit: unitByProduct[pid], rate: rateByProduct[pid]
      });
    }

    // ── Warranty register ──
    // Inside the transaction and after the lines exist, so a warranty can
    // only survive if the invoice did, and a number drawn here rolls back
    // with it. Reconciles rather than inserts, so saving the same invoice
    // twice cannot produce a second record for a line.
    //
    // Descriptive only: it reads the lines and writes to warranties, and
    // moves no total, tax column, sequence, payment or stock quantity.
    const warranty = await syncWarrantiesForInvoice(
      client, req.userId, type, invoiceId, header, savedItems, reserveDocumentNumberOn);

    // ── Old machines taken in part exchange ──
    // Inside the transaction and after the lines exist, for the same
    // reason the warranty register is: the rows address a line by
    // position, and invoice_items.id is new after every save.
    //
    // Under record_only — the production default — every total above this
    // line was computed without any knowledge of a trade-in and is left
    // exactly as it was. Under net_of_exchange the deduction has already
    // been applied to the LINES, and the block below checks that the
    // header the browser sent actually follows from them.
    const returnAdjustments = await syncReturnAdjustmentsForInvoice(
      client, req.userId, type, invoiceId, req.body, savedItems, process.env);

    // ── The header must follow from the lines ──
    //
    // The browser computes the header totals and this route stores them.
    // That is long-standing behaviour and is not changed here, but a
    // deduction is exactly the place where a wrong header is a wrong tax
    // return, so when one has been applied the arithmetic is checked
    // against the rows that were actually stored.
    //
    // taxable_amount is the sum of the stored lines plus the transport
    // charge. The lines already carry the deduction, so no term for it
    // appears here: if the browser deducted twice, or deducted without
    // reducing a line, or sent the pre-deduction header, the sums part
    // company and the invoice is refused rather than filed.
    if (returnAdjustments && returnAdjustments.appliedTotal > 0) {
      const r2v = n => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
      const byKey = returnAdjustments.byKey || {};

      // ── Did the credit actually come off the line? ──
      //
      // Without this the browser could send full-price lines while the
      // server wrote applied_adjustment > 0, and the header check below
      // would still pass because header and lines would agree with each
      // other - both at the undeducted figure. The invoice would then
      // claim a deduction it never made, and GSTR-1 would bill the full
      // value. So the base is re-derived here from quantity, rate and
      // discount, which are the line's own stored fields, exactly as
      // lineTaxableValue() does it, and the credit subtracted.
      (savedItems || []).forEach((it, idx) => {
        const credit = r2v(byKey[String(idx)] || 0);
        if (credit <= 0) return;
        const gross = (+it.quantity || 0) * (+it.rate || 0);
        const base = r2v(gross * (1 - (+it.discount_percentage || 0) / 100));
        const want = r2v(Math.max(0, base - credit));
        const got = r2v(it.taxable_value);
        if (Math.abs(want - got) > 0.01) {
          const e = new Error(
            'A machine taken in exchange was credited against line ' + (idx + 1)
            + ', but that line still bills ' + got.toFixed(2) + ' where it should bill '
            + want.toFixed(2) + ' (' + base.toFixed(2) + ' less ' + credit.toFixed(2)
            + '). Nothing was saved.');
          e.status = 400; e.expose = true; e.code = 'return_adjustment_line_mismatch';
          throw e;
        }
      });

      const lineSum = r2v((savedItems || []).reduce((s, it) => s + (+it.taxable_value || 0), 0));
      const transport = r2v(header.transport_charge);
      const expected = r2v(lineSum + transport);
      const sent = r2v(header.taxable_amount);
      // One paisa of slack, and no more: the browser and this route round
      // the same figures the same way, so anything larger is a real
      // disagreement rather than a rounding artefact.
      if (Math.abs(expected - sent) > 0.01) {
        const e = new Error(
          'This invoice records a machine taken in exchange, and its taxable value does not match '
          + 'its own lines: the lines total ' + expected.toFixed(2) + ' but the invoice claims '
          + sent.toFixed(2) + '. Nothing was saved. Reload the invoice and enter it again.');
        e.status = 400; e.expose = true; e.code = 'return_adjustment_total_mismatch';
        throw e;
      }
    }

    // ── The old machine is money the customer has already given ──
    //
    // Under record_only the totals above are untouched and GST is charged on
    // the full value, which is what Rule 27 requires. What the customer
    // actually still owes is nevertheless smaller, by the value of the
    // machine they handed over, so that value is written to the payments
    // ledger as consideration received.
    //
    // This moves the BALANCE, never the tax. The invoice still declares its
    // full taxable value and GST to the department; only Paid and Balance
    // change, and they change through the same function every cash receipt
    // goes through, so no second definition of "paid" is created.
    //
    // Under net_of_exchange it writes nothing: the value is already off the
    // taxable amount there, and counting it again would give it away twice.
    const exchange = await syncExchangePayment(client, {
      userId: req.userId,
      createdBy: req.userId,
      type,
      invoiceId,
      invoiceDate: (header && header.invoice_date) || null,
      returnAdjustments
    });

    await client.query('COMMIT');
    res.json({ invoiceId, invoiceNumber, warranty, serials, returnAdjustments, exchange });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// -- 2) What the next invoice number WOULD be -------------------------
//
// Preview only. Numbering is automatic and the page's Invoice Number box
// is read-only, so this exists to fill that box - and to refill it after
// each save, when the counter has moved. It takes no lock and advances
// nothing, so opening the page, switching series or leaving a draft
// unsaved cannot consume a number or leave a gap.
//
// The number that actually gets stored is issued by the save itself
// (assignInvoiceNumberOn, above), from this same arithmetic. The two can
// only differ if someone else saves in between, which is exactly when the
// preview SHOULD be stale - and the save, not the preview, decides.
router.get('/next-number', asyncRoute(async (req, res) => {
  const series = normaliseSource(req.query && req.query.source);
  const client = await pool.connect();
  try {
    const { invoiceNumber, format } = await previewInvoiceNumberOn(client, req.userId, series);
    res.json({ invoiceNumber, source: series, format });
  } finally {
    client.release();
  }
}));

// Kept for older pages still cached in a browser, which call this before
// saving. It used to hand out a number AND advance the counter, which is
// how a save that then failed could burn a number. It now answers exactly
// what GET /next-number answers and changes nothing: the save issues the
// real number regardless of what the caller sends, so an old page saves
// correctly and a counter can no longer move without an invoice behind it.
router.post('/reserve-number', asyncRoute(async (req, res) => {
  const series = normaliseSource(req.body && req.body.source);
  const client = await pool.connect();
  try {
    const { invoiceNumber, format } = await previewInvoiceNumberOn(client, req.userId, series);
    res.json({ invoiceNumber, source: series, format });
  } finally {
    client.release();
  }
}));

// ── 2b) Bulk-move a set of invoices into one numbering series ──
//
// The one-time tool for a business that was already running two books
// before the app could record which was which — website orders 4 to 25
// sitting in the shop series because that is where the migration
// defaulted every existing invoice. Opening twenty-two invoices to
// change one field each is not a reasonable way to correct that.
//
// The ids are chosen on the client, where the invoice-number ordering
// lives (js/utils.js's compareInvoiceNumbers, the same comparator the
// GSTR-1 export uses to decide a series' from/to range) — so the range
// the operator previewed is exactly the set that moves, with no second
// implementation of that ordering in SQL to drift from it.
//
// invoice_source is the ONLY column written. Nothing here touches an
// invoice number, date, customer, tax figure or total, and no line item
// or HSN row is read at all.
router.post('/series-migration', asyncRoute(async (req, res) => {
  const { b2b = [], b2c = [], source, rangeFrom = '', rangeTo = '' } = req.body || {};
  const series = normaliseSource(source);
  if (!Array.isArray(b2b) || !Array.isArray(b2c)) {
    const e = new Error('Invoice ids must be arrays.'); e.status = 400; e.expose = true; throw e;
  }
  [...b2b, ...b2c].forEach(badId);
  if (!b2b.length && !b2c.length) {
    const e = new Error('No invoices were selected to move.'); e.status = 400; e.expose = true; throw e;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Read the current state first, inside the transaction and scoped to
    // this user, so the log records what actually moved rather than what
    // the client believed was there. Rows belonging to anyone else simply
    // do not come back, and are therefore never updated below.
    const moved = [];
    const oldSources = {};
    for (const [table, ids] of [['b2b_invoices', b2b], ['b2c_invoices', b2c]]) {
      if (!ids.length) continue;
      const { rows } = await client.query(
        `SELECT id, invoice_number, invoice_source FROM ${table}
          WHERE id = ANY($1::uuid[]) AND user_id = $2 AND invoice_source IS DISTINCT FROM $3
          FOR UPDATE`,
        [ids, req.userId, series]
      );
      rows.forEach(r => {
        moved.push(r.invoice_number);
        const from = r.invoice_source || DEFAULT_INVOICE_SOURCE;
        oldSources[from] = (oldSources[from] || 0) + 1;
      });
      if (rows.length) {
        await client.query(
          `UPDATE ${table} SET invoice_source = $1 WHERE id = ANY($2::uuid[]) AND user_id = $3`,
          [series, rows.map(r => r.id), req.userId]
        );
      }
    }

    // Logged even when nothing moved: that a range was examined and found
    // to need no change is part of the same record.
    const { rows: logRows } = await client.query(
      `INSERT INTO invoice_series_migrations
         (user_id, range_from, range_to, old_sources, new_source, invoice_count, invoice_numbers)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb) RETURNING id, created_at`,
      [req.userId, String(rangeFrom), String(rangeTo), JSON.stringify(oldSources),
       series, moved.length, JSON.stringify(moved)]
    );

    await client.query('COMMIT');
    res.json({ updated: moved.length, invoiceNumbers: moved, oldSources, newSource: series,
               migrationId: logRows[0].id, at: logRows[0].created_at });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ── 3) Permanent delete cascade — invoice_items + HSN + stock reversal,
// one transaction. The invoice HEADER row's own delete happens
// separately via the generic router's plain (already permanent)
// DELETE (js/invoice-list.js does that call itself) — this endpoint
// only ever touches the DOWNSTREAM rows a header delete cascades to.
router.post('/:type/:id/cascade-delete', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const { type, id } = req.params;
  badId(id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: items } = await client.query(
      'SELECT id, product_id, quantity, unit, rate FROM invoice_items WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3',
      [id, type, req.userId]
    );
    // Deleting a sale gives back exactly what it took, once: the line rows
    // go in the same transaction, so a repeated call finds nothing to
    // reverse and moves nothing.
    // The units this invoice sold, read before anything is reversed so
    // each can be given back with its own movement.
    const soldUnits = await serialsSvc.serialsSoldBy(client, req.userId, type, id);
    const serialProducts = new Set(soldUnits.map(r => r.product_id));

    for (const it of items) {
      if (serialProducts.has(it.product_id)) continue;   // handled per unit below
      await applyStockDelta(client, req.userId, it.product_id, +it.quantity || 0, {
        type: 'SALE', sourceType: type, sourceId: id, sourceItemId: it.id,
        unit: it.unit, rate: it.rate, reason: 'Invoice deleted'
      });
    }
    for (const row of soldUnits) {
      await applyStockDelta(client, req.userId, row.product_id, 1, {
        type: 'SALE', sourceType: type, sourceId: id,
        reason: 'Invoice deleted', serialId: row.id
      });
    }

    // Every unit this invoice sold comes back to stock, exactly those and
    // once. A unit already RETURNED through a sales return has moved on and
    // is left alone by unsellSerials.
    if (soldUnits.length) await serialsSvc.unsellSerials(client, req.userId, soldUnits);

    // Trade-ins go with the invoice. Deleted BEFORE the lines: the link to
    // a line is ON DELETE SET NULL, so removing the lines first would leave
    // these rows behind pointing at an invoice that no longer exists, and
    // nothing would ever collect them. A table an older database has not
    // got is skipped, the same way documentsNamingInvoice does it.
    const { rows: hasReturns } = await client.query(
      'SELECT to_regclass($1) AS t', ['public.invoice_return_adjustments']);
    if (hasReturns[0].t) {
      await client.query(
        'DELETE FROM invoice_return_adjustments WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3',
        [id, type, req.userId]
      );
    }

    await client.query('DELETE FROM invoice_items WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3', [id, type, req.userId]);
    await client.query(
      `DELETE FROM ${hsnTable(type)} WHERE source_invoice_id = $1 AND source_invoice_type = $2 AND user_id = $3`,
      [id, type, req.userId]
    );
    await client.query('COMMIT');
    res.json({ ok: true, serials_released: soldUnits.length });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
module.exports.applyStockDelta = applyStockDelta;
