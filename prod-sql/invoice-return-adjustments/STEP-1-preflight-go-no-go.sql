-- ===========================================================================
--  STEP 1 - PRE-FLIGHT.  READ ONLY. Run this FIRST and read the verdict.
--  Nothing here writes. Safe on production.
--
--  Gate A, invoice_return_adjustments (defective / old machine taken in
--  part exchange on a sales invoice).
--  Prepared 2026-12-15 for
--  server/db/migrations/migration_invoice_return_adjustments.sql
--  (134 lines, 6810 bytes,
--   sha256 ad1cd92b796186edec76ac7e6888ecc8ffbb3e64d2121f578ef37e42760eef1f)
--  Code committed as 8f9c4a3 and a6edb5f on main; NOT deployed.
-- ===========================================================================
--
--  WHAT THIS MIGRATION IS
--    ONE NEW TABLE. Nothing else. It adds no column to any existing table,
--    drops no constraint, widens no CHECK, touches no existing index and
--    rewrites no row. In shape it is the SAFEST of the three packs prepared
--    so far: Phase 1 created tables, Phase 2 altered two existing ones,
--    this one only creates.
--
--    invoice_return_adjustments    18 columns, 8 CHECKs, 3 foreign keys,
--                                  3 indexes plus the primary key.
--
--    No INSERT, no UPDATE, no DELETE, no backfill, no TRUNCATE. No existing
--    row is read or written. Every existing invoice keeps the taxable
--    value, GST and total it already has, to the paisa.
--
--  WHAT IT MEANS FOR TAX - READ THIS ONCE
--    The table records an old machine a customer handed over in part
--    exchange. It DOES NOT reduce the taxable value of anything. Taking an
--    old machine as part payment means the price is not wholly in money,
--    which values the supply at open market value under Rule 27 of the CGST
--    Rules, so the trade-in is recorded and printed but the invoice still
--    charges GST on the full value of the new machine.
--
--    tax_treatment defaults to 'record_only' and applied_adjustment to 0,
--    and a CHECK constraint refuses any row that claims record_only while
--    also claiming a deduction. Applying this migration does not enable a
--    net-of-exchange deduction and cannot be made to; that needs a code
--    change, two environment variables and a CA's written confirmation.
--
--  WHAT IT NEEDS TO ALREADY EXIST
--    users           - user_id (RESTRICT) and created_by (SET NULL)
--    invoice_items   - invoice_item_id (SET NULL)
--    the uuid_generate_v4() function, for the primary key default. Every
--    other table in this schema already uses it, so its absence would mean
--    this is not the application database. PF5 checks anyway.
--
--  WHAT WOULD MAKE IT UNSAFE
--    A table, index or constraint already wearing one of these names but
--    belonging to something else. CREATE TABLE and CREATE INDEX here are
--    IF NOT EXISTS, so either would SILENTLY KEEP THE WRONG OBJECT rather
--    than fail. PF4 and PF6 read 0 for that reason.
--
--  WHAT CANNOT FAIL ON YOUR DATA
--    Nothing. The table is created empty and no index is built over
--    existing rows, so unlike Phase 2 there is no duplicate-value check
--    that could roll the migration back. The only failure modes are "wrong
--    database" and "name already taken", both read below.
--
--  THE VERDICT YOU WANT
--    GO       - the dependencies exist, no name is taken, not yet applied.
--    ALREADY  - the table exists. Do not run STEP 2; run STEP 3.
--    STOP     - anything else. Send me the PF1 row before running anything.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- PF0. WHICH DATABASE AM I ON?  Read this before anything else.
--
--   I CANNOT TELL YOU WHETHER THIS IS PRODUCTION. A Neon branch is a
--   copy-on-write clone: it reports the same database name, the same owner
--   and the same contents as the parent it was taken from, and its output
--   here would be indistinguishable from production's. The ONLY thing that
--   tells the two apart is the database selector in the Neon UI. Look at
--   it now.
--
--   The fingerprint below is for YOU to sanity-check against what you know
--   about the live shop: if the user count, the newest invoice or the
--   latest invoice number look wrong for production, stop.
-- ---------------------------------------------------------------------------
SELECT
  current_database()                         AS database,
  current_schema()                           AS schema,
  current_user                               AS connected_as,
  version()                                  AS server_version,
  (SELECT count(*) FROM users)               AS users_total,
  (SELECT max(created_at) FROM users)        AS newest_user,
  (SELECT count(*) FROM schema_migrations)   AS migrations_recorded,
  (SELECT max(applied_at) FROM schema_migrations) AS last_migration_at,
  (SELECT max(invoice_date) FROM b2b_invoices)    AS newest_b2b_invoice,
  (SELECT count(*) FROM b2b_invoices)        AS b2b_invoices_total,
  (SELECT count(*) FROM b2c_invoices)        AS b2c_invoices_total;


