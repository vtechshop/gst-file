// Bespoke transactional endpoint for the Payments ledger — same reason
// invoices.js/purchases.js have their own bespoke endpoints instead of
// using the generic router: recording (or removing) a payment has to
// both write the payments ledger row AND recompute the invoice header's
// cached payment_status/amount_paid, and those two writes must succeed
// or fail together. js/payments.js used to do this as two separate
// client-driven REST calls (INSERT into payments, then a separate PATCH
// to the invoice header) — if the second call failed after the first
// succeeded (network drop, tab closed, timeout), the ledger and the
// invoice's cached totals could drift out of sync, self-healing only
// the next time a payment was added/removed on that same invoice. This
// wraps both writes in one Postgres transaction so that can't happen.
//
// ── Three guarantees this file is responsible for ────────────────────
//
// 1. THE HEADER ROW IS LOCKED. Every path that reads the ledger in order
//    to decide something takes `SELECT ... FOR UPDATE` on the document
//    header first, so all payments against one document serialise. Without
//    it the over-payment check below is decorative: under READ COMMITTED
//    two concurrent requests both read the same `alreadyPaid`, both find
//    room for the full balance, and both insert. A ₹25,000 purchase could
//    be paid ₹25,000 twice. See lockHeader().
//
// 2. ALL OR NOTHING. record-many writes every entry of a submission or
//    none of it. A submission that fails on its third entry leaves no
//    first and second entry behind, and leaves payment_status untouched.
//
// 3. A RETRY IS NOT A SECOND PAYMENT. A submission carries a client_token;
//    the same token arriving again returns the original outcome instead of
//    filing the money twice, and the same token carrying DIFFERENT contents
//    is refused rather than silently ignored. See resolveIdempotency().
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute, AppError } = require('../middleware/errorHandler');
const { accessAllows } = require('../../shared/access-modules');

const router = express.Router();
router.use(requireAuth);

// ── Whose books these are, and who is writing in them ───────────────
//
// Three different identities arrive on every request here, and conflating
// any two of them is a bug. The chain in app.js sets them in this order:
//
//   requireAuth          req.userId      = the token's subject: the CALLER
//   loadAccount          req.accountOwnerId = whose business data this is
//                                         (an Admin themselves, or an
//                                         employee's owner_user_id)
//                        req.permissions / req.isAdmin / req.recordScope
//   enforceModuleAccess  decides permission, on the CALLER, before any
//                        substitution — so nothing in this file grants
//                        anything to anyone
//   actAsAccountOwner    req.actorUserId = the caller, kept for authorship
//                        req.userId      = the owner, for the ~300
//                                          ownership clauses elsewhere
//
// That last substitution does NOT survive into this router: line 38 above
// runs requireAuth a SECOND time, and requireAuth re-derives req.userId
// from the token unconditionally. So inside this file req.userId is the
// CALLER again, never the owner.
//
// Reading req.userId as the tenant key was therefore wrong for an employee:
// every lookup below ran against the employee's own empty tenant, so
// lockHeader() could not find their employer's purchase and recording ANY
// payment — cash included — failed with 404 "Record not found." Admins
// never saw it, because for an Admin the two ids are the same value.
//
// Both identities are now named explicitly, which is also what
// routes/generic.js does (ownerIdOf there, same reason), so this no longer
// depends on where the router is mounted or on how often requireAuth runs.
const ownerIdOf = (req) => req.accountOwnerId || req.userId;
const actorIdOf = (req) => req.actorUserId || req.userId;

