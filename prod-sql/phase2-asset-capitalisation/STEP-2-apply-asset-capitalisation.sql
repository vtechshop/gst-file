-- ===========================================================================
--  STEP 2 - APPLY.  THIS ONE WRITES. Run it only after STEP 1 said GO.
--
--  Gate A, Phase 2 Asset capitalisation.
--  Prepared 2026-12-11 from
--  server/db/migrations/migration_asset_capitalisation.sql
--  sha256 00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807
-- ===========================================================================
--
--  WHAT IS IN THIS FILE
--    1. BEGIN, the migration runner's own advisory lock, and a guard that
--       refuses to run on the wrong database, without Phase 1, or a second
--       time.
--    2. The migration, reproduced BYTE FOR BYTE from
--       server/db/migrations/migration_asset_capitalisation.sql. Nothing in
--       it was rewritten, reordered, shortened or "improved". Its own
--       section is marked with a #### banner at each end so you can see
--       where it starts and stops.
--    3. The one row the migration runner would have written into
--       schema_migrations, so a later `npm run migrate` sees this migration
--       as done and does not try to apply it again.
--    4. COMMIT.
--
--    Items 1, 3 and 4 are the wrapper. They are NOT part of the migration
--    file, and they are listed here rather than hidden so that nothing in
--    this file is a silent change to the migration.
--
--  THIS ALTERS EXISTING TABLES. PHASE 1 DID NOT.
--    Phase 1 only created new tables, so its pack could promise it was
--    incapable of touching existing data. This one cannot make that
--    promise in the same words, so here is the precise truth:
--
--      stock_serials   ONE CHECK constraint is dropped and re-created with
--                      one extra permitted value, 'IN_USE'. No row is read
--                      for its data, no row is written. Postgres does
--                      validate the new constraint against every row,
--                      which is a scan, not a change.
--      assets          12 columns added (all nullable, no DEFAULT, so this
--                      is a catalogue change and not a table rewrite), 4
--                      CHECK constraints added, 3 indexes created.
--
--    There is still no INSERT, no UPDATE, no DELETE, no TRUNCATE and no
--    backfill anywhere in the migration. Every new column arrives NULL on
--    every existing row, and the only row this FILE writes is the single
--    schema_migrations row at the end.
--
--  WHAT IT LOCKS, AND FOR HOW LONG
--    Re-adding a CHECK takes ACCESS EXCLUSIVE on its table for the length
--    of the validation scan: while it runs, nothing else can read or write
--    stock_serials. The same applies to assets for its four CHECKs and
--    three index builds. STEP 1's PF7 told you how many rows each table
--    holds. For tables of a few thousand rows this is milliseconds and you
--    need no maintenance window; if PF7 showed stock_serials in the
--    millions, run this when the shop is quiet.
--
--    The 12 ADD COLUMNs are not the expensive part. Because every one is
--    nullable with no DEFAULT, Postgres records them in the catalogue and
--    does not touch a single existing row.
--
--  ALL OR NOTHING
--    Everything is inside one transaction. The migration file does not open
--    a transaction of its own, which is exactly why the runner wraps it in
--    one - so this wrapper does the same thing the runner would. If
--    anything fails, the whole thing rolls back and your database is
--    untouched. There is no half-applied state, and in particular there is
--    no moment visible to anyone else in which stock_serials has no status
--    constraint: the DROP and the ADD commit together or not at all.
--
--  WHAT IS DELIBERATELY NOT HERE
--    A CHECK constraint on itc_treatment. The permitted vocabulary is a tax
--    question your CA has not yet answered, so the application validates
--    the list and the database does not. When the answer arrives it ships
--    as its own small migration. DO NOT add it to this file: migrator.js
--    compares the recorded checksum against the file on disk and refuses
--    to run at all if they differ.
--
--  HOW TO RUN IT IN THE NEON SQL EDITOR
--    Paste the WHOLE file and run it once. Do not run it statement by
--    statement: the BEGIN and the COMMIT must stay one unit. If the editor
--    reports an error, read the error - you are already rolled back.
--
--  BEFORE YOU RUN IT
--    1. Take a Neon branch of production first. It is instant, copy-on-write,
--       and it is the real rollback. The rollback script is a tidy-up, not a
--       net.
--    2. Run this file on that branch, confirm it commits clean, then run
--       STEP 3 on the branch.
--    3. Only then run it on production.
-- ===========================================================================

BEGIN;

-- The migration runner's own advisory lock (LOCK_KEY in
-- server/src/db/migrator.js), so a deploy that starts a migrate run mid-way
-- waits instead of interleaving with this. Released automatically on COMMIT
-- or ROLLBACK.
SELECT pg_advisory_xact_lock(4021979);

