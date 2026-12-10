-- =====================================================================
-- ROLLBACK: account-root cascade protection
-- =====================================================================
-- Restores ON DELETE CASCADE on exactly the 49 foreign keys that
-- migration_cascade_protection.sql converted to ON DELETE RESTRICT.
--
-- NOT A MIGRATION. This file is deliberately absent from _manifest.json:
-- the runner must never pick it up, or it would undo the forward
-- migration on the next `npm run migrate`. It is an operator's tool, run
-- by hand with psql against a named database, and only on a decision to
-- reverse Phase 0.
--
-- Running this puts the database back in the state where
-- `DELETE FROM users WHERE id = ...` destroys that account's entire
-- business history. That is the whole point of the file, and the reason
-- not to run it casually.
--
-- Like the forward migration: no INSERT, UPDATE, DELETE, TRUNCATE or
-- DROP TABLE. Constraint definitions only. No row, key, index or NOT NULL
-- property is touched in either direction.
--
-- Mirror-image of the forward file - same required-key list, same
-- snapshot-then-convert shape, same name preservation, same single-column
-- filter so the two composite tenant keys stay out of reach, same
-- per-key end-state assertion. The only differences are the selector
-- ('r' instead of 'c') and the action (CASCADE instead of RESTRICT).
-- =====================================================================

-- ── 1. The keys this script is responsible for ───────────────────────
--
-- The same 49 (table, column) pairs the forward migration protects, for the
-- same reason: a count of RESTRICT keys cannot tell "all 49 converted" from
-- "47 converted and 2 dropped, with 2 newer tables making up the number".
-- Reversing a schema this file does not recognise is how a half-reversed
-- database happens, so each key is required by name.
--
-- bank_accounts.user_id is not listed, exactly as in the forward file: it
-- declares RESTRICT in its own CREATE TABLE and may not exist yet. The
-- zero-RESTRICT assertion in step 3 still restores it to CASCADE and still
-- requires it to have been restored, without naming it.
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

  n_req_restrict INTEGER;
  n_req_cascade  INTEGER;
  n_missing      INTEGER;
  missing_list   TEXT;

  v_names  TEXT[];
  v_tables TEXT[];
  v_cols   TEXT[];
  v_upd    TEXT[];
  n_found  INTEGER;
  i        INTEGER;

  n_unreversed    INTEGER;
  unreversed_list TEXT;
  n_cascade       INTEGER;
  n_restrict      INTEGER;
  stragglers      TEXT;