// Every table here must carry the three columns this router works in:
// total_amount to measure against, and payment_status/amount_paid to
// recompute. purchase_orders earns its place by having all three, not by
// being a special case — an ADVANCE on an order is paid, guarded, cheque-
// tracked and reversed by exactly the code the other three use.
//
// What a purchase_order deliberately does NOT get is a carry-over: an
// advance stays on the order and is not applied to the purchase bill that
// /purchase-orders/:id/receive creates, because one order can be received
// in parts and produce several bills. See migration_purchase_order_payments.sql.
const TYPE_TABLE = {
  b2b: 'b2b_invoices',
  b2c: 'b2c_invoices',
  purchase: 'purchases',
  purchase_order: 'purchase_orders'
};
function invoiceTable(type) { return TYPE_TABLE[type]; }
function badType(type) {
  if (!TYPE_TABLE[type]) {
    const e = new Error('type must be ' + Object.keys(TYPE_TABLE).join(', ') + '.');
    e.status = 400; e.expose = true; throw e;
  }
}
function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

function bad(message, code) {
  const e = new Error(message); e.status = 400; e.expose = true;
  if (code) e.code = code;
  return e;
}

// The six methods this application has always recorded. Unchanged: adding
// bank accounts must not quietly narrow what a payment can be.
const METHODS = new Set(['cash', 'upi', 'bank_transfer', 'cheque', 'card', 'other']);

// Which methods may, must, or must not name one of our bank accounts.
//
//   cash          — must NOT. Cash does not come out of an account, and
//                   letting it carry one would put a number into a bank
//                   reconciliation that the bank statement will never show.
//   bank_transfer — MUST. This is the whole point of the feature: a
//                   transfer that cannot say which account it left is not
//                   reconcilable.
//   cheque        — MUST, as of cheque tracking. A cheque is drawn ON a
//                   specific account; one that cannot say which cannot be
//                   reconciled when it clears, and cannot be chased when it
//                   bounces. Cheques recorded BEFORE this rule may have no
//                   account and are left exactly as they are.
//   upi/card/
//   other         — MAY. All three usually do draw on an account, but a
//                   UPI from a personal wallet or a card that is not ours
//                   is a real case, and refusing it would make the method
//                   unusable rather than make the data better.
const BANK_ACCOUNT_REQUIRED = new Set(['bank_transfer', 'cheque']);
const BANK_ACCOUNT_FORBIDDEN = new Set(['cash']);

// ── Cheque status ───────────────────────────────────────────────────
//
// A cheque is a promise to pay, not a payment. It is recorded 'pending' and
// only becomes money when it clears, so:
//
//   pending   recorded, not yet in the bank. Does NOT count towards
//             amount_paid, and DOES count against the purchase total for
//             the purpose of refusing further commitment.
//   cleared   the money arrived. Counts towards amount_paid.
//   bounced   the money did not arrive and the debt is live again. Counts
//             towards nothing; the purchase goes back to partial or unpaid.
//
// NULL is the fourth value, and it is not a status: it is every non-cheque
// row, plus every cheque recorded before this feature existed. Those were
// already counted as paid for as long as they have been on the books, so
// NULL reads as 'cleared' everywhere below. That is what keeps this change
// arithmetically invisible to existing data, and it is why their details are
// never guessed at or rewritten.
//
// The predicates and the transition table live in utils/chequeStatus.js
// because routes/reports.js re-sums this same ledger to check it against the
// stored amount_paid. Two definitions of "paid" would make that drift alarm
// fire on every document holding a pending cheque.
const {
  EFFECTIVE_CHEQUE_STATUS,
  COUNTS_AS_PAID,
  COUNTS_AS_PENDING,
  CHEQUE_STATUSES,
  CHEQUE_TRANSITIONS
} = require('../utils/chequeStatus');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// A submission may not be unbounded. This is not a business rule, it is a
// bound on how much one transaction can hold the header lock for.
const MAX_ENTRIES = 50;