-- PF1. The state of the database, in one row. Copy this row into the chat.
SELECT
  current_database()                                                        AS database,
  current_schema()                                                          AS schema,
  -- EXPECTED BEFORE STEP 2: 0.
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'invoice_return_adjustments')                        AS target_table_present,
  -- The three tables its foreign keys point at. EXPECTED: 2
  -- (users, invoice_items).
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name IN ('users','invoice_items'))                          AS fk_target_tables,
  -- EXPECTED: 1. The primary key default calls it.
  (SELECT count(*) FROM pg_proc WHERE proname = 'uuid_generate_v4')         AS uuid_fn_present,
  -- Any of our object names already taken? EXPECTED: 0 and 0.
  (SELECT count(*) FROM pg_class
    WHERE relname IN ('invoice_return_adjustments',
                      'idx_invoice_return_adjustments_invoice',
                      'idx_invoice_return_adjustments_user',
                      'idx_invoice_return_adjustments_item'))               AS our_relation_names_taken,
  (SELECT count(*) FROM pg_constraint
    WHERE conname IN ('invoice_return_adjustments_qty_positive',
                      'invoice_return_adjustments_value_nonneg',
                      'invoice_return_adjustments_applied_nonneg',
                      'invoice_return_adjustments_applied_within_value',
                      'invoice_return_adjustments_record_only_deducts_nothing')) AS our_constraint_names_taken,
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'schema_migrations')                                 AS schema_migrations_table,
  -- EXPECTED BEFORE STEP 2: 0.
  (SELECT count(*) FROM schema_migrations
    WHERE id = 'migration_invoice_return_adjustments')                      AS this_migration_recorded,
  -- Single-column foreign keys to users(id) TODAY. WRITE THESE DOWN.
  -- STEP 3 must show RESTRICT + 1 (user_id) and SET NULL + 1 (created_by),
  -- and CASCADE unchanged at whatever it is now - which should be 0.
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'r' AND array_length(conkey,1) = 1)                 AS restrict_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'n' AND array_length(conkey,1) = 1)                 AS set_null_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'c' AND array_length(conkey,1) = 1)                 AS cascade_fks_to_users;


