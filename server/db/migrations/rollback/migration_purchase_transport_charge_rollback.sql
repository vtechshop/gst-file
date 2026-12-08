-- Rollback for migration_purchase_transport_charge.sql
--
-- DESTRUCTIVE: dropping these columns discards every freight charge, rate
-- and tax recorded since the migration ran. The stored taxable_amount,
-- gst_amount, igst, cgst, sgst and total_amount on those purchases were
-- computed WITH the freight in them and are NOT recomputed here, so after
-- this runs a purchase that carried freight still totals as if it did,
-- with nothing left to say why.
--
-- Read those rows out before running this if they matter:
--   SELECT id, purchase_number, transport_charge, transport_gst_rate,
--          transport_gst_amount
--     FROM purchases
--    WHERE transport_charge IS NOT NULL;

ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_transport_charge_nonneg;
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_transport_gst_rate_range;
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_transport_gst_nonneg;

ALTER TABLE purchases
  DROP COLUMN IF EXISTS transport_charge,
  DROP COLUMN IF EXISTS transport_gst_rate,
  DROP COLUMN IF EXISTS transport_gst_amount;
