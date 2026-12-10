-- =====================================================================
-- Rollback: an advance paid against a Purchase Order
--
-- READ THIS BEFORE RUNNING IT.
--
-- Dropping purchase_orders.amount_paid and .payment_status is harmless:
-- both are caches recomputed from the payments ledger, and the ledger is
-- not touched here.
--
-- Narrowing payments.invoice_type back is NOT harmless. Any payment
-- recorded against a purchase order holds invoice_type = 'purchase_order',
-- and the narrowed CHECK would refuse those rows. So this script REFUSES
-- to narrow the constraint while such rows exist, rather than deleting
-- them to make itself succeed. If you genuinely want them gone, decide
-- that deliberately and delete them yourself first - this script will not
-- make that decision for you, because it is the one step here that
-- destroys a record of money.
-- =====================================================================

DO $$
DECLARE
  n_po_payments bigint;
BEGIN
  SELECT count(*) INTO n_po_payments
    FROM payments WHERE invoice_type = 'purchase_order';

  IF n_po_payments <> 0 THEN
    RAISE EXCEPTION
      'refusing to roll back: % payment(s) are recorded against purchase orders and narrowing invoice_type would orphan them. Deal with those rows deliberately first.',
      n_po_payments;
  END IF;
END $$;

-- Safe now: no row holds the value being removed from the permitted set.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.payments'::regclass
       AND conname  = 'payments_invoice_type_values'
  ) THEN
    ALTER TABLE payments DROP CONSTRAINT payments_invoice_type_values;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.payments'::regclass
       AND conname  = 'payments_invoice_type_check'
  ) THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_invoice_type_check
      CHECK (invoice_type IN ('b2b', 'b2c', 'purchase'));
  END IF;
END $$;

ALTER TABLE purchase_orders
  DROP CONSTRAINT IF EXISTS purchase_orders_payment_status_values;

ALTER TABLE purchase_orders DROP COLUMN IF EXISTS payment_status;
ALTER TABLE purchase_orders DROP COLUMN IF EXISTS amount_paid;

-- Guarded: a database built straight from schema.sql has no bookkeeping
-- table, and a rollback that cannot run there is a rollback nobody can
-- rehearse before pointing it at production.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    DELETE FROM schema_migrations WHERE id = 'migration_purchase_order_payments';
  END IF;
END $$;