BEGIN
  -- ── 2. Refuse a schema this script does not recognise ──────────────
  --
  -- All 49 RESTRICT (a database to reverse) and all 49 CASCADE (already
  -- reversed) both pass. A missing key, or a key carrying neither rule, is
  -- named and refused. A mixture means something was converted by hand.
  SELECT count(*) FILTER (WHERE cur.del = 'r'),
         count(*) FILTER (WHERE cur.del = 'c'),
         count(*) FILTER (WHERE cur.del IS NULL),
         string_agg(req.pair, ', ' ORDER BY req.pair) FILTER (WHERE cur.del IS NULL)
    INTO n_req_restrict, n_req_cascade, n_missing, missing_list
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
      'cascade rollback: % of the 49 expected ownership foreign keys to '
      'users(id) cannot be found with an ownership delete rule: %. Nothing '
      'was changed - this is not the schema this script reverses.',
      n_missing, missing_list;
  END IF;

  IF n_req_restrict > 0 AND n_req_cascade > 0 THEN
    RAISE EXCEPTION
      'cascade rollback: half-converted schema - % expected key(s) are '
      'ON DELETE RESTRICT while % are already ON DELETE CASCADE. Nothing '
      'was changed.',
      n_req_restrict, n_req_cascade;
  END IF;

  -- ── 3. Snapshot, reverse, assert ───────────────────────────────────
  --
  -- Every single-column RESTRICT key to users(id), not only the required
  -- ones, so a table added after the forward migration is reversed too and
  -- no RESTRICT key is left behind to fail the assertion below.
  SELECT array_agg(conname ORDER BY tbl, col),
         array_agg(tbl     ORDER BY tbl, col),
         array_agg(col     ORDER BY tbl, col),
         array_agg(upd     ORDER BY tbl, col),
         count(*)
    INTO v_names, v_tables, v_cols, v_upd, n_found
    FROM (
      SELECT con.conname::text     AS conname,
             cl.relname::text      AS tbl,
             att.attname::text     AS col,
             con.confupdtype::text AS upd
        FROM pg_constraint con
        JOIN pg_class      cl  ON cl.oid = con.conrelid
        JOIN pg_class      rf  ON rf.oid = con.confrelid
        JOIN pg_namespace  ns  ON ns.oid = cl.relnamespace
        JOIN unnest(con.conkey) AS k(attnum) ON TRUE
        JOIN pg_attribute  att ON att.attrelid = cl.oid AND att.attnum = k.attnum
       WHERE con.contype     = 'f'
         AND ns.nspname      = 'public'
         AND rf.relname      = 'users'
         AND con.confdeltype = 'r'                 -- the ones we converted
         AND array_length(con.conkey, 1) = 1
    ) t;

  n_found := COALESCE(n_found, 0);

  FOR i IN 1 .. n_found LOOP
    IF v_upd[i] <> 'a' THEN
      RAISE EXCEPTION
        'cascade rollback: %.% declares ON UPDATE (confupdtype=%), which '
        'this script cannot preserve. Nothing was changed.',
        v_tables[i], v_names[i], v_upd[i];
    END IF;

    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',
                   v_tables[i], v_names[i]);
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) '
      'REFERENCES public.users(id) ON DELETE CASCADE NOT VALID',
      v_tables[i], v_names[i], v_cols[i]);
    EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I',
                   v_tables[i], v_names[i]);
  END LOOP;

  -- Every required pair is back to CASCADE, named individually; and nothing
  -- single-column pointing at users(id) is left RESTRICT, which is what
  -- covers the tables this script does not list.
  SELECT count(*) FILTER (WHERE cur.del IS DISTINCT FROM 'c'),
         string_agg(req.pair || ' (' || COALESCE(cur.del, 'no key') || ')',
                    ', ' ORDER BY req.pair) FILTER (WHERE cur.del IS DISTINCT FROM 'c')
    INTO n_unreversed, unreversed_list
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

  IF n_unreversed > 0 THEN
    RAISE EXCEPTION
      'cascade rollback: % expected foreign key(s) to users(id) did not end '
      'up ON DELETE CASCADE: %. Rolled back.',
      n_unreversed, unreversed_list;
  END IF;

  SELECT count(*),
         string_agg(cl.relname || '.' || con.conname, ', ' ORDER BY cl.relname)
    INTO n_restrict, stragglers
    FROM pg_constraint con
    JOIN pg_class     cl ON cl.oid = con.conrelid
    JOIN pg_class     rf ON rf.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE con.contype = 'f' AND ns.nspname = 'public'
     AND rf.relname = 'users' AND con.confdeltype = 'r'
     AND array_length(con.conkey, 1) = 1;

  IF n_restrict > 0 THEN
    RAISE EXCEPTION
      'cascade rollback: % single-column foreign key(s) to users(id) are '
      'still ON DELETE RESTRICT: %. Rolled back.',
      n_restrict, stragglers;
  END IF;

  SELECT count(*) INTO n_cascade
    FROM pg_constraint con
    JOIN pg_class     cl ON cl.oid = con.conrelid
    JOIN pg_class     rf ON rf.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE con.contype = 'f' AND ns.nspname = 'public'
     AND rf.relname = 'users' AND con.confdeltype = 'c'
     AND array_length(con.conkey, 1) = 1;

  RAISE NOTICE
    'cascade rollback: restored %, verified all 49 expected keys CASCADE, '
    '% CASCADE in total, 0 RESTRICT', n_found, n_cascade;
END $$;
