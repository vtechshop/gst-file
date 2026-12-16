-- ===========================================================================
--  STEP 1 - PRE-FLIGHT.  READ ONLY. Run this FIRST and read the verdict.
--  Nothing here writes. Safe on production.
--
--  Gate A, Phase 2 Asset capitalisation.
--  Prepared 2026-12-11 for
--  server/db/migrations/migration_asset_capitalisation.sql
--  (176 lines, 9616 bytes,
--   sha256 00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807)
-- ===========================================================================
--
--  READ THIS FIRST: PHASE 2 IS NOT SHAPED LIKE PHASE 1
--    Phase 1 only CREATEd new tables. It could not touch anything that
--    already existed, and its pack said so. THIS ONE ALTERS TWO EXISTING
--    TABLES, so it deserves to be read more carefully, not less:
--
--      stock_serials   one CHECK constraint is DROPPED and re-created with
--                      one more permitted value ('IN_USE'). Re-adding a
--                      CHECK makes Postgres VALIDATE it against every
--                      existing row, which means a full scan of this table
--                      under an ACCESS EXCLUSIVE lock. PF7 below tells you
--                      how many rows that is.
--      assets          12 new columns, 4 new CHECK constraints, 3 new
--                      indexes.
--
--    It still writes no business data: no INSERT, no UPDATE, no DELETE, no
--    TRUNCATE, no backfill. Every one of the 12 columns arrives NULL on
--    every existing row.
--
--  WHY WIDENING THAT CHECK IS SAFE
--    The new constraint permits the six values the old one permitted, plus
--    'IN_USE'. A row that satisfied the narrower rule satisfies the wider
--    one by definition, so the validation scan cannot fail on existing data.
--    Narrowing it back is NOT safe, which is why the rollback script refuses
--    while any unit is still IN_USE. PF4 proves the constraint you are about
--    to drop is the one this pack expects.
--
--  WHAT IT NEEDS TO ALREADY EXIST
--    Phase 1, applied: the tables assets and asset_categories.
--    Three tables the new columns point foreign keys at: users (for
--    capitalised_by), stock_movements (for stock_movement_id), and
--    stock_serials (whose CHECK is widened).
--    No new function and no new trigger: this migration creates neither.
--
--  THE ONE THING THAT COULD MAKE IT FAIL ON YOUR DATA
--    uq_assets_serial is a UNIQUE index on (user_id, serial_id) over the
--    EXISTING assets table, partial on serial_id IS NOT NULL. Phase 1
--    declared assets.serial_id but nothing ever wrote it, so it should be
--    NULL on every row and the index should be built over nothing. If two
--    rows somehow share a (user_id, serial_id), the CREATE fails and the
--    whole migration rolls back. PF5 checks for exactly that, and is the
--    check Phase 1's pack had no equivalent of.
--
--  WHAT WOULD MAKE IT UNSAFE
--    A constraint or index already existing under one of these names but
--    belonging to something else. Every CREATE INDEX is IF NOT EXISTS and
--    every ADD CONSTRAINT is guarded by its own existence check, so either
--    would silently keep the wrong object instead of failing. PF6 reads 0
--    for that reason.
--
--  THE VERDICT YOU WANT
--    GO         - Phase 1 is applied, none of the 12 columns exists yet, the
--                 old CHECK is the expected one, no name is taken, no
--                 duplicate serial. Run STEP 2.
--    ALREADY    - all 12 columns exist. Already applied. Do not run STEP 2;
--                 send me the PF1 row and run STEP 3.
--    STOP       - anything else. Send me the PF1 row before running
--                 anything at all.
-- ===========================================================================