// Recomputes payment_status/amount_paid from the full ledger (run INSIDE
// the same transaction, after the ledger write, using the SAME client so
// it sees that write) and applies it to the invoice header — the one
// place both fields are ever computed, same invariant js/payments.js's
// comment already documented client-side.
//
// Unchanged by the bank-account work: an account is reconciliation detail,
// not money, so naming one never moved a balance.
//
// CHANGED by cheque tracking, and this is the only behavioural change in the
// feature. amount_paid now counts money that ARRIVED, not rows that exist:
// a pending cheque no longer raises it and a bounced cheque no longer holds
// it up. Every pre-existing row still counts exactly as before, because a
// non-cheque row passes COUNTS_AS_PAID on its method alone and a legacy
// cheque's NULL status coalesces to 'cleared'. So no purchase or invoice
// that is on the books today changes status or amount_paid when this ships.
//
// `pending` is returned alongside so callers can show what is still in the
// air without a second query, and so the guard in writeSubmission() and the
// number the UI displays come from one place.
async function recomputeAndApply(client, userId, type, invoiceId) {
  const table = invoiceTable(type);
  const { rows: invRows } = await client.query(
    `SELECT total_amount FROM ${table} WHERE id = $1 AND user_id = $2`, [invoiceId, userId]
  );
  if (!invRows.length) { const e = new Error('Invoice not found.'); e.status = 404; e.expose = true; throw e; }
  const total = +invRows[0].total_amount || 0;

  const { rows: payRows } = await client.query(
    `SELECT amount, ${COUNTS_AS_PAID} AS counts_paid, ${COUNTS_AS_PENDING} AS counts_pending
       FROM payments WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3`,
    [invoiceId, type, userId]
  );
  const paid = round2(payRows.reduce((s, p) => s + (p.counts_paid ? (+p.amount || 0) : 0), 0));
  const pending = round2(payRows.reduce((s, p) => s + (p.counts_pending ? (+p.amount || 0) : 0), 0));
  const status = paid <= 0 ? 'unpaid' : (paid + 0.005 >= total ? 'paid' : 'partial');

  await client.query(
    `UPDATE ${table} SET payment_status = $1, amount_paid = $2 WHERE id = $3 AND user_id = $4`,
    [status, paid, invoiceId, userId]
  );
  return {
    paid, status, total, pending,
    balance: round2(Math.max(0, total - paid)),
    // What is left that nothing has been promised against. The figure the
    // next payment is actually measured against.
    uncommitted: round2(Math.max(0, total - paid - pending))
  };
}

// Takes the document header's row lock and returns its total.
//
// Every writing path calls this FIRST, before reading the ledger, so that
// two requests against the same document cannot both believe the same
// balance is available. The lock is released by COMMIT or ROLLBACK, so a
// failed submission never leaves it held. Payments against DIFFERENT
// documents do not contend: the lock is one row.
//
// This is the same device invoices.js and documents.js already use on
// profiles to hand out invoice numbers — the problem is identical, a
// read-then-write that two callers must not interleave.
async function lockHeader(client, userId, type, invoiceId) {
  const table = invoiceTable(type);
  const { rows } = await client.query(
    `SELECT total_amount FROM ${table} WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [invoiceId, userId]
  );
  if (!rows.length) { const e = new Error('Record not found.'); e.status = 404; e.expose = true; throw e; }
  return +rows[0].total_amount || 0;
}

// The ledger's two running totals, read inside the lock.
//
//   cleared   money that has arrived. What amount_paid is set from.
//   pending   cheques written and not yet cleared. Not money, but already
//             promised, so the business cannot promise it a second time.
//
// Both come from one query and one pair of predicates shared with
// recomputeAndApply(), so the guard below can never be measuring something
// different from what the header ends up storing.
async function ledgerTotals(client, userId, type, invoiceId) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE ${COUNTS_AS_PAID}), 0)    AS cleared,
            COALESCE(SUM(amount) FILTER (WHERE ${COUNTS_AS_PENDING}), 0) AS pending
       FROM payments WHERE invoice_id = $1 AND invoice_type = $2 AND user_id = $3`,
    [invoiceId, type, userId]
  );
  return { cleared: +rows[0].cleared || 0, pending: +rows[0].pending || 0 };
}

