-- ===========================================================================
--  STEP 3 - VERIFY.  READ ONLY. Run after STEP 2 commits.
--  Nothing here writes. Safe to run as often as you like.
--
--  Gate A, Phase 2 Asset capitalisation.
-- ===========================================================================
--
--  Every check below prints its own EXPECTED value. Work down the list. The
--  last three (V11, V12, V13) are the ones that matter most: V11 and V12 are
--  the identical queries STEP 1 ran as PF8 and PF9, and they must come back
--  digit for digit the same. V13 proves the migration PERMITTED a new serial
--  status without WRITING one anywhere.
--
--  If any check disagrees with its EXPECTED value, stop and send me the
--  output of that check. Do not deploy the application code (Gate D) until
--  V1-V13 are all as expected - the code reads these twelve columns and
--  writes the IN_USE status, so a half-applied schema takes the live Asset
--  Register down rather than merely hiding a feature.
-- ===========================================================================


-- V1. The tracking row.  EXPECTED: 2 rows - Phase 1 and Phase 2.
--     Phase 2: baselined = f, checksum starts 00f9a821c429.
SELECT id, filename, left(checksum,12) AS checksum, baselined, applied_at,
       CASE WHEN id <> 'migration_asset_capitalisation' THEN '(Phase 1, for context)'
            WHEN checksum = '00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807'
            THEN 'checksum OK' ELSE 'CHECKSUM WRONG - tell me' END AS checksum_check
  FROM schema_migrations
 WHERE id IN ('migration_asset_register','migration_asset_capitalisation')
 ORDER BY id;

-- V2. No migration recorded twice, anywhere in the table.  EXPECTED: 0 rows.
SELECT id, count(*) FROM schema_migrations GROUP BY id HAVING count(*) > 1;


-- V3. assets has grown by exactly 12 columns.
--     EXPECTED: assets_columns = 38, phase2_columns = 12.
--     (Phase 1 left it at 26. STEP 1's PF1 recorded that number for you.)
SELECT
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='assets')  AS assets_columns,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='assets'
      AND column_name IN ('capitalised_from','capitalised_at','capitalised_by',
                          'purchase_line_key','stock_movement_id',
                          'purchase_taxable_value','purchase_gst_percentage',
                          'purchase_gst_amount','itc_treatment',
                          'itc_claimed_period','intended_use','itc_note')) AS phase2_columns;

-- V3b. The 12 new columns, with their types.  EXPECTED: 12 rows, every one
--      nullable = YES and column_default = NULL. That is what makes this a
--      catalogue change rather than a table rewrite, and it is why no
--      existing row was touched.
--        capitalised_from         text
--        capitalised_at           timestamp with time zone
--        capitalised_by           uuid
--        purchase_line_key        text
--        stock_movement_id        uuid
--        purchase_taxable_value   numeric(15,2)
--        purchase_gst_percentage  numeric(5,2)
--        purchase_gst_amount      numeric(15,2)
--        itc_treatment            text
--        itc_claimed_period       text
--        intended_use             text
--        itc_note                 text
SELECT column_name, data_type, numeric_precision, numeric_scale,
       is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema=current_schema() AND table_name='assets'
   AND column_name IN ('capitalised_from','capitalised_at','capitalised_by',
                       'purchase_line_key','stock_movement_id',
                       'purchase_taxable_value','purchase_gst_percentage',
                       'purchase_gst_amount','itc_treatment',
                       'itc_claimed_period','intended_use','itc_note')
 ORDER BY column_name;


-- V4. THE WIDENED SERIAL CONSTRAINT. The whole point of the stock_serials
--     half of this migration.  EXPECTED: 1 row, listing seven values -
--     AVAILABLE, SOLD, RETURNED, RETURNED_TO_SUPPLIER, DAMAGED, SCRAPPED,
--     IN_USE - and the reading 'widened as expected'.
SELECT conname,
       pg_get_constraintdef(oid) AS definition,
       CASE WHEN pg_get_constraintdef(oid) LIKE '%IN_USE%'
             AND pg_get_constraintdef(oid) LIKE '%AVAILABLE%'
             AND pg_get_constraintdef(oid) LIKE '%SCRAPPED%'
            THEN 'widened as expected'
            ELSE 'NOT WIDENED - tell me' END AS reading
  FROM pg_constraint
 WHERE conrelid = 'public.stock_serials'::regclass
   AND contype = 'c'
 ORDER BY conname;


