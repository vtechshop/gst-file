-- migration_cheque_tracking.sql
--
-- Cheque tracking on the payments ledger: number, date, issuing bank account
-- (mandatory for a cheque from now on), and a Pending / Cleared / Bounced
-- status that decides whether the money counts as received.
--
-- WHY A STATUS AT ALL. Before this, inserting a cheque payment raised
-- purchases.amount_paid the moment it was recorded, and could flip the
-- purchase to 'paid' — against money that had not arrived and might never.
-- recomputeAndApply() and ledgerPaid() in routes/payments.js now count only
-- cleared money, and the over-commitment guard counts cleared + pending.
--
-- DATA SAFETY. Every column added here is nullable with no default, which in
-- PostgreSQL is a catalogue-only change: no table rewrite, not one existing
-- row read or written, and no recorded balance altered. Cheque rows already
-- on the books keep a NULL status, and the router reads NULL as cleared, so
-- their arithmetic is byte-identical to what it was before this ran. Their
-- historical details are not guessed at, backfilled or modified.
--
-- NO FOREIGN KEY on cheque_status_by, deliberately. migration_cascade_protection
-- and migration_receipt_voucher_items both assert over the foreign-key graph
-- that points at users(id), by count and by delete action. A plain UUID keeps
-- this migration inert with respect to those assertions, so it neither
-- changes the existing ordering nor weakens either gate.
--
-- ORDER. Runs after migration_bank_accounts, which creates payments.bank_account_id.

-- ---------------------------------------------------------------- guards ----

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name   = 'payments'
       AND column_name  = 'bank_account_id'
  ) THEN
    RAISE EXCEPTION 'cheque tracking: payments.bank_account_id is missing, so migration_bank_accounts.sql has not been applied to this database. Apply it first. Rolled back.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.payments'::regclass
       AND contype  = 'c'
       AND pg_get_constraintdef(oid) LIKE '%''cheque''%'
  ) THEN
    RAISE EXCEPTION 'cheque tracking: the payments.method CHECK constraint in this database does not permit ''cheque''. Widen it first. Rolled back.';
  END IF;
END $$;

-- --------------------------------------------------------------- columns ----

ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_number    TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_date      DATE;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_status    TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_status_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_status_by UUID;

COMMENT ON COLUMN payments.cheque_number    IS 'The cheque number as written on the instrument. Before this migration it shared reference_number.';
COMMENT ON COLUMN payments.cheque_date      IS 'The date written on the cheque, which is not the date it was recorded or the date it cleared.';
COMMENT ON COLUMN payments.cheque_status    IS 'pending | cleared | bounced. NULL on every non-cheque row, and on cheques recorded before this migration, which the ledger reads as cleared.';
COMMENT ON COLUMN payments.cheque_status_at IS 'When the status last changed.';
COMMENT ON COLUMN payments.cheque_status_by IS 'The user who last changed the status. No FK, by design - see the header.';

-- --------------------------------------------- prove the data fits FIRST ----
-- This is a real count over real rows, not an assumption. On a first run it
-- reads 0/0/0 because the five columns above were just added as NULL; on a
-- re-run, or over a database where an earlier attempt left cheque data
-- behind, it is the check that stops a constraint being added on top of rows
-- that break it. If any count is non-zero the whole migration rolls back and
-- names the number of offending rows, so the data can be looked at before
-- anything is forced.

DO $$
DECLARE
  v_bad_status   bigint;
  v_stray_fields bigint;
  v_incomplete   bigint;
BEGIN
  SELECT
    count(*) FILTER (WHERE cheque_status IS NOT NULL
                       AND cheque_status NOT IN ('pending','cleared','bounced')),
    count(*) FILTER (WHERE method <> 'cheque'
                       AND (cheque_number    IS NOT NULL
                         OR cheque_date      IS NOT NULL
                         OR cheque_status    IS NOT NULL
                         OR cheque_status_at IS NOT NULL
                         OR cheque_status_by IS NOT NULL)),
    count(*) FILTER (WHERE cheque_number IS NOT NULL
                       AND (cheque_date     IS NULL
                         OR cheque_status   IS NULL
                         OR bank_account_id IS NULL))
    INTO v_bad_status, v_stray_fields, v_incomplete
    FROM payments;

  IF v_bad_status > 0 OR v_stray_fields > 0 OR v_incomplete > 0 THEN
    RAISE EXCEPTION 'cheque tracking: % existing row(s) carry a status outside pending/cleared/bounced, % carry cheque fields on a non-cheque row, and % are a cheque with a number but no date, status or bank account. The new constraints would reject them, so nothing was changed. Rolled back.',
      v_bad_status, v_stray_fields, v_incomplete;
  END IF;

  RAISE NOTICE 'cheque tracking: % payment row(s) checked, 0 violations, constraints are safe to add.',
    (SELECT count(*) FROM payments);
END $$;

-- ----------------------------------------------------------- constraints ----
-- Shape rules, each exempting the rows that predate this migration.
--
-- A legacy cheque carries NULL in all five new columns and a NULL
-- cheque_number, so all three predicates are true of it and none of its
-- details has to be invented to satisfy them. A cheque recorded from now on
-- goes through normaliseEntry() in routes/payments.js, which supplies number,
-- date, status and bank account, so payments_cheque_complete is the database
-- holding the API to the same rule rather than trusting it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_cheque_status_values') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_cheque_status_values
      CHECK (cheque_status IS NULL OR cheque_status IN ('pending','cleared','bounced'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_cheque_fields_need_cheque') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_cheque_fields_need_cheque
      CHECK (method = 'cheque'
             OR (cheque_number    IS NULL
             AND cheque_date      IS NULL
             AND cheque_status    IS NULL
             AND cheque_status_at IS NULL
             AND cheque_status_by IS NULL));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_cheque_complete') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_cheque_complete
      CHECK (cheque_number IS NULL
             OR (cheque_date      IS NOT NULL
             AND cheque_status     IS NOT NULL
             AND bank_account_id   IS NOT NULL));
  END IF;
END $$;

-- --------------------------------------------------------------- indexes ----
-- Partial, so it carries only the cheques still in the air - the rows the
-- over-commitment guard and any "cheques outstanding" view actually read.

CREATE INDEX IF NOT EXISTS idx_payments_cheque_pending
  ON payments (user_id, cheque_date)
  WHERE cheque_status = 'pending';