-- PF1. The state of the database, in one row. Copy this row into the chat.
SELECT
  current_database()                                                       AS database,
  current_schema()                                                         AS schema,
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema=current_schema() AND table_name='assets')           AS assets_table,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='assets')           AS assets_columns_now,
  -- The 12 columns this migration adds. EXPECTED BEFORE STEP 2: 0.
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='assets'
      AND column_name IN ('capitalised_from','capitalised_at','capitalised_by',
                          'purchase_line_key','stock_movement_id',
                          'purchase_taxable_value','purchase_gst_percentage',
                          'purchase_gst_amount','itc_treatment',
                          'itc_claimed_period','intended_use','itc_note'))  AS phase2_columns_present,
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema=current_schema()
      AND table_name IN ('users','stock_movements','stock_serials'))        AS fk_target_tables,
  -- Does the serial CHECK already permit IN_USE? EXPECTED BEFORE STEP 2: 0.
  (SELECT count(*) FROM pg_constraint
    WHERE conname='stock_serials_status_check'
      AND conrelid='public.stock_serials'::regclass
      AND pg_get_constraintdef(oid) LIKE '%IN_USE%')                        AS serial_check_has_in_use,
  (SELECT count(*) FROM pg_constraint
    WHERE conrelid='public.assets'::regclass AND contype='c'
      AND conname IN ('assets_capitalised_from_values','assets_intended_use_values',
                      'assets_itc_period_shape','assets_purchase_tax_nonneg')) AS our_constraint_names_taken,
  (SELECT count(*) FROM pg_class
    WHERE relname IN ('uq_assets_serial','uq_assets_purchase_line',
                      'idx_assets_capitalised'))                            AS our_index_names_taken,
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema=current_schema() AND table_name='schema_migrations')  AS schema_migrations_table,
  -- Phase 1 must be recorded. EXPECTED: 1.
  (SELECT count(*) FROM schema_migrations
    WHERE id='migration_asset_register')                                    AS phase1_recorded,
  -- Single-column foreign keys to users(id) TODAY. Write this number down.
  -- STEP 3 must show exactly this number + 1 SET NULL (capitalised_by) and
  -- the SAME number of RESTRICT and of CASCADE.
  (SELECT count(*) FROM pg_constraint
    WHERE contype='f' AND confrelid='public.users'::regclass
      AND confdeltype='r' AND array_length(conkey,1)=1)                     AS restrict_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype='f' AND confrelid='public.users'::regclass
      AND confdeltype='n' AND array_length(conkey,1)=1)                     AS set_null_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype='f' AND confrelid='public.users'::regclass
      AND confdeltype='c' AND array_length(conkey,1)=1)                     AS cascade_fks_to_users;


-- PF2. The verdict, in words.
WITH state AS (
  SELECT
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema=current_schema() AND table_name='assets')          AS assets_n,
    (SELECT count(*) FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='assets'
        AND column_name IN ('capitalised_from','capitalised_at','capitalised_by',
                            'purchase_line_key','stock_movement_id',
                            'purchase_taxable_value','purchase_gst_percentage',
                            'purchase_gst_amount','itc_treatment',
                            'itc_claimed_period','intended_use','itc_note')) AS cols_n,
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema=current_schema()
        AND table_name IN ('users','stock_movements','stock_serials'))       AS deps_n,
    (SELECT count(*) FROM pg_constraint
      WHERE conname='stock_serials_status_check'
        AND conrelid='public.stock_serials'::regclass)                       AS serial_check_n,
    (SELECT count(*) FROM pg_constraint
      WHERE conrelid='public.assets'::regclass AND contype='c'
        AND conname IN ('assets_capitalised_from_values','assets_intended_use_values',
                        'assets_itc_period_shape','assets_purchase_tax_nonneg')) AS cons_n,
    (SELECT count(*) FROM pg_class
      WHERE relname IN ('uq_assets_serial','uq_assets_purchase_line',
                        'idx_assets_capitalised'))                           AS names_n,
    (SELECT count(*) FROM information_schema.tables
      WHERE table_schema=current_schema() AND table_name='schema_migrations') AS track_n,
    (SELECT count(*) FROM assets a WHERE a.serial_id IS NOT NULL)            AS serial_rows_n
)
SELECT CASE
  WHEN track_n = 0
    THEN 'STOP - this database has no schema_migrations table, so it is probably not the application database (connected to: ' || current_database() || '). Do not run STEP 2.'
  WHEN assets_n = 0
    THEN 'STOP - there is no assets table. Phase 1 (migration_asset_register) has not been applied to this database, and Phase 2 builds on it. Do not run STEP 2. Send me the PF1 row.'
  WHEN deps_n < 3
    THEN 'STOP - only ' || deps_n || ' of the 3 tables this migration depends on (users, stock_movements, stock_serials) are present. Wrong database or wrong schema. Send me the PF1 row.'
  WHEN serial_check_n = 0
    THEN 'STOP - stock_serials has no constraint named stock_serials_status_check. This migration drops that name and re-creates it; if it is absent, something has already changed this table and I need to see it. Send me PF4.'
  WHEN cols_n = 12
    THEN 'ALREADY APPLIED - all 12 Phase 2 columns are present on assets. Do NOT run STEP 2. Run STEP 3 instead and send me its output, plus PF3 below.'
  WHEN cols_n > 0
    THEN 'STOP - ' || cols_n || ' of the 12 Phase 2 columns already exist but not all 12. Half-applied, or a column name collided with something else. Send me the PF1 row and PF6.'
  WHEN cons_n > 0
    THEN 'STOP - ' || cons_n || ' of the 4 CHECK constraint names this migration adds are already taken on assets. Each ADD is guarded by an existence check, so it would silently keep the wrong constraint. Send me PF6.'
  WHEN names_n > 0
    THEN 'STOP - ' || names_n || ' of the 3 index names this migration creates are already taken. Every CREATE is IF NOT EXISTS, so it would keep the wrong object. Send me PF6.'
  WHEN serial_rows_n > 0
    THEN 'CAUTION - ' || serial_rows_n || ' existing asset rows already carry a serial_id. That is unexpected (nothing in Phase 1 writes it) and uq_assets_serial will be built over them. Run PF5 and send me its output BEFORE running STEP 2.'
  ELSE 'GO - Phase 1 is applied, none of the 12 columns exists, the serial CHECK is present and does not yet permit IN_USE, no constraint or index name is taken, and no existing asset carries a serial_id. Run STEP-2-apply-asset-capitalisation.sql.'