-- V5. The four new CHECK constraints on assets.  EXPECTED: 4 rows -
--     assets_capitalised_from_values  (purchase, stock, or NULL)
--     assets_intended_use_values      (wholly_taxable, mixed, exempt,
--                                      non_business, or NULL)
--     assets_itc_period_shape         (NULL or ^[0-9]{4}-[0-9]{2}$)
--     assets_purchase_tax_nonneg      (the three money columns >= 0 or NULL)
SELECT conname, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE contype = 'c'
   AND conrelid = 'public.assets'::regclass
   AND conname IN ('assets_capitalised_from_values','assets_intended_use_values',
                   'assets_itc_period_shape','assets_purchase_tax_nonneg')
 ORDER BY conname;

-- V5b. Phase 1's four CHECKs are still there, untouched.  EXPECTED: 4 rows -
--      asset_categories_rate_range, assets_in_service_after_purchase,
--      assets_purchase_cost_nonneg, assets_status_values. A migration that
--      adds constraints must not have disturbed the ones already present.
SELECT conrelid::regclass AS on_table, conname, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE contype = 'c'
   AND conname IN ('asset_categories_rate_range','assets_status_values',
                   'assets_purchase_cost_nonneg','assets_in_service_after_purchase')
 ORDER BY 1, 2;


-- V6. THE itc_treatment CHECK IS DELIBERATELY ABSENT.  EXPECTED: 0 rows.
--     The permitted vocabulary is a tax question your CA has not answered,
--     so the application validates the list and the database does not. When
--     the answer arrives it ships as its OWN migration - never as an edit to
--     migration_asset_capitalisation.sql, because migrator.js compares that
--     file's checksum against the row V1 just printed and refuses to run at
--     all if they differ.
--     A row here means somebody added it early. Tell me.
SELECT conname, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE conrelid = 'public.assets'::regclass
   AND conname = 'assets_itc_treatment_values';


-- V7. The three new indexes.  EXPECTED: 3 rows.
--       uq_assets_serial         UNIQUE, WHERE serial_id IS NOT NULL
--       uq_assets_purchase_line  UNIQUE, WHERE purchase_line_key IS NOT NULL
--       idx_assets_capitalised   not unique, WHERE capitalised_from IS NOT NULL
--     ALL THREE MUST CARRY A WHERE CLAUSE. A non-partial uq_assets_serial
--     would let only one asset in the whole register have a NULL serial,
--     which would break every hand-typed asset after the first.
SELECT indexname, indexdef,
       CASE WHEN indexdef LIKE '%WHERE%' THEN 'partial - correct'
            ELSE 'NOT PARTIAL - STOP, tell me' END AS reading
  FROM pg_indexes
 WHERE schemaname = current_schema() AND tablename = 'assets'
   AND indexname IN ('uq_assets_serial','uq_assets_purchase_line',
                     'idx_assets_capitalised')
 ORDER BY indexname;

-- V7b. Every index on assets, so Phase 1's seven are visibly still there.
--      EXPECTED: 11 rows - Phase 1's 7 plus assets_pkey plus these 3.
SELECT indexname FROM pg_indexes
 WHERE schemaname = current_schema() AND tablename = 'assets'
 ORDER BY indexname;


-- V8. The two new foreign keys, and what each does on delete.
--     EXPECTED: 13 rows in total on assets + asset_categories (Phase 1's 11
--     plus these 2):
--       assets.capitalised_by    -> users            SET NULL
--       assets.stock_movement_id -> stock_movements  SET NULL
--     SET NULL on both for the same reason: an employee leaving, or a
--     movement being removed, must not take an asset's history with it.
SELECT conrelid::regclass AS on_table,
       conname,
       confrelid::regclass AS references_table,
       CASE confdeltype WHEN 'r' THEN 'RESTRICT' WHEN 'n' THEN 'SET NULL'
                        WHEN 'c' THEN 'CASCADE'  WHEN 'a' THEN 'NO ACTION'
                        WHEN 'd' THEN 'SET DEFAULT' END AS on_delete,
       pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE contype = 'f'
   AND conrelid IN ('public.assets'::regclass, 'public.asset_categories'::regclass)
 ORDER BY 1, 2;

