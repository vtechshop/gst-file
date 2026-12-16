-- =============================================
-- Asset capitalisation — purchase and stock into the register (Phase 2)
-- =============================================
-- Phase 1 created the register. This migration gives it the columns
-- needed to record WHERE an asset came from when it was capitalised out
-- of a purchase bill or off the shelf, and widens one CHECK so a
-- serialised unit can say it is in use rather than for sale.
--
-- ADDITIVE, with one exception. Every statement here adds a column, a
-- constraint or an index. The exception is stock_serials_status_check,
-- which is dropped and re-created with one more permitted value. That
-- direction is always safe: widening a CHECK cannot invalidate a row
-- that already satisfies the narrower one. Narrowing it back is NOT
-- safe, which is why the rollback refuses while any unit is IN_USE.
--
-- NOTHING EXISTING IS REWRITTEN. No UPDATE, no DELETE, no backfill. The
-- original purchase, its lines, and the whole stock movement history
-- stay exactly as they are - that is the requirement capitalisation is
-- built around, not a side effect of it.
--
-- WHY THREE MONEY COLUMNS AND NOT ONE. Under the Income Tax Act the cost
-- that enters the WDV block depends on whether the GST was claimed as
-- ITC: claimed, the block takes the taxable value; not claimed, the GST
-- forms part of the cost (the section 16(3) choice, made the other way).
-- Phase 3 cannot compute an honest opening WDV from a single number, so
-- the taxable value, the rate and the tax are each recorded, and
-- purchase_cost - Phase 1's column - holds the capitalised figure that
-- follows from them.
--
-- THE itc_treatment CHECK IS DELIBERATELY ABSENT. The column is here;
-- the constraint that pins its permitted values is not. The vocabulary
-- is a tax question the CA has not yet answered (plan section 7,
-- decision 4), and a CHECK written before that answer would have to be
-- dropped and re-created to change - on a table that by then holds live
-- asset data. Until it arrives the API validates the list, which is a
-- one-line change rather than a migration. The constraint ships as its
-- own small migration once the list is settled; it is not added to this
-- file after the fact, because editing an applied migration is what the
-- runner's checksum guard exists to refuse.
-- =============================================

-- ── 1. A serialised unit can be in use ───────────────────────────────
--
-- IN_USE means: this unit left the shelf into the company's own hands.
-- It is not AVAILABLE (so it cannot be sold - sellSerials refuses any
-- status but AVAILABLE, which makes rule 6 free), and it is not SOLD,
-- DAMAGED or SCRAPPED, because none of those is true of a machine the
-- business is using.
--
-- It must NEVER be added to reconcileSerials' held list. The unit left
-- stock, the CONSUMPTION movement decremented the balance, and the two
-- accounts stay matched precisely because IN_USE is excluded from it.
ALTER TABLE stock_serials DROP CONSTRAINT IF EXISTS stock_serials_status_check;
ALTER TABLE stock_serials ADD CONSTRAINT stock_serials_status_check
  CHECK (status IN ('AVAILABLE','SOLD','RETURNED','RETURNED_TO_SUPPLIER',
                    'DAMAGED','SCRAPPED','IN_USE'));


