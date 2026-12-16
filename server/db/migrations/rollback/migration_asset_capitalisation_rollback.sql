-- =====================================================================
-- Rollback for migration_asset_capitalisation.sql
--
-- READ THIS BEFORE RUNNING IT.
--
-- Dropping the twelve columns and the three indexes is harmless in the
-- sense that nothing else reads them - but it does destroy the record of
-- where every capitalised asset came from, what it cost before tax, and
-- how its ITC was treated. The assets themselves survive; their
-- provenance does not. That is a real loss, so do not run this to tidy
-- up. Run it only to undo a migration that should not have been applied.
--
-- Narrowing stock_serials_status_check back is NOT harmless, and this
-- script REFUSES to do it while any unit is IN_USE. Those rows would
-- fail the narrower CHECK: PostgreSQL would reject the constraint
-- outright, or - worse, if someone "fixed" it by rewriting the status -
-- the units would silently reappear as sellable stock while a machine
-- the business is actually using sits in the Asset Register. The script
-- will not make that decision. Reverse those capitalisations through the
-- application first, which returns each unit to AVAILABLE and puts the
-- stock back properly.
--
-- This is the same refusal migration_purchase_order_payments_rollback.sql
-- makes before it would orphan a payment.
-- =====================================================================

-- ── The refusal. Before anything destructive. ────────────────────────
DO $$
DECLARE
  n_in_use     bigint;
  n_capitalised bigint;
BEGIN
  SELECT count(*) INTO n_in_use
    FROM stock_serials WHERE status = 'IN_USE';

  IF n_in_use <> 0 THEN
    RAISE EXCEPTION
      'refusing to roll back: % serialised unit(s) are IN_USE and narrowing stock_serials_status_check would make those rows invalid. Reverse those capitalisations in the application first - that returns each unit to AVAILABLE and puts the stock back.',
      n_in_use;
  END IF;

  SELECT count(*) INTO n_capitalised
    FROM assets WHERE capitalised_from IS NOT NULL;

  IF n_capitalised <> 0 THEN
    RAISE NOTICE
      'proceeding: % asset(s) were capitalised. They will KEEP their asset number, name, cost and location, and LOSE the record of which purchase or stock unit they came from, their pre-tax value and their ITC flag.',
      n_capitalised;
  END IF;
END $$;


-- ── Indexes ──────────────────────────────────────────────────────────
DROP INDEX IF EXISTS uq_assets_serial;
DROP INDEX IF EXISTS uq_assets_purchase_line;
DROP INDEX IF EXISTS idx_assets_capitalised;


-- ── Constraints ──────────────────────────────────────────────────────
-- assets_itc_treatment_values is not listed: this migration never added
-- it. See the header of migration_asset_capitalisation.sql.
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_capitalised_from_values;
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_intended_use_values;
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_itc_period_shape;
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_purchase_tax_nonneg;


-- ── Columns ──────────────────────────────────────────────────────────
ALTER TABLE assets
  DROP COLUMN IF EXISTS capitalised_from,
  DROP COLUMN IF EXISTS capitalised_at,
  DROP COLUMN IF EXISTS capitalised_by,
  DROP COLUMN IF EXISTS purchase_line_key,
  DROP COLUMN IF EXISTS stock_movement_id,
  DROP COLUMN IF EXISTS purchase_taxable_value,
  DROP COLUMN IF EXISTS purchase_gst_percentage,
  DROP COLUMN IF EXISTS purchase_gst_amount,
  DROP COLUMN IF EXISTS itc_treatment,
  DROP COLUMN IF EXISTS itc_claimed_period,
  DROP COLUMN IF EXISTS intended_use,
  DROP COLUMN IF EXISTS itc_note;


-- ── The CHECK, last, and only now that nothing holds IN_USE ──────────
ALTER TABLE stock_serials DROP CONSTRAINT IF EXISTS stock_serials_status_check;
ALTER TABLE stock_serials ADD CONSTRAINT stock_serials_status_check
  CHECK (status IN ('AVAILABLE','SOLD','RETURNED','RETURNED_TO_SUPPLIER',
                    'DAMAGED','SCRAPPED'));