-- V8b. The same as four numbers.  EXPECTED: total 13, restrict 3,
--      set_null 10, cascade 0.  CASCADE MUST BE ZERO - an asset register is
--      business history, and migration_cascade_protection.sql exists to make
--      deleting a users row impossible while it owns business records.
SELECT count(*)                               AS total_fks,
       count(*) FILTER (WHERE confdeltype='r') AS restrict_fks,
       count(*) FILTER (WHERE confdeltype='n') AS set_null_fks,
       count(*) FILTER (WHERE confdeltype='c') AS cascade_fks
  FROM pg_constraint
 WHERE contype='f'
   AND conrelid IN ('public.assets'::regclass, 'public.asset_categories'::regclass);

-- V9. The whole-database foreign key picture to users(id).
--     EXPECTED: restrict_fks_to_users = the STEP 1 number, UNCHANGED
--               set_null_fks_to_users = the STEP 1 number + 1 (capitalised_by)
--               cascade_fks_to_users  = 0, same as STEP 1
--     Compare against the PF1 row you kept from STEP 1.
SELECT count(*) FILTER (WHERE confdeltype='r') AS restrict_fks_to_users,
       count(*) FILTER (WHERE confdeltype='n') AS set_null_fks_to_users,
       count(*) FILTER (WHERE confdeltype='c') AS cascade_fks_to_users
  FROM pg_constraint
 WHERE contype='f' AND confrelid='public.users'::regclass
   AND array_length(conkey,1)=1;


-- V10. NOTHING WAS BACKFILLED. Every one of the 12 columns is NULL on every
--      existing asset row. The migration adds the ability to record a
--      capitalisation; it does not invent one.
--      EXPECTED: every count 0.
SELECT
  count(*) FILTER (WHERE capitalised_from        IS NOT NULL) AS capitalised_from_set,
  count(*) FILTER (WHERE capitalised_at          IS NOT NULL) AS capitalised_at_set,
  count(*) FILTER (WHERE capitalised_by          IS NOT NULL) AS capitalised_by_set,
  count(*) FILTER (WHERE purchase_line_key       IS NOT NULL) AS purchase_line_key_set,
  count(*) FILTER (WHERE stock_movement_id       IS NOT NULL) AS stock_movement_id_set,
  count(*) FILTER (WHERE purchase_taxable_value  IS NOT NULL) AS taxable_value_set,
  count(*) FILTER (WHERE purchase_gst_percentage IS NOT NULL) AS gst_percentage_set,
  count(*) FILTER (WHERE purchase_gst_amount     IS NOT NULL) AS gst_amount_set,
  count(*) FILTER (WHERE itc_treatment           IS NOT NULL) AS itc_treatment_set,
  count(*) FILTER (WHERE itc_claimed_period      IS NOT NULL) AS itc_period_set,
  count(*) FILTER (WHERE intended_use            IS NOT NULL) AS intended_use_set,
  count(*) FILTER (WHERE itc_note                IS NOT NULL) AS itc_note_set
  FROM assets;


-- ===========================================================================
--  V11, V12 and V13 - NOTHING CHANGED. V11 and V12 are the identical queries
--  STEP 1 ran as PF8 and PF9. Every number must match the output you kept,
--  digit for digit, except migrations_recorded which must be exactly one
--  higher. If one does not, stop and send me both rows.
-- ===========================================================================

-- V11. Row counts across the existing application.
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

-- V12. The money, and the migration count.
--      migrations_recorded must be the STEP 1 number + 1 (this migration).
--      total_payments and total_purchases must be UNCHANGED.
SELECT
  (SELECT COALESCE(sum(amount),0)       FROM payments)  AS total_payments,
  (SELECT COALESCE(sum(total_amount),0) FROM purchases) AS total_purchases,
  (SELECT count(*) FROM schema_migrations)              AS migrations_recorded;

-- V13. THE SERIAL POPULATION, UNCHANGED, AND STILL NO IN_USE ROW.
--      This is the check that distinguishes "the constraint now PERMITS
--      IN_USE" from "something SET a unit to IN_USE". The migration does the
--      first and must never do the second: the first IN_USE unit should
--      appear only when somebody capitalises one in the application, after
--      Gate D.
--      EXPECTED: the same status rows and the same counts as STEP 1's PF9,
--      and in_use_units = 0.
SELECT status, count(*) AS units
  FROM stock_serials
 GROUP BY status
 ORDER BY status;

SELECT count(*) FILTER (WHERE status = 'IN_USE') AS in_use_units,
       count(*)                                  AS total_units
  FROM stock_serials;