// Validates one entry and returns it in the shape the INSERT wants.
// Throws on anything it cannot accept, which inside a transaction means
// the whole submission rolls back.
function normaliseEntry(raw, index, fallbackDate) {
  const where = ' (payment ' + (index + 1) + ')';
  const amount = round2(raw && raw.amount);
  if (!(amount > 0)) throw bad('Enter an amount greater than zero.' + where);

  const method = String((raw && raw.method) || 'cash').trim().toLowerCase();
  if (!METHODS.has(method)) throw bad('Unknown payment method: ' + method + '.' + where);

  const date = String((raw && raw.date) || fallbackDate || '').trim();
  if (!DATE_RE.test(date)) throw bad('Give the payment date as YYYY-MM-DD.' + where);

  let bankAccountId = (raw && raw.bank_account_id) || null;
  if (bankAccountId !== null) {
    bankAccountId = String(bankAccountId).trim();
    if (!bankAccountId) bankAccountId = null;
    else if (!UUID_RE.test(bankAccountId)) throw bad('That is not a bank account.' + where);
  }
  if (BANK_ACCOUNT_REQUIRED.has(method) && !bankAccountId) {
    throw bad(method === 'cheque'
      ? 'Choose which bank account the cheque is drawn on.' + where
      : 'Choose which bank account the money came from.' + where);
  }
  if (BANK_ACCOUNT_FORBIDDEN.has(method) && bankAccountId) {
    throw bad('A cash payment does not come from a bank account.' + where);
  }

  // ── Cheque fields ─────────────────────────────────────────────────
  //
  // Number and date are mandatory for a cheque and refused on anything
  // else. Mandatory here at the API, and mirrored by payments_cheque_complete
  // in the database so a write that bypassed this function still cannot
  // store half a cheque.
  //
  // A new cheque is ALWAYS 'pending'. The client does not get to declare one
  // cleared on the way in: clearing is a separate, Admin-only act with its
  // own endpoint and its own audit stamp, which is the whole point of having
  // a status. A status sent in the body is ignored rather than honoured.
  let chequeNumber = null;
  let chequeDate = null;
  let chequeStatus = null;

  if (method === 'cheque') {
    chequeNumber = String((raw && raw.cheque_number) || '').trim();
    if (!chequeNumber) throw bad('Enter the cheque number.' + where);
    if (chequeNumber.length > 50) throw bad('That cheque number is too long.' + where);

    chequeDate = String((raw && raw.cheque_date) || '').trim();
    if (!DATE_RE.test(chequeDate)) throw bad('Give the cheque date as YYYY-MM-DD.' + where);

    chequeStatus = 'pending';
  } else {
    // Cheque detail on a non-cheque payment is a mistake, not something to
    // quietly drop: the caller believes it recorded a cheque number.
    const stray = (raw && (raw.cheque_number || raw.cheque_date)) ? true : false;
    if (stray) {
      throw bad('Cheque number and cheque date belong to a cheque payment, not a '
        + method + ' payment.' + where);
    }
  }

  return {
    amount,
    method,
    date,
    bank_account_id: bankAccountId,
    reference_number: (raw && raw.reference_number) || null,
    note: (raw && raw.note) || '',
    cheque_number: chequeNumber,
    cheque_date: chequeDate,
    cheque_status: chequeStatus
  };
}

// Every bank account named by the submission must exist, belong to THIS
// tenant, and still be active. Checked in one query inside the transaction
// rather than per entry, and against the database rather than against
// whatever the browser believed when it rendered its picker.
//
// An inactive account is refused for a NEW payment and remains perfectly
// valid on the old ones that already reference it — which is the entire
// reason accounts are deactivated instead of deleted.
async function assertBankAccountsUsable(client, userId, entries) {
  const ids = [...new Set(entries.map(e => e.bank_account_id).filter(Boolean))];
  if (!ids.length) return;
  const { rows } = await client.query(
    'SELECT id, is_active FROM bank_accounts WHERE user_id = $1 AND id = ANY($2::uuid[])',
    [userId, ids]
  );
  const found = new Map(rows.map(r => [r.id, r.is_active]));
  for (const id of ids) {
    // A missing row and another tenant's row are the same answer on
    // purpose: the reply must not reveal that an id exists elsewhere.
    if (!found.has(id)) throw bad('That bank account is not one of yours.');
    if (!found.get(id)) throw bad('That bank account is no longer active. Pick another, or reactivate it.');
  }
}

