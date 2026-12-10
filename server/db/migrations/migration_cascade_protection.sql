-- =====================================================================
-- Account-root cascade protection
-- =====================================================================
-- Changes the 49 foreign keys that point at users(id) from ON DELETE
-- CASCADE to ON DELETE RESTRICT.
--
-- WHY
-- ---
-- Today `DELETE FROM users WHERE id = ...` destroys that account's entire
-- business history: customers, products, invoices, proforma invoices,
-- receipt vouchers, payments, purchases, stock, and the audit log that
-- would have recorded it going. 48 of those cascades hang off a tenant
-- table's user_id; the 49th is profiles.id, which is both the primary key
-- and a cascade path.
--
-- Nothing in the application deletes a user, so this has never fired.
-- That is not protection, it is luck: one stray query, or one future
-- "remove my account" feature, and a company's statutory records are gone
-- with no recovery short of a point-in-time restore. The database should
-- refuse rather than oblige. Removing an account is deactivation, which
-- leaves every row in place.
--
-- WHAT THIS DELIBERATELY DOES NOT TOUCH
-- -------------------------------------
-- Three groups are left alone, each needing its own design and approval:
--
--   * The 7 document-to-line-item cascades (proforma_invoice_items,
--     bill_of_supply_items, delivery_challan_items, revised_invoice_items,
--     purchase_order_items, cdn_note_items, purchase_note_items). An item
--     has no meaning without its header, and the application relies on
--     these: deleting a proforma removes its items through the cascade,
--     because no route deletes them explicitly.
--
--   * stock_movements_product_id_fkey and stock_balances_product_id_fkey.
--     Deleting a product currently erases its stock ledger, which is a
--     real problem - a ledger that vanishes with its subject is not a
--     ledger - but it is a different argument from account protection.
--
--   * advance_adjustments_receipt_voucher_id_fkey (GSTR-1 Table 11B rows).
--
-- The single-column filter below is what keeps the two composite tenant
-- keys out of reach: cdn_note_items_note_fk and purchase_note_items_note_fk
-- are both two-column keys on (note_id, user_id), so they are never
-- selected and their cascade behaviour is untouched.
--
-- NO DATA IS READ OR WRITTEN
-- --------------------------
-- No INSERT, UPDATE, DELETE, TRUNCATE or DROP TABLE appears in this file.
-- It alters constraint definitions only. Every existing row, primary key,
-- ownership value, index and NOT NULL property is left exactly as it is.
-- A foreign key owns no index, so all 53 user_id indexes and all 22
-- unique indexes survive without being mentioned here at all.
--
-- TRANSACTION
-- -----------
-- Deliberately no BEGIN. src/db/migrator.js wraps each migration in its
-- own BEGIN/COMMIT and records it applied inside that same transaction;
-- its header notes that a migration opening its own transaction loses
-- that atomicity. So if any ALTER below fails, or any assertion does, the
-- entire file rolls back and nothing is recorded as applied. There is no
-- partially-converted state to recover from.
--
-- RE-RUNNABLE
-- -----------
-- Step 3 selects only constraints still set to CASCADE, so a second run
-- finds nothing and does nothing. Step 4 asserts the END STATE rather
-- than the delta, so it passes on a re-run, and also on a database built
-- fresh from schema.sql where these are already RESTRICT.
--
-- ORDER-INDEPENDENT
-- -----------------
-- This file and migration_bank_accounts.sql can be applied in either
-- order. Step 1 explains why: the required list holds only keys that exist
-- independently of that migration, and the table it creates is covered by
-- step 4's zero-CASCADE assertion instead of by name.
-- =====================================================================


