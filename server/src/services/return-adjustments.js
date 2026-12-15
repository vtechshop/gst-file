// =============================================
// Defective / old machine return adjustments — persistence for one invoice.
//
// Shaped like services/warranty-sync.js: called inside the save
// transaction, after the lines exist, so a captured return can only
// survive if the invoice did.
//
// DESCRIPTIVE ONLY. This service reads the lines and writes to
// invoice_return_adjustments. It moves no total, no tax column, no
// sequence, no payment and no stock quantity. That is the point: the
// owner's instruction of 15 December 2026 is that a trade-in is recorded
// and printed but does not reduce the taxable value until a CA confirms
// the treatment in writing.
//
// WHY THERE IS NO "JUST FLIP THE FLAG" PATH
//   shared/return-adjustment-rules.js can compute the net-of-exchange
//   figures, and is tested on them. But an invoice's stored
//   taxable_amount / gst_amount / igst / cgst / sgst / total_amount are
//   written by the save route from the client's own figures, and the HSN
//   summary, the GSTR-1 export and the PDF all read those. Deducting here
//   while leaving those alone would produce an invoice whose columns do
//   not add up.
//
//   So setting the two environment variables does NOT quietly start
//   deducting. It makes this service REFUSE THE SAVE with an explicit
//   message, because the rest of that path has deliberately not been
//   built. A loud failure is the correct behaviour for a tax treatment
//   that has not been approved: the dangerous outcome is not an error,
//   it is an invoice that silently understates tax.
// =============================================

const rules = require('../../../shared/return-adjustment-rules');

function bad(message, status = 400, code) {
  const e = new Error(message);
  e.status = status; e.expose = true;
  if (code) e.code = code;
  return e;
}

const r2 = n => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

// Reads the capture rows off the request body. Absent and empty are the
// same thing - an invoice with no trade-in - and neither is an error.
function readAdjustments(body) {
  const raw = body && body.return_adjustments;
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw bad('Returned machine details are malformed.', 400, 'return_adjustments_malformed');
  }
  return raw;
}

// The new-machine line a return is offset against.
//
// Lines are addressed by POSITION, not by id, because invoice_items.id is
// a different value after every save: the route deletes and re-inserts
// every line, so an id captured when the form was opened is already stale
// by the time it comes back. savedItems is in the order the lines were
// written, so index i here is sort_order i there.
function lineAt(savedItems, index) {
  if (index == null || index === '') return null;
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= savedItems.length) return null;
  return savedItems[i];
}

// Does this database have the table yet?
//
// THIS IS NOT DEFENSIVE PADDING. The code and the migration reach a server
// by two different routes - a deploy and a DBA running SQL - and nothing
// forces the order. If the code lands first and this is not checked, the
// unconditional DELETE below raises 42P01 inside the save transaction, and
// since it runs on EVERY invoice save, EVERY INVOICE SAVE FAILS - including
// ordinary invoices with no trade-in anywhere near them. Tests never see it
// because the test database always has the table.
//
// routes/invoices.js already guards its delete-cascade this way. It was the
// inconsistency between the two that created the hazard.
async function tableExists(client) {
  const { rows } = await client.query(
    'SELECT to_regclass($1) AS t', ['public.invoice_return_adjustments']);
  return !!rows[0].t;
}