END AS verdict
FROM state;


-- PF3. Is the migration already recorded in the migration runner bookkeeping?
--      EXPECTED BEFORE STEP 2: 0 rows.
--      Phase 1's row must be there; this one must not.
SELECT id, filename, left(checksum,12) AS checksum, baselined, applied_at
  FROM schema_migrations
 WHERE id IN ('migration_asset_register','migration_asset_capitalisation')
 ORDER BY id;


-- PF4. THE CONSTRAINT THIS MIGRATION IS ABOUT TO DROP AND RE-CREATE.
--      Read it. EXPECTED: exactly 1 row, listing these six values and no
--      others - AVAILABLE, SOLD, RETURNED, RETURNED_TO_SUPPLIER, DAMAGED,
--      SCRAPPED. If it lists anything else, or already lists IN_USE, STOP
--      and send me this row: dropping a constraint you have not read is how
--      a rule disappears without anyone noticing.
SELECT conname,
       pg_get_constraintdef(oid) AS current_definition,
       CASE WHEN pg_get_constraintdef(oid) LIKE '%IN_USE%'
            THEN 'ALREADY WIDENED - do not run STEP 2, send me this row'
            ELSE 'as expected - the six-value constraint' END AS reading
  FROM pg_constraint
 WHERE conrelid = 'public.stock_serials'::regclass
   AND contype = 'c'
 ORDER BY conname;


-- PF5. THE ONE CHECK THAT COULD FAIL ON YOUR DATA.
--      uq_assets_serial is UNIQUE (user_id, serial_id) WHERE serial_id IS
--      NOT NULL, built over the existing assets table. EXPECTED: 0 rows.
--      Any row here is a duplicate pair that would make the CREATE UNIQUE
--      INDEX fail and roll the whole migration back. Send me any rows.
SELECT user_id, serial_id, count(*) AS duplicate_assets
  FROM assets
 WHERE serial_id IS NOT NULL
 GROUP BY user_id, serial_id
HAVING count(*) > 1
 ORDER BY 3 DESC;

-- PF5b. The same question as one number, plus how many assets carry a
--       serial at all.  EXPECTED: 0 and 0.
SELECT (SELECT count(*) FROM assets WHERE serial_id IS NOT NULL)      AS assets_with_a_serial,
       (SELECT count(*) FROM (SELECT user_id, serial_id FROM assets
                               WHERE serial_id IS NOT NULL
                               GROUP BY user_id, serial_id
                              HAVING count(*) > 1) d)                  AS duplicate_pairs;


