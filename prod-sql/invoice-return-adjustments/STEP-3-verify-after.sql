-- ===========================================================================
--  STEP 3 - VERIFY.  READ ONLY. Run immediately after STEP 2 commits.
--  Nothing here writes. Safe to re-run at any time.
--
--  Gate A, invoice_return_adjustments.
--  Prepared 2026-12-15. Send me the whole output.
-- ===========================================================================
--
--  WHAT THIS PROVES
--    1. The table exists with exactly the 18 columns expected, and with the
--       right types, nullability and defaults.
--    2. All 8 CHECK constraints exist, with the definitions intended - and
--       in particular that the one barring an unapproved deduction is real.
--    3. All 3 foreign keys exist with the right ON DELETE behaviour, and
--       the database-wide CASCADE-to-users count has NOT moved.
--    4. All 4 indexes exist.
--    5. The table is EMPTY, and no business figure moved.
--    6. The bookkeeping row is recorded, not baselined, with the exact
--       checksum the runner will later compare against.
--
--  V5 AND V6 ARE THE ONES THAT MATTER. Every count and every rupee in V8
--  and V9 must match the STEP 1 PF7 and PF8 output DIGIT FOR DIGIT, with
--  the single exception of migrations_recorded, which must be exactly one
--  higher. A migration that only creates an empty table has no business
--  changing anything else, and this is how that is proved rather than
--  assumed.
-- ===========================================================================


-- V0. Which database. Compare against the STEP 1 PF0 row: it must be the
--     same database, and the fingerprint must still look like production.
SELECT
  current_database()                              AS database,
  current_schema()                                AS schema,
  current_user                                    AS connected_as,
  (SELECT count(*) FROM users)                    AS users_total,
  (SELECT count(*) FROM schema_migrations)        AS migrations_recorded,
  (SELECT max(applied_at) FROM schema_migrations) AS last_migration_at;


-- V1. The table exists, and is EMPTY. EXPECTED: 1 and 0.
SELECT
  (SELECT count(*) FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'invoice_return_adjustments')  AS table_present,
  (SELECT count(*) FROM invoice_return_adjustments)   AS rows_in_it;


-- V2. THE 18 COLUMNS. Read the list. EXPECTED: exactly these, in this
--     order, with these types, nullability and defaults.
--
--       id                  uuid      NO   uuid_generate_v4()
--       user_id             uuid      NO   -
--       created_by          uuid      YES  -
--       invoice_id          uuid      NO   -
--       invoice_type        text      NO   -
--       invoice_item_id     uuid      YES  -
--       machine_name        text      NO   -
--       brand_model         text      YES  -
--       size_specification  text      YES  -
--       quantity            numeric   NO   1
--       condition           text      NO   -
--       return_value        numeric   NO   0
--       reason              text      YES  -
--       remarks             text      YES  -
--       tax_treatment       text      NO   'record_only'::text
--       applied_adjustment  numeric   NO   0
--       created_at          timestamptz YES now()
--       updated_at          timestamptz YES now()
SELECT ordinal_position AS pos, column_name, data_type,
       numeric_precision, numeric_scale, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name = 'invoice_return_adjustments'
 ORDER BY ordinal_position;

-- V2b. The same as one number. EXPECTED: 18.
SELECT count(*) AS column_count
  FROM information_schema.columns
 WHERE table_schema = current_schema()
   AND table_name = 'invoice_return_adjustments';


-- V3. THE 8 CHECK CONSTRAINTS. EXPECTED: 8 rows.
SELECT conname, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
 WHERE conrelid = 'public.invoice_return_adjustments'::regclass
   AND contype = 'c'
 ORDER BY conname;

-- V3b. THE TAX GUARD, SPECIFICALLY.
--
--      This is the constraint that makes an unapproved deduction
--      impossible at the database level rather than merely discouraged in
--      the application. EXPECTED: present = true, and the definition says
--      tax_treatment <> 'record_only' OR applied_adjustment = 0.
SELECT
  EXISTS (SELECT 1 FROM pg_constraint
           WHERE conrelid = 'public.invoice_return_adjustments'::regclass
             AND conname = 'invoice_return_adjustments_record_only_deducts_nothing') AS tax_guard_present,
  EXISTS (SELECT 1 FROM pg_constraint
           WHERE conrelid = 'public.invoice_return_adjustments'::regclass
             AND conname = 'invoice_return_adjustments_applied_within_value')        AS ceiling_guard_present,
  (SELECT pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'public.invoice_return_adjustments'::regclass
      AND conname = 'invoice_return_adjustments_record_only_deducts_nothing')        AS tax_guard_definition,
  (SELECT column_default FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'invoice_return_adjustments'
      AND column_name = 'tax_treatment')                                             AS treatment_default;


-- V4. THE 3 FOREIGN KEYS AND THEIR ON DELETE BEHAVIOUR. EXPECTED: 3 rows.
--
--       user_id          -> users(id)          RESTRICT  (confdeltype r)
--       created_by       -> users(id)          SET NULL  (confdeltype n)
--       invoice_item_id  -> invoice_items(id)  SET NULL  (confdeltype n)
--
--     NONE may be 'c' (CASCADE). A CASCADE on user_id would mean deleting
--     one user takes a filed invoice's trade-in with it.
SELECT conname,
       pg_get_constraintdef(oid) AS definition,
       confdeltype,
       CASE confdeltype WHEN 'r' THEN 'RESTRICT' WHEN 'n' THEN 'SET NULL'
                        WHEN 'c' THEN 'CASCADE - WRONG, SEND ME THIS ROW'
                        WHEN 'a' THEN 'NO ACTION' ELSE confdeltype::text END AS reading
  FROM pg_constraint
 WHERE conrelid = 'public.invoice_return_adjustments'::regclass
   AND contype = 'f'
 ORDER BY conname;