-- PF2. The verdict, in words.
WITH state AS (
  SELECT
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'schema_migrations') AS track_n,
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'invoice_return_adjustments') AS target_n,
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name IN ('users','invoice_items'))                        AS deps_n,
    (SELECT count(*) FROM pg_proc WHERE proname = 'uuid_generate_v4')       AS uuid_n,
    (SELECT count(*) FROM pg_class
      WHERE relname IN ('idx_invoice_return_adjustments_invoice',
                        'idx_invoice_return_adjustments_user',
                        'idx_invoice_return_adjustments_item'))             AS idx_n,
    (SELECT count(*) FROM pg_constraint
      WHERE conname IN ('invoice_return_adjustments_qty_positive',
                        'invoice_return_adjustments_value_nonneg',
                        'invoice_return_adjustments_applied_nonneg',
                        'invoice_return_adjustments_applied_within_value',
                        'invoice_return_adjustments_record_only_deducts_nothing')) AS cons_n,
    (SELECT count(*) FROM schema_migrations
      WHERE id = 'migration_invoice_return_adjustments')                    AS rec_n
)
SELECT CASE
  WHEN track_n = 0
    THEN 'STOP - this database has no schema_migrations table, so it is probably not the application database (connected to: ' || current_database() || '). Do not run STEP 2.'
  WHEN deps_n < 2
    THEN 'STOP - only ' || deps_n || ' of the 2 tables this migration points foreign keys at (users, invoice_items) are present. Wrong database or wrong schema. Send me the PF1 row.'
  WHEN uuid_n = 0
    THEN 'STOP - uuid_generate_v4() does not exist here, so the primary key default cannot be created. Every other table in this schema uses it, so this is almost certainly the wrong database. Send me the PF1 row.'
  WHEN target_n = 1 AND rec_n = 1
    THEN 'ALREADY APPLIED - invoice_return_adjustments exists and the migration is recorded. Do NOT run STEP 2. Run STEP 3 and send me its output.'
  WHEN target_n = 1 AND rec_n = 0
    THEN 'STOP - the table exists but the migration is NOT recorded in schema_migrations. Either it was created by hand, or STEP 2 half-ran. Send me PF1, PF3 and PF4 before doing anything.'
  WHEN target_n = 0 AND rec_n = 1
    THEN 'STOP - the migration is recorded but the table does not exist. The bookkeeping disagrees with the schema. Send me PF3.'
  WHEN idx_n > 0
    THEN 'STOP - ' || idx_n || ' of the 3 index names this migration creates are already taken by something else. Every CREATE INDEX is IF NOT EXISTS, so it would keep the wrong object. Send me PF6.'
  WHEN cons_n > 0
    THEN 'STOP - ' || cons_n || ' of the 5 named CHECK constraints are already taken. Send me PF6.'
  ELSE 'GO - users and invoice_items exist, uuid_generate_v4() exists, no name is taken, the table is not present and the migration is not recorded. Run STEP-2-apply-invoice-return-adjustments.sql.'
END AS verdict
FROM state;


-- PF3. The migration runner bookkeeping. EXPECTED BEFORE STEP 2: 0 rows.
SELECT id, filename, left(checksum,12) AS checksum, baselined, applied_at
  FROM schema_migrations
 WHERE id = 'migration_invoice_return_adjustments';

-- PF3b. The last five migrations this database has recorded, for context -
--       so you can see where this one will sit, and confirm the database
--       has the history you expect.
SELECT id, baselined, applied_at
  FROM schema_migrations
 ORDER BY applied_at DESC NULLS LAST, id DESC
 LIMIT 5;


-- PF4. ANY OBJECT ALREADY WEARING OUR NAMES. EXPECTED: 0 rows from each.
--      This is the check that matters most here. CREATE TABLE and CREATE
--      INDEX are IF NOT EXISTS, so a name already in use is kept silently
--      rather than reported - the migration would "succeed" and the
--      application would then read a table that is not the one it expects.
SELECT 'relation' AS kind, c.relname AS object_name, c.relkind,
       COALESCE(n.nspname,'-') AS in_schema
  FROM pg_class c LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relname IN ('invoice_return_adjustments',
                     'idx_invoice_return_adjustments_invoice',
                     'idx_invoice_return_adjustments_user',
                     'idx_invoice_return_adjustments_item')
 ORDER BY 2;

SELECT 'constraint' AS kind, conname AS object_name,
       conrelid::regclass::text AS on_table, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE conname LIKE 'invoice_return_adjustments%'
 ORDER BY 2;