-- PF6. Only if PF2 said a name is taken: what is wearing it.
--      EXPECTED: 0 rows from each.
SELECT 'index-or-table' AS kind, c.relname AS object_name,
       COALESCE(t.relname,'-') AS on_table
  FROM pg_class c
  LEFT JOIN pg_index i ON i.indexrelid = c.oid
  LEFT JOIN pg_class t ON t.oid = i.indrelid
 WHERE c.relname IN ('uq_assets_serial','uq_assets_purchase_line','idx_assets_capitalised')
 ORDER BY 2;

SELECT 'constraint' AS kind, conname AS object_name,
       conrelid::regclass::text AS on_table, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE conname IN ('assets_capitalised_from_values','assets_intended_use_values',
                   'assets_itc_period_shape','assets_purchase_tax_nonneg')
 ORDER BY 2;

SELECT 'column' AS kind, column_name AS object_name, data_type
  FROM information_schema.columns
 WHERE table_schema=current_schema() AND table_name='assets'
   AND column_name IN ('capitalised_from','capitalised_at','capitalised_by',
                       'purchase_line_key','stock_movement_id',
                       'purchase_taxable_value','purchase_gst_percentage',
                       'purchase_gst_amount','itc_treatment',
                       'itc_claimed_period','intended_use','itc_note')
 ORDER BY 2;


-- PF7. WHAT THE LOCK WILL COST YOU. Not a gate - a number so you can choose
--      when to run STEP 2 rather than be surprised by it.
--
--      Re-adding the stock_serials CHECK validates it against every row of
--      stock_serials under an ACCESS EXCLUSIVE lock: for the duration,
--      nothing can read or write that table. Adding the four CHECKs on
--      assets and building the three indexes does the same for assets.
--
--      As a rule of thumb a CHECK validation scan runs at well over a
--      million rows a second on Neon, so a stock_serials of a few thousand
--      rows is a few milliseconds and needs no maintenance window. If
--      stock_serials is in the millions, run STEP 2 when the shop is quiet.
SELECT
  (SELECT count(*) FROM stock_serials)   AS stock_serials_rows,
  (SELECT count(*) FROM assets)          AS assets_rows,
  (SELECT count(*) FROM stock_movements) AS stock_movements_rows,
  pg_size_pretty(pg_total_relation_size('public.stock_serials')) AS stock_serials_size,
  pg_size_pretty(pg_total_relation_size('public.assets'))        AS assets_size;


-- PF8. THE BASELINE. Keep this output. STEP 3 runs the identical query and
--      every number must match, digit for digit. This is the proof that a
--      migration which adds columns and widens one rule changed no data.
SELECT
  (SELECT count(*) FROM users)            AS users,
  (SELECT count(*) FROM profiles)          AS profiles,
  (SELECT count(*) FROM b2b_invoices)      AS b2b_invoices,
  (SELECT count(*) FROM b2c_invoices)      AS b2c_invoices,
  (SELECT count(*) FROM purchases)         AS purchases,
  (SELECT count(*) FROM purchase_items)    AS purchase_items,
  (SELECT count(*) FROM purchase_orders)   AS purchase_orders,
  (SELECT count(*) FROM payments)          AS payments,
  (SELECT count(*) FROM products)          AS products,
  (SELECT count(*) FROM stock_locations)   AS stock_locations,
  (SELECT count(*) FROM stock_serials)     AS stock_serials,
  (SELECT count(*) FROM stock_movements)   AS stock_movements,
  (SELECT count(*) FROM vendors)           AS vendors,
  (SELECT count(*) FROM customers)         AS customers,
  (SELECT count(*) FROM expenses)          AS expenses,
  (SELECT count(*) FROM assets)            AS assets,
  (SELECT count(*) FROM asset_categories)  AS asset_categories,
  (SELECT count(*) FROM document_audit_log) AS document_audit_log;

-- PF9. The second half of the baseline: money, and the serial population by
--      status, so "nothing changed" is not only a row count. The status
--      breakdown matters here specifically because this migration touches
--      the constraint that polices that column. EXPECTED in STEP 3: the same
--      counts, and still no IN_USE row - the migration PERMITS the value, it
--      does not write it.
SELECT
  (SELECT COALESCE(sum(amount),0)       FROM payments)  AS total_payments,
  (SELECT COALESCE(sum(total_amount),0) FROM purchases) AS total_purchases,
  (SELECT count(*) FROM schema_migrations)              AS migrations_recorded;

SELECT status, count(*) AS units
  FROM stock_serials
 GROUP BY status
 ORDER BY status;