-- ── 1. The keys this migration is responsible for ────────────────────
--
-- 49 (table, column) pairs: 48 tenant tables' user_id, plus profiles.id,
-- which is both the primary key and a cascade path.
--
-- Listed explicitly - and the apparent contradiction with "names are
-- discovered rather than assumed" in step 3 is the point of the
-- distinction. A CONSTRAINT NAME is an implementation detail PostgreSQL
-- picked, which a table rebuilt by hand can change without changing
-- anything that matters; holding 49 constraint names would make this file
-- fail on a cosmetic difference. A (TABLE, COLUMN) pair is not an
-- implementation detail. It IS the thing being protected, and it cannot
-- differ without the schema itself differing.
--
-- WHY COUNTING WAS NOT ENOUGH
-- ---------------------------
-- "At least 49 RESTRICT and zero CASCADE" is also true of a database where
-- payments_user_id_fkey has been DROPPED outright and two tenant tables
-- added since have taken its place in the total: 50 RESTRICT, 0 CASCADE,
-- assertions satisfied, and the payments ledger with no protection at all.
-- A count cannot see WHICH tables are covered. This list can, and it names
-- the gap instead of absorbing it.
--
-- A pair whose key exists but carries neither CASCADE nor RESTRICT - SET
-- NULL, say, which on a user delete would orphan every row rather than
-- refuse - is reported as missing as well, because for the purpose of this
-- file it is missing.
--
-- WHY bank_accounts.user_id IS NOT IN THE LIST
-- -------------------------------------------
-- It is an ownership key like the others, but it declares ON DELETE
-- RESTRICT in its own CREATE TABLE. Requiring it here would make this file
-- depend on migration ORDER - it would fail whenever it runs BEFORE
-- migration_bank_accounts.sql, and the manifest's order must not be the
-- only reason a safety migration passes. Every table created after this
-- file is held to the same standard by the zero-CASCADE assertion in step
-- 4, which is not a list and needs no maintenance as the schema grows.
--
-- THE ONE MAINTENANCE OBLIGATION
-- ------------------------------
-- Adding a tenant table needs no change here. RENAMING or RETIRING one of
-- the 49 below does: this file must be updated in the same migration that
-- does it, or the next run refuses and names the pair it can no longer
-- find. That is the intended failure - a protected table disappearing
-- silently is the thing this list exists to prevent - but it is a cost, and
-- it belongs written down rather than discovered.
DO $$
DECLARE
  v_required TEXT[] := ARRAY[
    'advance_adjustments.user_id', 'b2b_hsn.user_id', 'b2b_invoices.user_id',
    'b2c_hsn.user_id', 'b2c_invoices.user_id', 'bill_of_supply.user_id',
    'bill_of_supply_items.user_id', 'cdn_note_items.user_id', 'cdn_notes.user_id',
    'customers.user_id', 'delivery_challan_items.user_id', 'delivery_challans.user_id',
    'document_audit_log.user_id', 'eway_bills.user_id', 'expense_categories.user_id',
    'expenses.user_id', 'gst_amendments.user_id', 'import_mappings.user_id',
    'invoice_items.user_id', 'invoice_series_migrations.user_id', 'job_workers.user_id',
    'payment_vouchers.user_id', 'payments.user_id', 'products.user_id',
    'profiles.id', 'proforma_invoice_items.user_id', 'proforma_invoices.user_id',
    'purchase_items.user_id', 'purchase_note_items.user_id', 'purchase_notes.user_id',
    'purchase_order_items.user_id', 'purchase_orders.user_id', 'purchase_return_items.user_id',
    'purchase_returns.user_id', 'purchases.user_id', 'receipt_vouchers.user_id',
    'refund_vouchers.user_id', 'revised_invoice_items.user_id', 'revised_invoices.user_id',
    'sales_return_items.user_id', 'sales_returns.user_id', 'self_invoices.user_id',
    'stock_balances.user_id', 'stock_locations.user_id', 'stock_movements.user_id',
    'stock_serials.user_id', 'unregistered_suppliers.user_id', 'vendors.user_id',
    'warranties.user_id'
  ];

  n_req_cascade    INTEGER;
  n_req_restrict   INTEGER;
  n_missing        INTEGER;
  missing_list     TEXT;

  v_names          TEXT[];
  v_tables         TEXT[];
  v_cols           TEXT[];
  v_upd            TEXT[];
  n_found          INTEGER;
  i                INTEGER;

  n_unprotected    INTEGER;
  unprotected_list TEXT;
  n_restrict       INTEGER;
  n_cascade        INTEGER;
  stragglers       TEXT;