async function syncReturnAdjustmentsForInvoice(client, userId, type, invoiceId, body, savedItems, env) {
  const adjustments = readAdjustments(body);

  if (!(await tableExists(client))) {
    // No table. An ordinary invoice must still save, exactly as it did
    // before this feature existed.
    if (!adjustments.length) {
      return { count: 0, recordedTotal: 0, appliedTotal: 0,
               treatment: rules.DEFAULT_TREATMENT, skipped: 'table_absent' };
    }
    // But someone actually typed an old machine into the form, and there is
    // nowhere to put it. Silently dropping it would tell them the trade-in
    // was recorded when nothing was, which is worse than refusing: the
    // invoice is the record, and a record that quietly lost a 55,000
    // trade-in is a dispute with a customer later.
    throw bad(
      'This invoice records an old machine taken in exchange, but the database has not been ' +
      'migrated for it yet (invoice_return_adjustments is missing). Apply ' +
      'migration_invoice_return_adjustments.sql, or remove the returned machine and save again.',
      503, 'return_adjustments_table_missing'
    );
  }

  // Always clear first, so an edit that removes a trade-in actually
  // removes it. Scoped on user_id as well as the invoice: a tenant may
  // only clear its own rows even if an invoice id were guessed.
  await client.query(
    `DELETE FROM invoice_return_adjustments
      WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3`,
    [invoiceId, type, userId]
  );

  if (!adjustments.length) {
    return { count: 0, recordedTotal: 0, appliedTotal: 0, treatment: rules.DEFAULT_TREATMENT };
  }

  const treatment = rules.activeTreatment(env || process.env);

  // See the header note. An approved-but-unbuilt treatment fails loudly
  // rather than writing an invoice whose totals disagree with its lines.
  if (treatment !== rules.TREATMENTS.RECORD_ONLY) {
    throw bad(
      'The net-of-exchange GST treatment is configured but is not implemented end to end: ' +
      'the invoice totals, HSN summary and GSTR-1 export still bill the full value. ' +
      'Unset GST_RETURN_ADJUSTMENT_TREATMENT, or complete that path, before saving.',
      500, 'return_adjustment_treatment_not_implemented'
    );
  }

  let recordedTotal = 0;
  for (let i = 0; i < adjustments.length; i++) {
    const a = adjustments[i] || {};
    const line = lineAt(savedItems, a.line_index);

    // The ceiling is the taxable value of the machine it is offset
    // against. With no line nominated there is nothing to check against,
    // and 0 means validateReturnLine skips the ceiling rather than
    // rejecting every value as "over 0".
    const eligible = line ? r2(line.taxable_value) : 0;

    const verdict = rules.validateReturnLine(a, eligible);
    if (!verdict.valid) {
      throw bad(`Returned machine ${i + 1}: ${verdict.message}`, 400, 'return_adjustment_invalid');
    }

    // record_only, so nothing is deducted. Written explicitly rather than
    // defaulted: the column means "what the tax base was reduced by", and
    // a reader should see that this route sets it to zero on purpose.
    const applied = 0;
    recordedTotal = r2(recordedTotal + r2(a.return_value));

    await client.query(
      `INSERT INTO invoice_return_adjustments
         (user_id, created_by, invoice_id, invoice_type, invoice_item_id,
          machine_name, brand_model, size_specification, quantity, condition,
          return_value, reason, remarks, tax_treatment, applied_adjustment)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        userId,
        userId,
        invoiceId,
        type,
        line ? line.id : null,
        String(a.machine_name).trim(),
        a.brand_model == null ? null : String(a.brand_model).trim() || null,
        a.size_specification == null ? null : String(a.size_specification).trim() || null,
        a.quantity,
        String(a.condition).trim().toUpperCase(),
        r2(a.return_value),
        a.reason == null ? null : String(a.reason).trim() || null,
        a.remarks == null ? null : String(a.remarks).trim() || null,
        rules.TREATMENTS.RECORD_ONLY,
        applied
      ]
    );
  }

  return {
    count: adjustments.length,
    recordedTotal,
    appliedTotal: 0,
    treatment
  };
}

// Everything captured against one invoice, for the editor and the PDF.
async function readReturnAdjustmentsForInvoice(client, userId, type, invoiceId) {
  // Same reason as the save path: an invoice must still be readable on a
  // database that has not been migrated yet. No rows is the truthful
  // answer there - no trade-in can have been recorded without the table.
  if (!(await tableExists(client))) return [];
  const { rows } = await client.query(
    `SELECT id, invoice_item_id, machine_name, brand_model, size_specification,
            quantity, condition, return_value, reason, remarks,
            tax_treatment, applied_adjustment
       FROM invoice_return_adjustments
      WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3
      ORDER BY created_at, id`,
    [invoiceId, type, userId]
  );
  return rows;
}

module.exports = {
  syncReturnAdjustmentsForInvoice,
  readReturnAdjustmentsForInvoice,
  readAdjustments,
  lineAt,
  tableExists
};
