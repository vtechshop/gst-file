-- =============================================
-- Asset Register — fixed assets and tools/equipment (Phase 1)
-- =============================================
-- Two tables: the categories an asset is filed under, and the assets
-- themselves. Nothing else in the application is read, rewritten or
-- backfilled by this migration. An asset exists only once someone
-- deliberately creates one.
--
-- WHAT THIS IS NOT. It is not accounting. No row here is read by GSTR-1,
-- GSTR-3B, the Dashboard, Reports, the ledgers, stock, payments or any
-- numbering book other than its own (AST-#####). Depreciation is computed
-- in Phase 3 and STORED, never posted: there is deliberately no write path
-- from this module to purchases, invoices, payments or expenses.
--
-- WHY A SEPARATE REGISTER AND NOT `warranties`. The existing warranties
-- table is SALES-side - customer_name NOT NULL, invoice_type b2b/b2c, its
-- own WAR-##### book. An asset warranty is PURCHASE-side and arrives in
-- Phase 5 in its own table. Extending warranties would give that table two
-- meanings and break its partial unique index.
--
-- OWNERSHIP IS RESTRICT, NOT CASCADE. See migration_cascade_protection.sql:
-- deleting a users row must be refused while that account owns any business
-- record. An asset register is business history.
--
-- COLUMNS DECLARED AHEAD OF USE (approved decision D5). purchase_id,
-- purchase_item_id, product_id and serial_id are written by Phase 2
-- (capitalising a stock item into the register); assigned_employee_id by
-- Phase 6 (the Staff master); asset_categories.it_block_name and
-- depreciation_rate by Phase 3 (Income Tax Act WDV blocks, decision D2).
-- Phase 1 writes none of them, reads none of them and shows none of them -
-- they are in the API's immutable list. Declaring them now means those
-- phases are logic changes rather than migrations against a table that by
-- then holds live asset data, which is the same reason eway_bills declares
-- its ewb_* columns ahead of any NIC integration.
--
-- assigned_employee_id carries NO foreign key yet, because the employees
-- master does not exist until Phase 6. That is safe precisely because
-- nothing writes the column: every value is NULL when the constraint
-- arrives.
-- =============================================

-- ── Categories ───────────────────────────────────────────────────────
--
-- An asset's category is what will carry its Income Tax depreciation block
-- and rate (decision D2: the rate belongs to the block, not to the asset).
-- Phase 1 stores them and computes nothing.
CREATE TABLE IF NOT EXISTS asset_categories (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  name TEXT NOT NULL,

  -- Phase 3. The Income Tax Act block this category depreciates in, and
  -- that block's rate. NULL means "not set yet", which is every category
  -- created in Phase 1.
  it_block_name TEXT,
  depreciation_rate DECIMAL(5,2),

  description TEXT,
  -- Deactivation rather than deletion, the same choice stock_locations
  -- makes: a category an asset already points at must stay readable.
  active BOOLEAN NOT NULL DEFAULT TRUE,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT asset_categories_rate_range
    CHECK (depreciation_rate IS NULL
           OR (depreciation_rate >= 0 AND depreciation_rate <= 100))
);

CREATE INDEX IF NOT EXISTS idx_asset_categories_user
  ON asset_categories (user_id, active, name);
-- One category per name per company, compared without case or surrounding
-- space, so "Computers" and "computers " cannot both exist.
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_categories_name
  ON asset_categories (user_id, lower(btrim(name)));

DROP TRIGGER IF EXISTS asset_categories_upd ON asset_categories;
CREATE TRIGGER asset_categories_upd BEFORE UPDATE ON asset_categories
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ── The register ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assets (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- Its own numbering book (AST-#####), drawn from the fixed registry in
  -- routes/documents.js. Never a tax invoice counter.
  asset_number TEXT NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'asset',

  name TEXT NOT NULL,

  -- Copied as well as linked, the same way expenses carries category_name:
  -- a category renamed or deactivated years later must not change what an
  -- asset says it was filed under at the time.
  category_id UUID REFERENCES asset_categories(id) ON DELETE SET NULL,
  category_name TEXT,

  -- The company's own sticker or tag. Optional, but unique when present:
  -- two assets wearing one tag is a counting error waiting to happen.
  asset_tag TEXT,
  -- The manufacturer's serial, typed. Deliberately NOT unique: two
  -- different vendors legitimately reuse the same serial pattern, and a
  -- uniqueness rule here would refuse an honest entry.
  serial_number TEXT,

  purchase_date DATE,
  purchase_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT,
  -- The vendor's own bill number, for an asset with no purchases row
  -- behind it - bought before this application, or billed on paper.
  invoice_reference TEXT,

  -- When it was actually put to use, which is NOT always when it was
  -- bought. Phase 3 reads this and nothing else to decide the Income Tax
  -- half-year rule: under 180 days of use in the year of acquisition
  -- earns half the block rate (decision D2).
  in_service_date DATE,

  -- Where it is. stock_locations, not a parallel asset-location master
  -- (audit section 3.4). RESTRICT, so a location holding assets cannot be
  -- deleted - and the Stock Locations delete guard counts assets for the
  -- same reason, so the refusal happens before the click rather than after
  -- it (decision D6).
  location_id UUID REFERENCES stock_locations(id) ON DELETE RESTRICT,

  -- The full set is declared now so no later phase has to alter this
  -- constraint, but Phase 1's API accepts only 'active' and 'idle'.
  -- 'under_repair' is Phase 4's to set, 'transferred' Phase 6's and
  -- 'disposed' Phase 7's - each alongside the record that justifies it.
  status TEXT NOT NULL DEFAULT 'active',

  notes TEXT,

  -- ── Declared ahead of use. See the header. ──
  -- Phase 2: where a capitalised stock item came from. SET NULL for the
  -- same reason purchases.purchase_order_id is: losing the reference must
  -- never take the asset with it.
  purchase_id UUID REFERENCES purchases(id) ON DELETE SET NULL,
  purchase_item_id UUID REFERENCES purchase_items(id) ON DELETE SET NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  serial_id UUID REFERENCES stock_serials(id) ON DELETE SET NULL,
  -- Phase 6: the Staff master, which does not exist yet. No foreign key
  -- until it does.
  assigned_employee_id UUID,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT assets_status_values
    CHECK (status IN ('active','idle','under_repair','transferred','disposed')),
  CONSTRAINT assets_purchase_cost_nonneg
    CHECK (purchase_cost >= 0),
  -- An asset cannot be put to use before it was bought. Phase 3's
  -- half-year arithmetic counts days from in_service_date, and a date
  -- before the purchase would make that count meaningless.
  CONSTRAINT assets_in_service_after_purchase
    CHECK (in_service_date IS NULL
           OR purchase_date IS NULL
           OR in_service_date >= purchase_date)
);

CREATE INDEX IF NOT EXISTS idx_assets_user ON assets (user_id);
CREATE INDEX IF NOT EXISTS idx_assets_user_status ON assets (user_id, status);
CREATE INDEX IF NOT EXISTS idx_assets_user_category ON assets (user_id, category_id);
-- Partial: an asset with no location recorded is of no use to a
-- location-wise question, and the Stock Locations delete guard reads this.
CREATE INDEX IF NOT EXISTS idx_assets_location
  ON assets (location_id) WHERE location_id IS NOT NULL;
-- Partial too, and empty until Phase 2: only a capitalised asset has a
-- purchase behind it.
CREATE INDEX IF NOT EXISTS idx_assets_purchase
  ON assets (purchase_id) WHERE purchase_id IS NOT NULL;

-- The number is unique within its own book, per company.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_number
  ON assets (user_id, document_series, asset_number);
-- One tag per company, compared without case or surrounding space.
-- Partial, because a tag is optional and many assets carry none.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_tag
  ON assets (user_id, upper(btrim(asset_tag)))
  WHERE asset_tag IS NOT NULL;

DROP TRIGGER IF EXISTS assets_upd ON assets;
CREATE TRIGGER assets_upd BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
