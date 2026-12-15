-- ===========================================================================
--  STEP 2 - APPLY.  THIS ONE WRITES. Run it only after STEP 1 said GO.
--
--  Gate A, invoice_return_adjustments (defective / old machine taken in
--  part exchange on a sales invoice).
--  Prepared 2026-12-15 from
--  server/db/migrations/migration_invoice_return_adjustments.sql
--  (134 lines, 6810 bytes,
--   sha256 ad1cd92b796186edec76ac7e6888ecc8ffbb3e64d2121f578ef37e42760eef1f)
-- ===========================================================================
--
--  WHAT IS IN THIS FILE
--    1. BEGIN, and the migration runner's own advisory lock.
--    2. A guard block that refuses to run on the wrong database, refuses
--       without the tables the foreign keys need, and refuses to run twice.
--    3. migration_invoice_return_adjustments.sql, BYTE FOR BYTE.
--    4. The runner's bookkeeping row, written by hand.
--    5. COMMIT.
--
--    Items 1, 2, 4 and 5 are wrapper. Item 3 is the migration and is not
--    edited here - it is the same bytes the checksum above was taken from,
--    which is what makes the recorded checksum honest.
--
--  EVERY SCHEMA CHANGE THIS MAKES, IN FULL
--    CREATE TABLE invoice_return_adjustments, with
--      18 columns   id, user_id, created_by, invoice_id, invoice_type,
--                   invoice_item_id, machine_name, brand_model,
--                   size_specification, quantity, condition, return_value,
--                   reason, remarks, tax_treatment, applied_adjustment,
--                   created_at, updated_at
--      3 foreign keys
--                   user_id          -> users(id)          ON DELETE RESTRICT
--                   created_by       -> users(id)          ON DELETE SET NULL
--                   invoice_item_id  -> invoice_items(id)  ON DELETE SET NULL
--      8 CHECK constraints
--                   invoice_type IN ('b2b','b2c')
--                   condition IN ('DEFECTIVE','DAMAGED','REPAIR_PENDING')
--                   tax_treatment IN ('record_only','net_of_exchange')
--                   quantity > 0
--                   return_value >= 0
--                   applied_adjustment >= 0
--                   applied_adjustment <= return_value
--                   tax_treatment <> 'record_only' OR applied_adjustment = 0
--      1 primary key index + 3 secondary indexes
--                   invoice_return_adjustments_pkey (id)
--                   idx_invoice_return_adjustments_invoice (invoice_id, invoice_type)
--                   idx_invoice_return_adjustments_user (user_id, created_at DESC)
--                   idx_invoice_return_adjustments_item (invoice_item_id)
--                     WHERE invoice_item_id IS NOT NULL
--    and ONE row in schema_migrations.
--
--    THAT IS THE COMPLETE LIST. No ALTER of any existing table, no DROP of
--    anything, no change to any existing constraint or index, and no
--    INSERT, UPDATE or DELETE against any business table.
--
--  TENANT ISOLATION
--    user_id is NOT NULL and ON DELETE RESTRICT, matching the correction
--    made across this schema: deleting a user must not silently take a
--    filed invoice's trade-in with it. created_by is SET NULL, because an
--    employee leaving should not block the delete of their own account nor
--    destroy the record of what a customer handed over. Nothing here is
--    CASCADE, and STEP 3 proves the database-wide CASCADE count is still
--    whatever it was before (which should be 0).
--
--  THE TAX TREATMENT STAYS record_only
--    tax_treatment DEFAULT 'record_only', applied_adjustment DEFAULT 0, and
--    a CHECK that refuses record_only with a non-zero deduction. Applying
--    this enables NOTHING: the invoice totals are computed exactly as they
--    are today and the trade-in does not reduce the taxable value. Turning
--    that on would need a code change, two environment variables and a
--    CA's written confirmation, none of which this file provides.
--
--  WHAT IT LOCKS, AND FOR HOW LONG
--    CREATE TABLE locks nothing that already exists. Declaring the three
--    foreign keys takes a brief SHARE ROW EXCLUSIVE lock on users and
--    invoice_items - it blocks writes to those two tables for the moment
--    it is held, not reads, and there is no table scan because the new
--    table is empty. Expect milliseconds. No maintenance window needed.
--
--  ALL OR NOTHING
--    One transaction. If any statement raises, the whole thing rolls back
--    and the database is exactly as it was - including the bookkeeping
--    row. There is no half-applied state to clean up.
--
--  WHAT IS DELIBERATELY NOT HERE
--    No GRANT, no ROLE change, no extension creation. uuid_generate_v4()
--    must already exist (STEP 1 PF5 checks); creating an extension is a
--    different kind of change and is not smuggled into a table migration.
--
--  HOW TO RUN IT IN THE NEON SQL EDITOR
--    Paste the WHOLE file and run it once. Do not run it statement by
--    statement: the guard block and the COMMIT belong to the same
--    transaction as the migration, and running them apart defeats both.
--
--  BEFORE YOU RUN IT
--    1. STEP 1 said GO.
--    2. The Neon database selector shows the production project, not a
--       branch. I cannot tell them apart - only you can.
--    3. You have run STEP 2 and STEP 3 on a Neon branch first and they
--       were clean. The branch is instant and is the real rollback.
--    4. Re-hash the migration and confirm it is still
--       ad1cd92b796186edec76ac7e6888ecc8ffbb3e64d2121f578ef37e42760eef1f
--       sha256sum server/db/migrations/migration_invoice_return_adjustments.sql
--       If it differs, this pack is stale - do not run it.
-- ===========================================================================