BEGIN
  -- ── 2. Refuse a schema this file does not recognise ────────────────
  --
  -- Checked BEFORE anything is altered, against the required list rather
  -- than against a total. Two states are legitimate and both pass: all 49
  -- still CASCADE (a database due this migration) and all 49 already
  -- RESTRICT (a re-run, or a database built fresh from schema.sql).
  --
  -- Anything else stops here. A pair with no usable key means the schema is
  -- not the one this migration was written against - a table renamed,
  -- dropped, or rebuilt without its foreign key - and a table that cannot
  -- be protected must never be reported as protected. A MIXTURE of the two
  -- legitimate states means something converted part of this by hand, and
  -- continuing from there would be guessing at what was intended.
  SELECT count(*) FILTER (WHERE cur.del = 'c'),
         count(*) FILTER (WHERE cur.del = 'r'),
         count(*) FILTER (WHERE cur.del IS NULL),
         string_agg(req.pair, ', ' ORDER BY req.pair) FILTER (WHERE cur.del IS NULL)
    INTO n_req_cascade, n_req_restrict, n_missing, missing_list
    FROM unnest(v_required) AS req(pair)
    LEFT JOIN (
      SELECT cl.relname || '.' || att.attname AS pair,
             min(con.confdeltype::text)       AS del
        FROM pg_constraint con
        JOIN pg_class      cl  ON cl.oid = con.conrelid
        JOIN pg_class      rf  ON rf.oid = con.confrelid
        JOIN pg_namespace  ns  ON ns.oid = cl.relnamespace
        JOIN unnest(con.conkey) AS k(attnum) ON TRUE
        JOIN pg_attribute  att ON att.attrelid = cl.oid AND att.attnum = k.attnum
       WHERE con.contype = 'f'
         AND ns.nspname  = 'public'
         AND rf.relname  = 'users'
         AND array_length(con.conkey, 1) = 1
         AND con.confdeltype IN ('c', 'r')
       GROUP BY 1
    ) cur ON cur.pair = req.pair;

  IF n_missing > 0 THEN
    RAISE EXCEPTION
      'cascade protection: % of the 49 required ownership foreign keys to '
      'users(id) cannot be found with an ownership delete rule: %. Nothing '
      'was changed - a table this file cannot protect must not be reported '
      'as protected.',
      n_missing, missing_list;
  END IF;

  IF n_req_cascade > 0 AND n_req_restrict > 0 THEN
    RAISE EXCEPTION
      'cascade protection: half-converted schema - % required key(s) are '
      'still ON DELETE CASCADE while % are already ON DELETE RESTRICT. '
      'Nothing was changed.',
      n_req_cascade, n_req_restrict;
  END IF;

  -- ── 3. Snapshot the targets, then convert ──────────────────────────
  --
  -- Gathered into arrays before anything is altered, rather than driving a
  -- FOR loop straight off pg_constraint. The loop body modifies the very
  -- catalog the query reads, and a cursor over changing rows is not a safe
  -- thing to iterate; a snapshot is.
  --
  -- Names are discovered rather than assumed. All 49 are declared inline on
  -- the column, so PostgreSQL named them by its <table>_<column>_fkey
  -- convention - but a table recreated by hand, or a constraint added out
  -- of band, can carry a different name, and a migration holding 49
  -- hardcoded names would fail on the first mismatch having already altered
  -- the ones before it. Each is found by SHAPE and re-added under the name
  -- it actually had.
  --
  -- This selects EVERY single-column CASCADE key to users(id), not only the
  -- required ones. A future tenant table that declares CASCADE by mistake
  -- is therefore converted too, rather than merely reported in step 4.
  SELECT array_agg(conname ORDER BY tbl, col),
         array_agg(tbl     ORDER BY tbl, col),
         array_agg(col     ORDER BY tbl, col),
         array_agg(upd     ORDER BY tbl, col),
         count(*)
    INTO v_names, v_tables, v_cols, v_upd, n_found
    FROM (
      SELECT con.conname::text        AS conname,
             cl.relname::text         AS tbl,
             att.attname::text        AS col,
             con.confupdtype::text    AS upd
        FROM pg_constraint con
        JOIN pg_class      cl  ON cl.oid = con.conrelid
        JOIN pg_class      rf  ON rf.oid = con.confrelid
        JOIN pg_namespace  ns  ON ns.oid = cl.relnamespace
        JOIN unnest(con.conkey) AS k(attnum) ON TRUE
        JOIN pg_attribute  att ON att.attrelid = cl.oid AND att.attnum = k.attnum
       WHERE con.contype     = 'f'
         AND ns.nspname      = 'public'
         AND rf.relname      = 'users'
         AND con.confdeltype = 'c'                 -- still CASCADE
         AND array_length(con.conkey, 1) = 1       -- never the composite keys
    ) t;

  n_found := COALESCE(n_found, 0);

  -- NOT VALID then VALIDATE, rather than a plain ADD: only the delete
  -- action is changing and every existing row already satisfies this
  -- exact foreign key, so the verification scan a plain ADD runs under
  -- ACCESS EXCLUSIVE has nothing to find. NOT VALID skips it; VALIDATE
  -- CONSTRAINT then performs the check under the weaker SHARE UPDATE
  -- EXCLUSIVE. Inside the runner's single transaction the locks are held
  -- until commit either way, so here this is about doing one scan instead
  -- of two - but it is also what keeps the file correct if it is ever
  -- applied outside a transaction.
  FOR i IN 1 .. n_found LOOP
    -- ON UPDATE is preserved as found. These constraints declare none, so
    -- confupdtype is 'a' (NO ACTION) and the clause is correctly omitted
    -- below - but it is checked rather than assumed, so a constraint that
    -- did declare one could not be silently flattened.
    IF v_upd[i] <> 'a' THEN
      RAISE EXCEPTION
        'cascade protection: %.% declares ON UPDATE (confupdtype=%), which '
        'this migration cannot preserve. Nothing was changed.',
        v_tables[i], v_names[i], v_upd[i];
    END IF;

    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',
                   v_tables[i], v_names[i]);
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) '
      'REFERENCES public.users(id) ON DELETE RESTRICT NOT VALID',
      v_tables[i], v_names[i], v_cols[i]);
    EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I',
                   v_tables[i], v_names[i]);
  END LOOP;

  -- ── 4. Assert the end state, not the delta ─────────────────────────
  --
  -- Two assertions, and neither one is a count of the other's subject.
  --
  --   * Every required pair IS ON DELETE RESTRICT. Named individually, so a
  --     key that went missing is named rather than averaged away.
  --   * NOTHING single-column pointing at users(id) is left ON DELETE
  --     CASCADE - required or not, known to this file or added long after
  --     it. This is what covers bank_accounts.user_id and every tenant
  --     table the schema gains later.
  --
  -- Both describe the END STATE rather than this run's delta, so they mean
  -- the same thing on a first run, a re-run, and a fresh database.
  --
  -- A failure here aborts the transaction the runner opened, rolling back
  -- the conversions above with it. There is no state in which some
  -- constraints are converted and the migration is recorded as applied.
  SELECT count(*) FILTER (WHERE cur.del IS DISTINCT FROM 'r'),
         string_agg(req.pair || ' (' || COALESCE(cur.del, 'no key') || ')',
                    ', ' ORDER BY req.pair) FILTER (WHERE cur.del IS DISTINCT FROM 'r')
    INTO n_unprotected, unprotected_list
    FROM unnest(v_required) AS req(pair)
    LEFT JOIN (
      SELECT cl.relname || '.' || att.attname AS pair,
             min(con.confdeltype::text)       AS del
        FROM pg_constraint con
        JOIN pg_class      cl  ON cl.oid = con.conrelid
        JOIN pg_class      rf  ON rf.oid = con.confrelid
        JOIN pg_namespace  ns  ON ns.oid = cl.relnamespace
        JOIN unnest(con.conkey) AS k(attnum) ON TRUE
        JOIN pg_attribute  att ON att.attrelid = cl.oid AND att.attnum = k.attnum
       WHERE con.contype = 'f'
         AND ns.nspname  = 'public'
         AND rf.relname  = 'users'
         AND array_length(con.conkey, 1) = 1
       GROUP BY 1
    ) cur ON cur.pair = req.pair;

  IF n_unprotected > 0 THEN
    RAISE EXCEPTION
      'cascade protection: % required ownership foreign key(s) to users(id) '
      'did not end up ON DELETE RESTRICT: %. Rolled back.',
      n_unprotected, unprotected_list;
  END IF;

  SELECT count(*),
         string_agg(cl.relname || '.' || con.conname, ', ' ORDER BY cl.relname)
    INTO n_cascade, stragglers
    FROM pg_constraint con
    JOIN pg_class     cl ON cl.oid = con.conrelid
    JOIN pg_class     rf ON rf.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE con.contype = 'f' AND ns.nspname = 'public'
     AND rf.relname = 'users' AND con.confdeltype = 'c'
     AND array_length(con.conkey, 1) = 1;

  IF n_cascade > 0 THEN
    RAISE EXCEPTION
      'cascade protection: % single-column foreign key(s) to users(id) are '
      'still ON DELETE CASCADE: %. Rolled back.',
      n_cascade, stragglers;
  END IF;

  SELECT count(*) INTO n_restrict
    FROM pg_constraint con
    JOIN pg_class     cl ON cl.oid = con.conrelid
    JOIN pg_class     rf ON rf.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE con.contype = 'f' AND ns.nspname = 'public'
     AND rf.relname = 'users' AND con.confdeltype = 'r'
     AND array_length(con.conkey, 1) = 1;

  RAISE NOTICE
    'cascade protection: converted %, verified all 49 required keys RESTRICT, '
    '% RESTRICT in total, 0 CASCADE', n_found, n_restrict;
END $$;