-- PF5. THE DEPENDENCIES, SPELLED OUT. EXPECTED: users and invoice_items
--      both present, and uuid_generate_v4 present.
SELECT 'table' AS kind, table_name AS name, 'present' AS state
  FROM information_schema.tables
 WHERE table_schema = current_schema() AND table_name IN ('users','invoice_items')
UNION ALL
SELECT 'function', proname, 'present' FROM pg_proc WHERE proname = 'uuid_generate_v4'
 ORDER BY 1, 2;

-- PF5b. invoice_items.id must be a UUID primary key, because
--       invoice_item_id references it. EXPECTED: one row, uuid.
SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type,
       EXISTS (SELECT 1 FROM pg_constraint
                WHERE conrelid = 'public.invoice_items'::regclass
                  AND contype = 'p' AND conkey = ARRAY[a.attnum]) AS is_primary_key
  FROM pg_attribute a
 WHERE a.attrelid = 'public.invoice_items'::regclass
   AND a.attname = 'id' AND a.attnum > 0;


-- PF6. WHAT THE LOCK WILL COST YOU. Not a gate - a number so you can choose
--      when to run STEP 2.
--
--      CREATE TABLE takes no lock on anything that already exists. The only
--      locks this migration takes on existing objects are the SHARE ROW
--      EXCLUSIVE locks the three foreign keys need on users and
--      invoice_items while they are declared - brief, and they block
--      writes to those tables only for that moment, not reads.
--
--      There is no table scan and no index build over existing data,
--      because the new table starts empty. This should complete in
--      milliseconds whatever the size of the database.
SELECT
  (SELECT count(*) FROM users)                                  AS users_rows,
  (SELECT count(*) FROM invoice_items)                          AS invoice_items_rows,
  pg_size_pretty(pg_total_relation_size('public.invoice_items')) AS invoice_items_size;


-- PF7. THE BASELINE. Keep this output. STEP 3 runs the identical query and
--      every number must match, digit for digit. This is the proof that a
--      migration which only creates a table changed no data.
SELECT
  (SELECT count(*) FROM users)             AS users,
  (SELECT count(*) FROM profiles)          AS profiles,
  (SELECT count(*) FROM b2b_invoices)      AS b2b_invoices,
  (SELECT count(*) FROM b2c_invoices)      AS b2c_invoices,
  (SELECT count(*) FROM invoice_items)     AS invoice_items,
  (SELECT count(*) FROM purchases)         AS purchases,
  (SELECT count(*) FROM purchase_items)    AS purchase_items,
  (SELECT count(*) FROM payments)          AS payments,
  (SELECT count(*) FROM products)          AS products,
  (SELECT count(*) FROM stock_serials)     AS stock_serials,
  (SELECT count(*) FROM stock_movements)   AS stock_movements,
  (SELECT count(*) FROM customers)         AS customers,
  (SELECT count(*) FROM vendors)           AS vendors,
  (SELECT count(*) FROM sales_returns)     AS sales_returns,
  (SELECT count(*) FROM eway_bills)        AS eway_bills;

-- PF8. The money half of the baseline. A migration that creates one empty
--      table must not move a single rupee, and these are the figures the
--      GST returns are built from.
SELECT
  (SELECT COALESCE(sum(taxable_amount),0) FROM b2b_invoices) AS b2b_taxable,
  (SELECT COALESCE(sum(gst_amount),0)     FROM b2b_invoices) AS b2b_gst,
  (SELECT COALESCE(sum(total_amount),0)   FROM b2b_invoices) AS b2b_total,
  (SELECT COALESCE(sum(taxable_amount),0) FROM b2c_invoices) AS b2c_taxable,
  (SELECT COALESCE(sum(gst_amount),0)     FROM b2c_invoices) AS b2c_gst,
  (SELECT COALESCE(sum(total_amount),0)   FROM b2c_invoices) AS b2c_total,
  (SELECT COALESCE(sum(amount),0)         FROM payments)     AS total_payments,
  (SELECT count(*) FROM schema_migrations)                   AS migrations_recorded;