// A canonical string for one payment, used only to decide whether a repeated
// token is the SAME submission arriving twice or a DIFFERENT one wearing a
// used token. Field order is fixed and amounts are compared at two decimal
// places, so 5000 and "5000.00" are the same payment.
// cheque_number and cheque_date are part of the identity of the payment, not
// decoration on it. Left out, two cheques for the same amount on the same
// date drawn on the same account — which is exactly what paying a supplier in
// instalments looks like — fingerprinted identically, so the second one
// arriving under the same token read as a replay of the first and was
// answered 200 having written nothing. One of the two cheques would simply
// not be on the books.
function fingerprint(e) {
  return [round2(e.amount).toFixed(2), e.method, e.date,
    e.bank_account_id || '', e.reference_number || '', e.note || '',
    e.cheque_number || '', e.cheque_date || ''].join('␟');
}

// Decides what a token that has been seen before means.
//
//   null      — unseen token, or no token: carry on and write.
//   'replay'  — the same submission arriving again. Nothing is written and
//               the caller is told the current state, so a retry after a
//               dropped response is indistinguishable from the original
//               success. This is what makes the endpoint safe to retry.
//   throws    — the token has been used for DIFFERENT contents. Refused
//               with 409 rather than ignored, because the caller believes
//               it is recording something it is not.
//
// The lookup is scoped to THIS document, not just to the tenant. A replay is
// by definition the same submission to the same document arriving twice, and
// matching on (user_id, client_token) alone was wider than that: a token
// reused against a DIFFERENT invoice, carrying identical amount/method/date,
// read as a replay and the endpoint answered 200 having written nothing — the
// one outcome idempotency must never produce, because the caller is told its
// payment is on file when it is on a different document entirely. Scoped this
// way that case finds no rows here, falls through to the INSERT, and is
// refused 409 by the unique index on (user_id, client_token, client_seq).
async function resolveIdempotency(client, userId, token, type, invoiceId, entries) {
  if (!token) return null;
  const { rows } = await client.query(
    `SELECT round(amount, 2)::text AS amount, method,
            to_char(payment_date, 'YYYY-MM-DD') AS date,
            bank_account_id, reference_number, note, client_seq,
            cheque_number,
            to_char(cheque_date, 'YYYY-MM-DD') AS cheque_date
       FROM payments
      WHERE user_id = $1 AND client_token = $2
        AND invoice_id = $3 AND invoice_type = $4
      ORDER BY client_seq`,
    [userId, token, invoiceId, type]
  );
  if (!rows.length) return null;

  const existing = rows.map(r => fingerprint({
    amount: r.amount, method: r.method, date: r.date,
    bank_account_id: r.bank_account_id, reference_number: r.reference_number, note: r.note,
    cheque_number: r.cheque_number, cheque_date: r.cheque_date
  })).join('␞');
  const incoming = entries.map(fingerprint).join('␞');

  if (existing === incoming) return 'replay';
  const e = new Error('That payment reference has already been used for a different payment.');
  e.status = 409; e.expose = true; e.code = 'idempotency_conflict';
  throw e;
}

function readToken(body) {
  const token = body && body.client_token;
  if (token === undefined || token === null || token === '') return null;
  const s = String(token).trim();
  if (!UUID_RE.test(s)) throw bad('client_token must be a UUID.');
  return s;
}