-- Refuse to run anywhere that is not a migrated application database, refuse
-- to run without Phase 1, and refuse to run twice.
DO $GATEA$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = current_schema() AND table_name = 'schema_migrations') THEN
    RAISE EXCEPTION 'This database has no schema_migrations table, so it is not the application database. Rolled back. (connected to: %)', current_database();
  END IF;

  -- Phase 2 builds on Phase 1's table. Without it, every ALTER below is
  -- against something that does not exist.
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = current_schema() AND table_name = 'assets') THEN
    RAISE EXCEPTION 'There is no assets table: Phase 1 (migration_asset_register) has not been applied here. Rolled back. (connected to: %, schema %)', current_database(), current_schema();
  END IF;

  IF (SELECT count(*) FROM information_schema.tables
       WHERE table_schema = current_schema()
         AND table_name IN ('users','stock_movements','stock_serials')) <> 3 THEN
    RAISE EXCEPTION 'One or more of users, stock_movements, stock_serials is missing - the new columns point foreign keys at them. Rolled back. (connected to: %, schema %)', current_database(), current_schema();
  END IF;

  -- Already applied. Refused rather than half-repeated: the ADD COLUMNs are
  -- IF NOT EXISTS and would be no-ops, but stopping here keeps the
  -- bookkeeping row and the schema honest about when this ran.
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'assets'
                AND column_name = 'capitalised_from') THEN
    RAISE EXCEPTION 'assets.capitalised_from already exists - this migration has already been applied. Rolled back deliberately: run STEP 3 instead. (connected to: %)', current_database();
  END IF;

  -- The constraint this migration is about to drop must be the one STEP 1
  -- read. Dropping a constraint nobody has looked at is how a rule
  -- disappears silently.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'stock_serials_status_check'
                    AND conrelid = 'public.stock_serials'::regclass) THEN
    RAISE EXCEPTION 'stock_serials has no constraint named stock_serials_status_check. This migration re-creates that name and will not drop something it cannot identify. Rolled back. (connected to: %)', current_database();
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'stock_serials_status_check'
                AND conrelid = 'public.stock_serials'::regclass
                AND pg_get_constraintdef(oid) LIKE '%IN_USE%') THEN
    RAISE EXCEPTION 'stock_serials_status_check already permits IN_USE - something has already widened it. Rolled back deliberately: send me the STEP 1 PF4 row. (connected to: %)', current_database();
  END IF;

  -- The one thing that could fail on real data. Caught here with a sentence
  -- rather than as a unique-violation from CREATE INDEX 60 lines later.
  IF EXISTS (SELECT 1 FROM assets WHERE serial_id IS NOT NULL
              GROUP BY user_id, serial_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Two or more existing assets share a (user_id, serial_id), so uq_assets_serial cannot be created. Rolled back. Run STEP 1 PF5 and send me its rows. (connected to: %)', current_database();
  END IF;
END $GATEA$;


-- ###########################################################################
-- #  BEGIN migration_asset_capitalisation.sql - BYTE FOR BYTE, UNCHANGED    #
-- ###########################################################################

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

-- ###########################################################################
-- #  END migration_asset_capitalisation.sql                                 #
-- ###########################################################################


-- ---------------------------------------------------------------------------
--  THE RUNNER'S BOOKKEEPING ROW. Wrapper, not migration.
--
--  server/src/db/migrator.js records every migration it applies in
--  schema_migrations (id, filename, checksum, applied_at, execution_ms,
--  baselined). The id is the filename without .sql; the checksum is the
--  sha256 of the file's bytes. Hostinger never runs prestart, so the runner
--  will not have written this row - we write it by hand, exactly as the
--  runner would have.
--
--  THE CHECKSUM MUST BE EXACT. migrator.js compares the recorded checksum
--  against the file on disk and REFUSES TO RUN AT ALL if they differ
--  ("migration file(s) changed after being applied"). The value below is the
--  sha256 of migration_asset_capitalisation.sql as it stands in the working
--  tree at the time this pack was prepared. If that file is ever edited -
--  even a comment, even to add the itc_treatment CHECK - a later migrate run
--  will stop with a checksum mismatch until the recorded value is updated
--  deliberately. That is why the itc_treatment constraint will ship as its
--  own migration and not as an edit to this one.
--
--  baselined = FALSE because this migration genuinely ran here. TRUE would
--  mean "recorded without being executed", which is not what happened.
--
--  execution_ms is left NULL: we did not measure it, and inventing a number
--  would be a lie in the audit trail.
-- ---------------------------------------------------------------------------

INSERT INTO schema_migrations (id, filename, checksum, baselined)
VALUES ('migration_asset_capitalisation',
        'migration_asset_capitalisation.sql',
        '00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807',
        FALSE)
ON CONFLICT (id) DO NOTHING;


-- ===========================================================================
--  Nothing above this line has been made permanent yet.
--  COMMIT makes the widened serial constraint, the twelve columns, the four
--  CHECK constraints, the three indexes and the one tracking row permanent
--  together. If anything raised an exception you are already rolled back,
--  and this COMMIT is a no-op on an aborted transaction - read the error.
--
--  AFTER IT COMMITS: run STEP-3-verify-after.sql and send me its output.
--  Do NOT deploy the application code (Gate D) until STEP 3 is clean: the
--  code reads these twelve columns and writes the IN_USE status, and the
--  live Asset Register will fail without them.
-- ===========================================================================

COMMIT;