-- V5. THE WHOLE-DATABASE CASCADE COUNT. THIS IS A GATE.
--
--     Compare against STEP 1 PF1:
--       restrict_fks_to_users   must be PF1 + 1   (user_id)
--       set_null_fks_to_users   must be PF1 + 1   (created_by)
--       cascade_fks_to_users    must be UNCHANGED, and should be 0
--
--     If cascade_fks_to_users is anything but 0, stop and send me this row:
--     it would mean deleting a user can wipe a company's GST history.
SELECT
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'r' AND array_length(conkey,1) = 1) AS restrict_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'n' AND array_length(conkey,1) = 1) AS set_null_fks_to_users,
  (SELECT count(*) FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.users'::regclass
      AND confdeltype = 'c' AND array_length(conkey,1) = 1) AS cascade_fks_to_users;


-- V6. THE 4 INDEXES. EXPECTED: 4 rows - the primary key and three others,
--     one of which is partial.
SELECT indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = current_schema()
   AND tablename = 'invoice_return_adjustments'
 ORDER BY indexname;


-- V7. THE BOOKKEEPING ROW. EXPECTED: exactly 1 row,
--     baselined = false, and the checksum beginning ad1cd92b7961.
--
--     baselined = false matters: true would mean "recorded without being
--     executed", which is not what happened here. The checksum matters
--     because migrator.js compares it against the file on disk on every
--     later run and refuses to run anything at all if they differ.
SELECT id, filename, checksum, baselined, applied_at, execution_ms,
       CASE WHEN checksum = 'ad1cd92b796186edec76ac7e6888ecc8ffbb3e64d2121f578ef37e42760eef1f'
            THEN 'matches the file as committed in 8f9c4a3'
            ELSE 'DOES NOT MATCH - send me this row' END AS checksum_reading
  FROM schema_migrations
 WHERE id = 'migration_invoice_return_adjustments';


-- V8. THE BASELINE, RE-RUN. Identical to STEP 1 PF7. Every number must
--     match digit for digit.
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

-- V9. The money, re-run. Identical to STEP 1 PF8 except
--     migrations_recorded, which must be EXACTLY ONE HIGHER.
SELECT
  (SELECT COALESCE(sum(taxable_amount),0) FROM b2b_invoices) AS b2b_taxable,
  (SELECT COALESCE(sum(gst_amount),0)     FROM b2b_invoices) AS b2b_gst,
  (SELECT COALESCE(sum(total_amount),0)   FROM b2b_invoices) AS b2b_total,
  (SELECT COALESCE(sum(taxable_amount),0) FROM b2c_invoices) AS b2c_taxable,
  (SELECT COALESCE(sum(gst_amount),0)     FROM b2c_invoices) AS b2c_gst,
  (SELECT COALESCE(sum(total_amount),0)   FROM b2c_invoices) AS b2c_total,
  (SELECT COALESCE(sum(amount),0)         FROM payments)     AS total_payments,
  (SELECT count(*) FROM schema_migrations)                   AS migrations_recorded;


-- V10. THE ONE-LINE VERDICT.
WITH v AS (
  SELECT
    (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'invoice_return_adjustments')                       AS cols,
    (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.invoice_return_adjustments'::regclass
        AND contype = 'c')                                                   AS checks,
    (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.invoice_return_adjustments'::regclass
        AND contype = 'f')                                                   AS fks,
    (SELECT count(*) FROM pg_indexes
      WHERE schemaname = current_schema()
        AND tablename = 'invoice_return_adjustments')                        AS idx,
    (SELECT count(*) FROM invoice_return_adjustments)                        AS rows_n,
    (SELECT count(*) FROM schema_migrations
      WHERE id = 'migration_invoice_return_adjustments' AND baselined = false) AS rec,
    (SELECT count(*) FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'public.users'::regclass
        AND confdeltype = 'c' AND array_length(conkey,1) = 1)                AS casc,
    (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.invoice_return_adjustments'::regclass
        AND conname = 'invoice_return_adjustments_record_only_deducts_nothing') AS guard
)
SELECT CASE
  WHEN cols <> 18 THEN 'STOP - ' || cols || ' columns, expected 18. Send me V2.'
  WHEN checks <> 8 THEN 'STOP - ' || checks || ' CHECK constraints, expected 8. Send me V3.'
  WHEN fks <> 3 THEN 'STOP - ' || fks || ' foreign keys, expected 3. Send me V4.'
  WHEN idx <> 4 THEN 'STOP - ' || idx || ' indexes, expected 4. Send me V6.'
  WHEN guard <> 1 THEN 'STOP - the constraint that bars an unapproved GST deduction is MISSING. Send me V3.'
  WHEN rows_n <> 0 THEN 'STOP - the table is not empty (' || rows_n || ' rows). It was created empty and nothing has been deployed. Send me this row.'
  WHEN rec <> 1 THEN 'STOP - the bookkeeping row is missing or marked baselined. Send me V7.'
  WHEN casc <> 0 THEN 'STOP - there are ' || casc || ' CASCADE foreign keys to users(id). Send me V5.'
  ELSE 'OK - table created with 18 columns, 8 CHECKs, 3 FKs, 4 indexes, empty, recorded and not baselined, no CASCADE to users. Now compare V8 and V9 against STEP 1 PF7 and PF8 digit for digit; migrations_recorded must be exactly one higher. If they match, Gate A is complete and the code may be deployed.'
END AS verdict
FROM v;
