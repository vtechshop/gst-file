-- Rollback for migration_cheque_tracking.sql
--
-- A CLEAN reversal only while no cheque has been recorded with the new
-- columns. Read this before running it:
--
--   Once real cheques exist, these DROPs destroy every cheque number, date
--   and status on the books. Worse, because a pending cheque is deliberately
--   excluded from amount_paid, dropping the columns silently promotes every
--   pending cheque to cleared and inflates the recorded balances - the
--   recompute in routes/payments.js would then agree with the inflated
--   figure. There is no way to tell afterwards which cheques had cleared.
--
--   After the feature is live the correct recovery is the Neon branch taken
--   before the migration, or a forward fix. Not this file.
--
-- Reverse order of the migration: index, then constraints, then columns.

BEGIN;

DROP INDEX IF EXISTS idx_payments_cheque_pending;

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_cheque_complete;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_cheque_fields_need_cheque;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_cheque_status_values;

ALTER TABLE payments DROP COLUMN IF EXISTS cheque_status_by;
ALTER TABLE payments DROP COLUMN IF EXISTS cheque_status_at;
ALTER TABLE payments DROP COLUMN IF EXISTS cheque_status;
ALTER TABLE payments DROP COLUMN IF EXISTS cheque_date;
ALTER TABLE payments DROP COLUMN IF EXISTS cheque_number;

DELETE FROM schema_migrations WHERE id = 'migration_cheque_tracking';

COMMIT;