// The one place a submission is written. Both endpoints funnel through it,
// so the lock, the over-payment check, the bank-account check, the
// idempotency rule and the recompute cannot drift apart between them.
async function writeSubmission(req, res, type, invoiceId, entries, token) {
  if (!entries.length) throw bad('Nothing to record.');
  if (entries.length > MAX_ENTRIES) {
    throw bad('Record at most ' + MAX_ENTRIES + ' payments at a time.');
  }

  // The tenant these rows belong to, and the person writing them. For an
  // Admin these are the same id; for an employee they are not, and every
  // clause below has to pick the right one deliberately.
  const ownerId = ownerIdOf(req);
  const actorId = actorIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // The lock comes first, before anything is read or decided.
    const total = await lockHeader(client, ownerId, type, invoiceId);

    const replay = await resolveIdempotency(client, ownerId, token, type, invoiceId, entries);
    if (replay === 'replay') {
      const summary = await recomputeAndApply(client, ownerId, type, invoiceId);
      await client.query('COMMIT');
      return res.json({ ...summary, entries_recorded: 0, idempotent_replay: true });
    }

    await assertBankAccountsUsable(client, ownerId, entries);

    // COMMITTED can never exceed Total, where committed is cleared money
    // PLUS cheques that have been written and not yet cleared.
    //
    // Counting only cleared money here would have opened a hole the moment
    // pending cheques stopped counting towards amount_paid: a ₹25,000
    // purchase with a ₹25,000 pending cheque against it has amount_paid 0,
    // so a cleared-only guard would happily accept another ₹25,000 — and
    // when the cheque cleared the purchase would be paid twice. The whole
    // point of excluding pending cheques from amount_paid is that they are
    // not money yet; it is not that they are not a commitment.
    //
    // Checked inside the locked transaction, for the WHOLE submission at
    // once, so three entries that are individually affordable but together
    // are not get refused as one.
    const { cleared, pending } = await ledgerTotals(client, ownerId, type, invoiceId);
    const remaining = round2(total - cleared - pending);
    const asked = round2(entries.reduce((s, e) => s + e.amount, 0));
    if (asked > remaining + 0.005) {
      throw bad(pending > 0
        ? 'Amount exceeds the ' + remaining.toFixed(2) + ' still uncommitted on this '
          + 'document — ' + pending.toFixed(2) + ' of cheques are recorded and not yet cleared.'
        : 'Amount exceeds the outstanding balance of ' + remaining.toFixed(2) + '.');
    }

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      await client.query(
        `INSERT INTO payments (user_id, invoice_id, invoice_type, amount, method, payment_date,
           reference_number, note, bank_account_id, client_token, client_seq, created_by,
           cheque_number, cheque_date, cheque_status, cheque_status_at, cheque_status_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
           -- Stamped only for a cheque, and only because 'pending' IS the
           -- first status: who recorded it and when it reached that status
           -- are the same facts as created_by/created_at, but the status
           -- columns have to carry them too or the first transition would
           -- look like the only one that ever happened.
           CASE WHEN $15::text IS NULL THEN NULL ELSE NOW() END,
           CASE WHEN $15::text IS NULL THEN NULL ELSE $12::uuid END)`,
        // user_id is the tenant — the employer's books. created_by is the
        // person who recorded it, which for an employee is NOT the same
        // id, and is the only record of who filed the money. It was going
        // in NULL before, so an employee's own payments were invisible to
        // them through the generic router, which scopes an own-scope
        // employee's reads by exactly this column.
        [ownerId, invoiceId, type, e.amount, e.method, e.date,
          e.reference_number, e.note, e.bank_account_id, token, token ? i : null, actorId,
          e.cheque_number, e.cheque_date, e.cheque_status]
      );
    }

    const summary = await recomputeAndApply(client, ownerId, type, invoiceId);
    await client.query('COMMIT');
    return res.json({ ...summary, entries_recorded: entries.length });
  } catch (err) {
    await client.query('ROLLBACK');
    // Reached two ways, and the index is the authority for both:
    //   - Two requests carrying one token both pass resolveIdempotency()
    //     before either commits. The second loses here.
    //   - A token already spent on a DIFFERENT document. resolveIdempotency()
    //     deliberately does not see it (it is scoped to one document), so it
    //     arrives as a uniqueness violation, which is exactly what it is.
    // Either way the answer is one 409 and nothing is written.
    if (err && err.code === '23505' && /client_token/.test(err.constraint || err.detail || '')) {
      const e = new Error('That payment reference has already been used — check the payment history before recording it again.');
      e.status = 409; e.expose = true; e.code = 'idempotency_conflict';
      throw e;
    }
    throw err;
  } finally {
    client.release();
  }
}