BEGIN;

-- The migration runner's own advisory lock (LOCK_KEY in
-- server/src/db/migrator.js), so a deploy that starts a migrate run mid-way
-- waits instead of interleaving with this. Released on COMMIT or ROLLBACK.
SELECT pg_advisory_xact_lock(4021979);

-- Refuse to run anywhere that is not a migrated application database,
-- refuse without the tables the foreign keys need, and refuse to run twice.
DO $GATERA$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = current_schema() AND table_name = 'schema_migrations') THEN
    RAISE EXCEPTION 'This database has no schema_migrations table, so it is not the application database. Rolled back. (connected to: %)', current_database();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = current_schema() AND table_name = 'users') THEN
    RAISE EXCEPTION 'There is no users table - user_id and created_by point at it. Rolled back. (connected to: %, schema %)', current_database(), current_schema();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = current_schema() AND table_name = 'invoice_items') THEN
    RAISE EXCEPTION 'There is no invoice_items table - invoice_item_id points at it. Rolled back. (connected to: %, schema %)', current_database(), current_schema();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'uuid_generate_v4') THEN
    RAISE EXCEPTION 'uuid_generate_v4() does not exist here, so the primary key default cannot be created. Rolled back. (connected to: %)', current_database();
  END IF;

  -- Already applied. Refused rather than repeated: CREATE TABLE IF NOT
  -- EXISTS would be a silent no-op, and stopping here keeps the
  -- bookkeeping row and the schema honest about when this ran.
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema()
                AND table_name = 'invoice_return_adjustments') THEN
    RAISE EXCEPTION 'invoice_return_adjustments already exists - this migration has already been applied. Rolled back deliberately: run STEP 3 instead. (connected to: %)', current_database();
  END IF;

  -- A name already taken by something else. CREATE INDEX here is IF NOT
  -- EXISTS, so without this the wrong object would be kept in silence and
  -- the migration would report success.
  IF EXISTS (SELECT 1 FROM pg_class
              WHERE relname IN ('idx_invoice_return_adjustments_invoice',
                                'idx_invoice_return_adjustments_user',
                                'idx_invoice_return_adjustments_item')) THEN
    RAISE EXCEPTION 'One of the three index names this migration creates is already in use by another object. Rolled back: run STEP 1 PF4 and send me its rows. (connected to: %)', current_database();
  END IF;
END $GATERA$;


-- ###########################################################################
-- #  BEGIN migration_invoice_return_adjustments.sql - BYTE FOR BYTE         #
-- ###########################################################################