-- ── 2. Where the asset came from ─────────────────────────────────────
ALTER TABLE assets
  -- 'purchase' (capitalised straight off a bill), 'stock' (issued for
  -- company use out of inventory), or NULL for an asset someone typed in
  -- by hand, which is every Phase 1 row.
  ADD COLUMN IF NOT EXISTS capitalised_from TEXT,
  ADD COLUMN IF NOT EXISTS capitalised_at TIMESTAMPTZ,
  -- The PERSON who capitalised it. user_id stays the company; this is
  -- the second half of the same distinction Phase 1 draws with
  -- created_by, and it is SET NULL because an employee leaving must not
  -- take the asset's history with them.
  ADD COLUMN IF NOT EXISTS capitalised_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- THE STABLE IDENTITY OF A CAPITALISED PURCHASE LINE (decision 1A).
  --
  -- purchase_item_id cannot answer "has this line already been
  -- capitalised?". Saving a purchase DELETEs every one of its lines and
  -- re-inserts them (purchases.js), and assets.purchase_item_id is
  -- ON DELETE SET NULL - so an ordinary edit would silently cut the
  -- asset loose from its line, with no error and no warning.
  --
  -- purchase_line_key is built from what survives that round trip: the
  -- purchase id, the product, and the line's position among the lines of
  -- that product. warranty-sync.js already identifies an invoice line
  -- the same way, for the same reason. purchase_item_id is kept as a
  -- refreshable convenience and re-pointed inside the purchase's own
  -- transaction; this key is what the duplicate guard actually uses.
  ADD COLUMN IF NOT EXISTS purchase_line_key TEXT,

  -- The CONSUMPTION movement this capitalisation wrote. A convenience
  -- pointer: the movement itself already carries source_type='asset' and
  -- source_id=<this asset>, so the link exists in the ledger either way.
  -- SET NULL, because a movement is history and an asset must not be
  -- taken with it if one is ever removed.
  ADD COLUMN IF NOT EXISTS stock_movement_id UUID REFERENCES stock_movements(id) ON DELETE SET NULL,

  -- ── What the unit cost, read off the purchase line and never retyped
  ADD COLUMN IF NOT EXISTS purchase_taxable_value DECIMAL(15,2),
  ADD COLUMN IF NOT EXISTS purchase_gst_percentage DECIMAL(5,2),
  ADD COLUMN IF NOT EXISTS purchase_gst_amount DECIMAL(15,2),

  -- ── The tax position, RECORDED, never decided by the application ───
  -- Phase 2 reverses no credit, changes no return and moves not one
  -- rupee of GSTR-3B. It writes down what was done so a CA can answer
  -- the question, and so Phase 7's section 18(6) computation at disposal
  -- has the facts it needs.
  ADD COLUMN IF NOT EXISTS itc_treatment TEXT,
  -- 'YYYY-MM', the tax period the original credit was claimed in. GSTR-9
  -- Table 6 needs it, and the disposal computation cannot be done
  -- without it.
  ADD COLUMN IF NOT EXISTS itc_claimed_period TEXT,
  -- Rules 42 and 43 turn on USE, not on the accounting classification.
  ADD COLUMN IF NOT EXISTS intended_use TEXT,
  -- The CA's own words, once they have given them.
  ADD COLUMN IF NOT EXISTS itc_note TEXT;


-- ── 3. The constraints ───────────────────────────────────────────────
--
-- ADD CONSTRAINT has no IF NOT EXISTS, so each is guarded by its own
-- existence check - the same shape migration_purchase_order_payments.sql
-- uses. Re-running this file is then a no-op rather than an error.
DO $CAP$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.assets'::regclass
                    AND conname  = 'assets_capitalised_from_values') THEN
    ALTER TABLE assets ADD CONSTRAINT assets_capitalised_from_values
      CHECK (capitalised_from IS NULL OR capitalised_from IN ('purchase','stock'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.assets'::regclass
                    AND conname  = 'assets_intended_use_values') THEN
    ALTER TABLE assets ADD CONSTRAINT assets_intended_use_values
      CHECK (intended_use IS NULL OR intended_use IN
        ('wholly_taxable','mixed','exempt','non_business'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.assets'::regclass
                    AND conname  = 'assets_itc_period_shape') THEN
    ALTER TABLE assets ADD CONSTRAINT assets_itc_period_shape
      CHECK (itc_claimed_period IS NULL OR itc_claimed_period ~ '^[0-9]{4}-[0-9]{2}$');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.assets'::regclass
                    AND conname  = 'assets_purchase_tax_nonneg') THEN
    ALTER TABLE assets ADD CONSTRAINT assets_purchase_tax_nonneg
      CHECK ((purchase_taxable_value  IS NULL OR purchase_taxable_value  >= 0)
         AND (purchase_gst_amount     IS NULL OR purchase_gst_amount     >= 0)
         AND (purchase_gst_percentage IS NULL OR purchase_gst_percentage >= 0));
  END IF;
END $CAP$;


-- ── 4. The duplicate guards ──────────────────────────────────────────
--
-- Both are PARTIAL, because both columns are NULL on every hand-typed
-- asset and a plain unique index would allow exactly one of those per
-- company. The guards are in the database and not only in the endpoint
-- so that two people capitalising the same unit at the same moment have
-- the question settled at COMMIT: one wins, the other gets the 409.

-- One asset per serialised unit, ever.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_serial
  ON assets (user_id, serial_id) WHERE serial_id IS NOT NULL;

-- One asset per purchase line. See purchase_line_key above for why this
-- is not purchase_item_id.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_purchase_line
  ON assets (user_id, purchase_line_key) WHERE purchase_line_key IS NOT NULL;

-- "What was capitalised, and when" - the ITC review report's own query.
CREATE INDEX IF NOT EXISTS idx_assets_capitalised
  ON assets (user_id, capitalised_from, capitalised_at)
  WHERE capitalised_from IS NOT NULL;
