// ─────────────────────────────────────────────────────────────────────────
// The old machine as PART PAYMENT, not as a discount.
//
// A customer hands over a defective machine and ₹20,000 in cash for a
// ₹75,000 one. Two different things could be meant by "the amount reduces",
// and only one of them is lawful under the default treatment:
//
//   • reduce the TAXABLE VALUE — bill GST on ₹20,000. That is the
//     net_of_exchange treatment. It is off, it needs a CA's written
//     confirmation, and Rule 27 of the CGST Rules is against it: part
//     exchange is consideration not wholly in money, so the supply is
//     valued at open market value.
//
//   • reduce the BALANCE DUE — bill GST on the full ₹75,000, and record
//     the machine as consideration the customer has already given. The
//     invoice still declares ₹75,000 to the department, the customer still
//     owes only ₹20,000 in cash, and nothing about the tax changes.
//
// This file does the second. It is deliberately NOT a tax calculation: it
// writes a row in the payments ledger, because that is what the old machine
// actually is — value received against the invoice. Everything that already
// reads that ledger (the invoice list's Paid and Balance, payment_status,
// the customer ledger, the payment summary) then agrees for free, without a
// second definition of "paid" existing anywhere.
//
// See also shared/return-adjustment-rules.js, which decides the TREATMENT,
// and services/return-adjustments.js, which stores the machines themselves.
// ─────────────────────────────────────────────────────────────────────────

const rules = require('../../shared/return-adjustment-rules');
const { recomputeAndApply } = require('../routes/payments');

function r2(n) {
  return Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
}

// The ledger row is identified by (user_id, client_token, client_seq), which
// carries a unique index. Using the invoice's own id as the token makes the
// key deterministic: saving the same invoice twice updates one row instead of
// filing the machine as money twice.
//
// client_seq is NEGATIVE on purpose. A real submission numbers its entries
// from 0 upwards, so -1 cannot collide with one, and a row carrying it is
// recognisable as written by this file rather than typed by a person.
const EXCHANGE_SEQ = -1;

// 'other' is the only method that fits. It is NOT cash — no cash moved, and
// a cash row would put money into a cash position that never existed. It is
// not a bank method either, so it names no bank account and will never
// appear in a reconciliation that the bank statement cannot match.
const EXCHANGE_METHOD = 'other';
const EXCHANGE_REF = 'EXCHANGE';

function noteFor(machines, total) {
  const names = (machines || [])
    .map(m => String((m && m.machine_name) || '').trim())
    .filter(Boolean);
  const listed = names.length ? names.join(', ') : 'old machine';
  return 'Old machine received in part exchange: ' + listed
    + '. Value ' + r2(total).toFixed(2)
    + ' recorded as consideration received. GST is charged on the full value '
    + 'of the new machine (Rule 27, CGST Rules).';
}

// Brings the exchange row into line with what the invoice now says, and
// returns the recomputed { paid, status, total, balance, pending }.
//
// Runs INSIDE the invoice's own transaction, on the same client, so the
// ledger write and the header it updates commit or roll back together.
async function syncExchangePayment(client, opts) {
  const o = opts || {};
  const userId = o.userId;
  const type = o.type;
  const invoiceId = o.invoiceId;
  const adjustments = o.returnAdjustments || null;

  const recorded = r2(adjustments && adjustments.recordedTotal);
  const treatment = (adjustments && adjustments.treatment) || rules.DEFAULT_TREATMENT;

  // The one rule that must never break: the value is counted ONCE.
  //
  // Under net_of_exchange it has already come off the taxable value of the
  // line, so counting it as money received as well would hand the customer
  // the same ₹55,000 twice. Under record_only nothing has been deducted, so
  // this is the only place it is counted at all.
  const belongsInLedger = treatment === rules.TREATMENTS.RECORD_ONLY && recorded > 0;

  if (!belongsInLedger) {
    // Covers the trade-in being removed from an invoice that had one, and
    // the treatment being switched. Either way the row must not survive.
    await client.query(
      `DELETE FROM payments
         WHERE user_id = $1 AND invoice_id = $2 AND invoice_type = $3
           AND client_token = $2 AND client_seq = $4`,
      [userId, invoiceId, type, EXCHANGE_SEQ]
    );
    return recomputeAndApply(client, userId, type, invoiceId);
  }

  const { rows: machines } = await client.query(
    `SELECT machine_name FROM invoice_return_adjustments
       WHERE user_id = $1 AND invoice_id = $2 AND invoice_type = $3
       ORDER BY created_at`,
    [userId, invoiceId, type]
  );

  await client.query(
    `INSERT INTO payments
       (user_id, invoice_id, invoice_type, amount, method, payment_date,
        reference_number, note, bank_account_id, client_token, client_seq, created_by)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE),
        $7, $8, NULL, $2, $9, $10)
     ON CONFLICT (user_id, client_token, client_seq) WHERE client_token IS NOT NULL
     DO UPDATE SET amount = EXCLUDED.amount,
                   payment_date = EXCLUDED.payment_date,
                   note = EXCLUDED.note`,
    [userId, invoiceId, type, recorded, EXCHANGE_METHOD, o.invoiceDate || null,
      EXCHANGE_REF, noteFor(machines, recorded), EXCHANGE_SEQ, o.createdBy || null]
  );

  return recomputeAndApply(client, userId, type, invoiceId);
}

module.exports = {
  EXCHANGE_SEQ,
  EXCHANGE_METHOD,
  EXCHANGE_REF,
  noteFor,
  syncExchangePayment
};
