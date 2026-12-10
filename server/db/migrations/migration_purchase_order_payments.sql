-- =====================================================================
-- An advance paid against a Purchase Order
--
-- A purchase order is a commitment, not a bill, but money moves against it
-- long before the goods do: a vendor who wants 30% up front is paid 30% up
-- front, and until now this system had nowhere to put that. The payment
-- was either not recorded at all or filed against a purchase that did not
-- exist yet.
--
-- WHAT THIS DOES NOT DO, deliberately. An advance recorded here stays on
-- the purchase order. It is NOT carried into the purchase bill that
-- /purchase-orders/:id/receive creates, and that bill opens unpaid exactly
-- as it does today. The reason is that one order can be received in parts
-- and so can produce several bills; spreading one advance across them is a
-- rule with a wrong answer (money counted twice) that is worse than the
-- problem it solves. The order shows what was paid against it; the person
-- settling the bill applies it. See the note in routes/purchase-orders.js.
--
-- Three changes, all additive:
--
--   1. purchase_orders.amount_paid    - DEFAULT 0, so every order already
--                                       on the books reads as nothing paid,
--                                       which is what it has always meant.
--   2. purchase_orders.payment_status - DEFAULT 'unpaid', same reasoning.
--                                       NOT the same thing as .status,
--                                       which is the FULFILMENT lifecycle
--                                       (DRAFT -> SENT -> ... -> CLOSED).
--                                       An order can be FULLY_RECEIVED and
--                                       unpaid, or DRAFT and paid in
--                                       advance; neither constrains the
--                                       other and nothing here couples them.
--   3. payments.invoice_type          - the CHECK is WIDENED to admit
--                                       'purchase_order'. Widening a CHECK
--                                       cannot invalidate an existing row:
--                                       the permitted set only grows, so
--                                       every row that passed the old
--                                       constraint passes the new one. The
--                                       assertion below proves that on this
--                                       database rather than asserting it.
--
-- No row of any business table is read or written. No foreign key is added
-- (the count of single-column FKs to users(id) stays at 50, which
-- migration_receipt_voucher_items.sql asserts) and no index is dropped.
-- =====================================================================

-- ── 1 & 2: the two cached totals on the order header ──────────────────
--
-- Exactly the pair routes/payments.js recomputes for every other document
-- type. purchase_orders already has total_amount, which is the third
-- column that router needs, so adding these two is all it takes for an
-- order to become payable.
ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0;

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.purchase_orders'::regclass
       AND conname  = 'purchase_orders_payment_status_values'
  ) THEN
    ALTER TABLE purchase_orders
      ADD CONSTRAINT purchase_orders_payment_status_values
      CHECK (payment_status IN ('unpaid', 'partial', 'paid'));
  END IF;
END $$;

-- ── 3: let a payment name a purchase order ────────────────────────────
--
-- Prove first, change second. If any row somehow holds a value outside the
-- widened set the migration stops here rather than dropping a constraint
-- it cannot put back.
DO $$
DECLARE
  n_bad bigint;
BEGIN
  SELECT count(*) INTO n_bad
    FROM payments
   WHERE invoice_type NOT IN ('b2b', 'b2c', 'purchase', 'purchase_order');
  IF n_bad <> 0 THEN
    RAISE EXCEPTION
      'payments holds % row(s) whose invoice_type is outside the widened set; refusing to touch the constraint',
      n_bad;
  END IF;
END $$;

-- The constraint is inline in schema.sql, so its name is whatever Postgres
-- generated. Found by what it constrains rather than by a name this
-- migration would be guessing at.
DO $$
DECLARE
  c_name text;
BEGIN
  SELECT con.conname INTO c_name
    FROM pg_constraint con
   WHERE con.conrelid = 'public.payments'::regclass
     AND con.contype  = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%invoice_type%'
     AND pg_get_constraintdef(con.oid) NOT ILIKE '%purchase_order%'
   LIMIT 1;

  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE payments DROP CONSTRAINT %I', c_name);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.payments'::regclass
       AND conname  = 'payments_invoice_type_values'
  ) THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_invoice_type_values
      CHECK (invoice_type IN ('b2b', 'b2c', 'purchase', 'purchase_order'));
  END IF;
END $$;

-- ── proof the three changes landed, and that nothing else moved ───────
DO $$
DECLARE
  n_cols       integer;
  n_status_chk integer;
  n_type_chk   integer;
  n_fk_users   integer;
BEGIN
  SELECT count(*) INTO n_cols
    FROM information_schema.columns
   WHERE table_schema = current_schema()
     AND table_name   = 'purchase_orders'
     AND column_name IN ('amount_paid', 'payment_status');

  SELECT count(*) INTO n_status_chk
    FROM pg_constraint
   WHERE conrelid = 'public.purchase_orders'::regclass
     AND conname  = 'purchase_orders_payment_status_values';

  SELECT count(*) INTO n_type_chk
    FROM pg_constraint
   WHERE conrelid = 'public.payments'::regclass
     AND conname  = 'payments_invoice_type_values';

  -- migration_cascade_protection.sql left 50 single-column RESTRICT edges
  -- to users(id) and migration_receipt_voucher_items.sql asserts that
  -- count. This migration adds none, so 50 is still 50 after it.
  --
  -- RESTRICT only ('r'). The SET NULL edges (created_by, cancelled_by and
  -- the rest) are a different population and a much larger one — counting
  -- every single-column edge regardless of action gives 106 here, which is
  -- not the number any migration in this chain has ever asserted.
  SELECT count(*) INTO n_fk_users
    FROM pg_constraint
   WHERE contype = 'f'
     AND confrelid = 'public.users'::regclass
     AND confdeltype = 'r'
     AND array_length(conkey, 1) = 1;

  IF n_cols <> 2 THEN
    RAISE EXCEPTION 'expected amount_paid and payment_status on purchase_orders, found % of 2', n_cols;
  END IF;
  IF n_status_chk <> 1 THEN
    RAISE EXCEPTION 'purchase_orders_payment_status_values is missing';
  END IF;
  IF n_type_chk <> 1 THEN
    RAISE EXCEPTION 'payments_invoice_type_values is missing';
  END IF;
  IF n_fk_users <> 50 THEN
    RAISE EXCEPTION 'this migration must not change the RESTRICT foreign keys to users(id): expected 50, found %', n_fk_users;
  END IF;
END $$;

COMMENT ON COLUMN purchase_orders.amount_paid IS
  'Advance paid against this order. Recomputed by routes/payments.js from the payments ledger; never written by hand. Not carried into the purchase bill created on receipt.';
COMMENT ON COLUMN purchase_orders.payment_status IS
  'unpaid | partial | paid, for the ADVANCE only. Independent of .status, which is the fulfilment lifecycle.';