-- =============================================
-- Defective machine / old machine return adjustments on a sales invoice.
--
-- A customer buying a new machine hands over an old one. Until now there
-- was nowhere to record what came back: the invoice carried the new
-- machine and the old one existed only in someone's memory.
--
-- ENTIRELY ADDITIVE. One new table. No existing row is read, rewritten or
-- deleted, no existing column changes type or nullability, and NOTHING
-- HERE CHANGES HOW ANY INVOICE TOTAL IS COMPUTED. An invoice saved before
-- this migration and the same invoice saved after it carry identical
-- taxable_amount, gst_amount, igst, cgst, sgst and total_amount.
--
-- WHY THE TAX BASE IS UNTOUCHED
--   Taking an old machine as part payment means the price is not wholly in
--   money, which puts the supply under Rule 27 of the CGST Rules (open
--   market value) rather than s.15(1). The deduction the feature was
--   originally asked for would therefore understate tax. The owner's
--   instruction of 15 December 2026 is to record the return and leave the
--   GST calculation alone until a CA confirms otherwise in writing. That
--   decision lives in shared/return-adjustment-rules.js; this table only
--   stores what was received.
--
-- NOT STOCK. These rows are deliberately NOT in stock_serials and NOT in
--   products:
--     - a returned machine is usually another brand's, with no product row;
--     - nothing here may become sellable stock by accident (requirement 4);
--     - stock_serials.status is governed by a CHECK constraint that a
--       separate, still-unapplied migration also rewrites, and two
--       migrations editing one constraint is how a rule disappears.
--   If these machines ever need to become sellable, that is a deliberate
--   future migration that moves a row INTO stock, not a join added here.
--
-- NOT A SALES RETURN. sales_returns covers goods the customer bought from
--   us and gave back, against the original invoice, as a credit note under
--   s.34. This is the opposite direction: goods arriving that we never
--   sold. Keeping them apart stops a trade-in appearing in credit-note
--   workings and in GSTR-1 amendments where it does not belong.
-- =============================================