// One payment. The original endpoint, unchanged in its contract — same
// path, same body, same response — now sharing the machinery above so it
// gains the header lock and idempotency without its callers changing.
router.post('/:type/:invoiceId/record', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const today = new Date().toISOString().slice(0, 10);
  const entry = normaliseEntry({
    amount: req.body.amount,
    method: req.body.method,
    date: req.body.date,
    bank_account_id: req.body.bank_account_id,
    reference_number: req.body.reference_number,
    note: req.body.note,
    cheque_number: req.body.cheque_number,
    cheque_date: req.body.cheque_date
  }, 0, today);
  return writeSubmission(req, res, req.params.type, req.params.invoiceId,
    [entry], readToken(req.body));
}));

// Several payments as ONE act. Cash 5,000 + SBI 10,000 + HDFC 5,000 against
// a 25,000 purchase is one submission: either all three are filed or none
// is, and the purchase is never left showing a half-entered settlement.
router.post('/:type/:invoiceId/record-many', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const raw = req.body && req.body.entries;
  if (!Array.isArray(raw)) throw bad('entries must be a list of payments.');
  const today = new Date().toISOString().slice(0, 10);
  // Validated before the transaction opens where it can be, so an obviously
  // malformed submission never takes the header lock at all.
  const entries = raw.map((e, i) => normaliseEntry(e, i, today));
  return writeSubmission(req, res, req.params.type, req.params.invoiceId,
    entries, readToken(req.body));
}));

