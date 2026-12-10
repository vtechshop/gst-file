// What counts as money, in SQL, in exactly one place.
//
// A cheque is a promise to pay. It is recorded 'pending', becomes money when
// it clears, and becomes nothing if it bounces. So "how much has been paid"
// is no longer "the sum of the payments ledger" — it is the sum of the rows
// that represent money which actually arrived.
//
// That definition is needed in two files that must never disagree:
//
//   routes/payments.js  computes purchases.amount_paid from it, inside the
//                       locked transaction, and guards against committing
//                       more than the document total.
//   routes/reports.js   re-sums the ledger independently and reports whether
//                       it matches the stored amount_paid. That check is the
//                       application's own drift alarm, so if it used a
//                       different definition it would cry drift on every
//                       document carrying a pending cheque — a false alarm
//                       that teaches the reader to ignore a real one.
//
// Hence these constants rather than a repeated string. There is no second
// definition to fall out of step.

// A cheque row's status when the column is NULL.
//
// NULL is not a fourth status. It is every non-cheque payment, plus every
// cheque recorded before cheque tracking existed. Those cheques have counted
// as paid for as long as they have been on the books, and the approved rule
// is to preserve them without guessing at their history — so NULL reads as
// 'cleared' and their arithmetic does not move by one paisa.
const EFFECTIVE_CHEQUE_STATUS = "COALESCE(cheque_status, 'cleared')";

// Money that has arrived. What amount_paid is the sum of.
const COUNTS_AS_PAID = `(method <> 'cheque' OR ${EFFECTIVE_CHEQUE_STATUS} = 'cleared')`;

// Promised and not yet arrived: a cheque written and not yet cleared. Not
// money, so it is not in amount_paid — but already committed, so it is held
// against the document total when deciding whether more may be promised.
const COUNTS_AS_PENDING = `(method = 'cheque' AND ${EFFECTIVE_CHEQUE_STATUS} = 'pending')`;

// The same two, qualified for a query that aliases the payments table.
// reports.js joins payments as `pm` and `pay`, where a bare column name
// would be ambiguous against the document rows it joins to.
const countsAsPaid = (alias) => alias
  ? `(${alias}.method <> 'cheque' OR COALESCE(${alias}.cheque_status, 'cleared') = 'cleared')`
  : COUNTS_AS_PAID;

const countsAsPending = (alias) => alias
  ? `(${alias}.method = 'cheque' AND COALESCE(${alias}.cheque_status, 'cleared') = 'pending')`
  : COUNTS_AS_PENDING;

// The three statuses a cheque may hold.
const CHEQUE_STATUSES = new Set(['pending', 'cleared', 'bounced']);

// Which status may follow which. Approved rules:
//   pending -> cleared, pending -> bounced, cleared -> bounced.
//
// bounced is terminal. A re-presented cheque is recorded as a NEW cheque
// entry, so the bounce stays on the record instead of being erased by the
// retry. A legacy cheque reads as 'cleared', so one from before this feature
// can still be marked bounced — but nothing ever returns to pending.
const CHEQUE_TRANSITIONS = {
  pending: new Set(['cleared', 'bounced']),
  cleared: new Set(['bounced']),
  bounced: new Set()
};

module.exports = {
  EFFECTIVE_CHEQUE_STATUS,
  COUNTS_AS_PAID,
  COUNTS_AS_PENDING,
  countsAsPaid,
  countsAsPending,
  CHEQUE_STATUSES,
  CHEQUE_TRANSITIONS
};