CREATE TABLE IF NOT EXISTS invoice_return_adjustments (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,

  -- ON DELETE RESTRICT, not CASCADE. Almost every tenant table in this
  -- schema used to cascade from users(id), so deleting one user took its
  -- whole GST history with it; that was corrected across the schema and
  -- must not be reintroduced here. A trade-in is part of the record of an
  -- invoice that has been filed.
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- The invoice this machine came in against. invoice_id is not a foreign
  -- key for the same reason invoice_items.invoice_id is not: the row can
  -- belong to either b2b_invoices or b2c_invoices, so the pair
  -- (invoice_id, invoice_type) is the reference and the application
  -- enforces it, exactly as it does for invoice_items.
  invoice_id UUID NOT NULL,
  invoice_type TEXT NOT NULL CHECK (invoice_type IN ('b2b','b2c')),

  -- The NEW machine this return is offset against. Requirement 3: the old
  -- machine is linked to the new machine being supplied, not merely to the
  -- invoice. ON DELETE SET NULL rather than CASCADE: re-saving an invoice
  -- deletes and re-inserts every line, so a CASCADE here would silently
  -- destroy the record of what the customer handed over the first time
  -- anyone edited the bill. The save route re-points this column instead.
  invoice_item_id UUID REFERENCES invoice_items(id) ON DELETE SET NULL,

  -- What came back. Free text, because it is another manufacturer's
  -- machine and there is no product row to point at.
  machine_name TEXT NOT NULL,
  brand_model TEXT,
  size_specification TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,

  -- Received condition. Never 'AVAILABLE'; these values are deliberately
  -- not the stock_serials vocabulary (see the header note).
  condition TEXT NOT NULL
    CHECK (condition IN ('DEFECTIVE','DAMAGED','REPAIR_PENDING')),

  -- What the old machine was credited at. Recorded on every invoice;
  -- whether it reduces the taxable value is a question this table does
  -- not answer - see tax_treatment below.
  return_value DECIMAL(15,2) NOT NULL DEFAULT 0,

  reason TEXT,
  remarks TEXT,

  -- WHICH TREATMENT WAS LIVE WHEN THIS ROW WAS WRITTEN.
  --
  -- Stored per row, not read from configuration at display time, for the
  -- same reason invoice_items carries its own gst_treatment: a setting
  -- changed later must not retrospectively restate an invoice that has
  -- already been filed. 'record_only' means the invoice charged GST on the
  -- full value and this figure changed nothing.
  tax_treatment TEXT NOT NULL DEFAULT 'record_only'
    CHECK (tax_treatment IN ('record_only','net_of_exchange')),

  -- How much was ACTUALLY subtracted before GST. Always 0 under
  -- record_only. Held separately from return_value so that "what the
  -- customer was credited" and "what the tax base was reduced by" can
  -- never be confused for one another by a later reader, and so an audit
  -- can find any row where they differ with one query.
  applied_adjustment DECIMAL(15,2) NOT NULL DEFAULT 0,

  CONSTRAINT invoice_return_adjustments_qty_positive
    CHECK (quantity > 0),
  CONSTRAINT invoice_return_adjustments_value_nonneg
    CHECK (return_value >= 0),
  CONSTRAINT invoice_return_adjustments_applied_nonneg
    CHECK (applied_adjustment >= 0),
  -- The deduction can never exceed what was credited, and under
  -- record_only it must be exactly zero. This is the database refusing an
  -- unapproved tax treatment, not merely the application refusing it.
  CONSTRAINT invoice_return_adjustments_applied_within_value
    CHECK (applied_adjustment <= return_value),
  CONSTRAINT invoice_return_adjustments_record_only_deducts_nothing
    CHECK (tax_treatment <> 'record_only' OR applied_adjustment = 0),

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Every read is "the returns on this invoice".
CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_invoice
  ON invoice_return_adjustments(invoice_id, invoice_type);

-- Tenant-scoped listing and reporting.
CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_user
  ON invoice_return_adjustments(user_id, created_at DESC);

-- Finding the returns attached to one new-machine line after a re-save.
CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_item
  ON invoice_return_adjustments(invoice_item_id)
  WHERE invoice_item_id IS NOT NULL;

-- ###########################################################################
-- #  END migration_invoice_return_adjustments.sql                           #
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
--  against the file on disk and REFUSES TO RUN ANY MIGRATION AT ALL if they
--  differ ("migration file(s) changed after being applied"). The value below
--  is the sha256 of migration_invoice_return_adjustments.sql as committed in
--  8f9c4a3. If that file is ever edited - even one comment - a later migrate
--  run stops until the recorded value is corrected by hand. Any further
--  change to this table must therefore ship as its OWN migration, never as
--  an edit to this one.
--
--  baselined = FALSE because this migration genuinely ran here. TRUE would
--  mean "recorded without being executed", which is not what happened.
--
--  execution_ms is left NULL: we did not measure it, and inventing a number
--  would be a lie in the audit trail.
-- ---------------------------------------------------------------------------

INSERT INTO schema_migrations (id, filename, checksum, baselined)
VALUES ('migration_invoice_return_adjustments',
        'migration_invoice_return_adjustments.sql',
        'ad1cd92b796186edec76ac7e6888ecc8ffbb3e64d2121f578ef37e42760eef1f',
        FALSE)
ON CONFLICT (id) DO NOTHING;


-- ===========================================================================
--  Nothing above this line has been made permanent yet.
--  COMMIT makes the table, its 3 foreign keys, its 8 CHECK constraints, its
--  4 indexes and the one tracking row permanent together. If anything raised
--  an exception you are already rolled back, and this COMMIT is a no-op on
--  an aborted transaction - read the error.
--
--  AFTER IT COMMITS: run STEP-3-verify-after.sql and send me its output.
--
--  THEN, AND ONLY THEN, the code may be deployed. The deployed save route
--  reads this table on every invoice save. a6edb5f added a to_regclass
--  guard so that its absence degrades to "the feature does nothing" rather
--  than "every invoice save fails", but that guard is a safety net, not a
--  licence to deploy first.
-- ===========================================================================

COMMIT;