// Move a cheque between Pending, Cleared and Bounced.
//
// This is the only way a payment row is ever UPDATEd in this application —
// the generic router has payments as readOnly, and nothing else here does
// anything but INSERT and DELETE. It exists because clearing a cheque changes
// what the business is owed, so it has to do everything a payment write does:
//
//   * take the SAME header lock, so clearing a cheque and recording a payment
//     against the same purchase cannot interleave and leave amount_paid
//     computed from a ledger that moved underneath the recompute;
//   * recompute through the SAME recomputeAndApply(), so a bounce puts the
//     purchase back to partial or unpaid by the same arithmetic that set it
//     to paid in the first place;
//   * never touch the amount, the account, the number or the date. A figure
//     that is wrong is corrected by removing the payment and recording it
//     again, which leaves a trace. Only the status moves.
//
// ADMIN ONLY, by approved rule. An employee with Payments permission records
// payments; deciding that money has actually arrived in the bank is the
// account owner's call. enforceModuleAccess would have mapped this POST to
// 'create', which an employee granted view+create has — so the check has to
// be made here, by name, exactly as the delete route below does it.
router.post('/:type/:invoiceId/:paymentId/cheque-status', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const { type, invoiceId, paymentId } = req.params;

  if (!req.isAdmin) {
    throw new AppError(403, 'Only an account owner can change a cheque\'s status.', 'permission_denied');
  }

  const next = String((req.body && req.body.status) || '').trim().toLowerCase();
  if (!CHEQUE_STATUSES.has(next)) {
    throw bad('A cheque is pending, cleared or bounced.');
  }

  const ownerId = ownerIdOf(req);
  const actorId = actorIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockHeader(client, ownerId, type, invoiceId);

    // Locked too, so two admins clicking Cleared and Bounced at the same
    // moment resolve in a defined order rather than both reading 'pending'.
    const { rows } = await client.query(
      `SELECT id, method, ${EFFECTIVE_CHEQUE_STATUS} AS status
         FROM payments
        WHERE id = $1 AND user_id = $2 AND invoice_id = $3 AND invoice_type = $4
        FOR UPDATE`,
      [paymentId, ownerId, invoiceId, type]
    );
    // A missing row and another tenant's row give the same answer, on
    // purpose: the reply must not reveal that an id exists elsewhere.
    if (!rows.length) { const e = new Error('Record not found.'); e.status = 404; e.expose = true; throw e; }
    if (rows[0].method !== 'cheque') throw bad('Only a cheque has a status.');

    const current = rows[0].status;

    // Idempotent by value. Clicking Cleared twice, or a retried request
    // after a dropped response, is not an error and is not a second event:
    // the state asked for is the state that holds.
    if (current === next) {
      const summary = await recomputeAndApply(client, ownerId, type, invoiceId);
      await client.query('COMMIT');
      return res.json({ ...summary, cheque_status: next, changed: false });
    }

    if (!CHEQUE_TRANSITIONS[current].has(next)) {
      throw bad(current === 'bounced'
        ? 'A bounced cheque stays bounced. Record the re-presented cheque as a new payment '
          + 'so the bounce stays on the record.'
        : 'A ' + current + ' cheque cannot be marked ' + next + '.');
    }

    await client.query(
      `UPDATE payments
          SET cheque_status = $1, cheque_status_at = NOW(), cheque_status_by = $2
        WHERE id = $3 AND user_id = $4`,
      [next, actorId, paymentId, ownerId]
    );

    // A bounce drops amount_paid and can take the purchase from paid back to
    // partial or unpaid; a clear does the reverse. Both run through here.
    const summary = await recomputeAndApply(client, ownerId, type, invoiceId);
    await client.query('COMMIT');
    res.json({ ...summary, cheque_status: next, changed: true, previous_status: current });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

router.post('/:type/:invoiceId/:paymentId/delete', asyncRoute(async (req, res) => {
  badType(req.params.type);
  const { type, invoiceId, paymentId } = req.params;

  // Removing a payment needs the `delete` action, asked for by name.
  //
  // enforceModuleAccess derives the action from the HTTP method, and
  // METHOD_ACTION maps POST to 'create' (shared/access-modules.js). This
  // endpoint is a POST for transport reasons only — it is a delete in every
  // other sense — so the method-derived action is the wrong question here,
  // and an employee granted view+create on Payments would otherwise be able
  // to remove payments, which is not what "create" means. Before the
  // ownership fix above this was unreachable for an employee (the lookup
  // 404'd), so nothing that used to work is being taken away.
  //
  // Admins are unaffected: enforceModuleAccess returns early for them and
  // req.permissions is null, which is "unrestricted", not "none".
  if (!req.isAdmin && !accessAllows(req.permissions, 'payments', 'delete')) {
    throw new AppError(403, 'You do not have permission to remove a payment.', 'permission_denied');
  }

  const ownerId = ownerIdOf(req);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Same lock as the writing paths, so a delete and a concurrent payment
    // cannot interleave and leave the header computed from a ledger that
    // changed underneath the recompute.
    await lockHeader(client, ownerId, type, invoiceId);
    await client.query('DELETE FROM payments WHERE id = $1 AND user_id = $2', [paymentId, ownerId]);
    const summary = await recomputeAndApply(client, ownerId, type, invoiceId);
    await client.query('COMMIT');
    res.json(summary);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;

// recomputeAndApply is THE definition of amount_paid/payment_status, and the
// comment on it says so. The invoice save path needs it too, because an old
// machine taken in part exchange is money the customer has already given and
// has to move the balance the same way a cash receipt does.
//
// It is exported rather than copied on purpose: a second place computing
// "paid" is exactly the drift this file was built to prevent.
module.exports.recomputeAndApply = recomputeAndApply;
