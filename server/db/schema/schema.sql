-- =============================================
-- GST Invoice & GSTR-1 Management System
-- PostgreSQL schema for the Node.js + Express backend.
--
-- Derived from ../../../supabase-schema.sql (kept in the repo root as
-- historical reference — this file is the new authoritative source).
-- Differences from that file, all deliberate:
--   - `users` replaces Supabase's `auth.users`; every user_id/profiles.id
--     FK now points here instead.
--   - No Row Level Security / policies — authorization happens in the
--     Express layer (every query filtered by req.userId from the JWT).
--   - No handle_new_user() trigger — profile-row creation is explicit
--     application code in POST /api/auth/register (see routes/auth.js),
--     inside the same transaction as the users insert.
--   - Written as one consolidated set of CREATE TABLE statements (this
--     is a fresh database with no existing rows) rather than the base
--     table + years of ALTER TABLE history the source file accumulated.
--   - New indexes and one new partial-unique constraint, called out
--     below where added.
-- =============================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ── Users (replaces Supabase auth.users) ────────────
CREATE TABLE IF NOT EXISTS users (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  -- Nullable since employee logins arrived: an employee signs in with their
  -- Employee ID and an email address is optional for them. Still UNIQUE, and
  -- PostgreSQL allows many NULLs under a UNIQUE index, so two employees
  -- without an address do not collide. See
  -- db/migrations/migration_employee_accounts.sql for why a synthesised
  -- placeholder address was the worse option.
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT,
  -- The login identifier for an EMPLOYEE (VT-EMP-K7M4Q9); NULL for an
  -- Admin, who signs in with their email as they always have. Globally
  -- unique because it is a credential: the login form gets one string and
  -- must resolve it to exactly one account.
  employee_code TEXT,
  -- Forces a temporary password to be replaced before the account can reach
  -- anything but the change-password route.
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  -- Session revocation for a stateless JWT. The token carries the epoch it
  -- was minted under and every request compares it; bumping this stops every
  -- outstanding token for the account on its next request, which is what
  -- makes deactivation and password reset immediate.
  session_epoch INTEGER NOT NULL DEFAULT 0,
  password_changed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Partial, so the many Admin rows with a NULL code do not collide. upper()
-- because the login lookup upper-cases what was typed: an Employee ID read
-- off a screen must not fail on case.
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_employee_code
  ON users (upper(employee_code)) WHERE employee_code IS NOT NULL;

-- ── Employee logins and their permissions ───────────────
-- One row per employee. Its ABSENCE is what makes an account an Admin, so
-- no existing account had to be updated to claim a role it already had.
-- See db/migrations/migration_employee_accounts.sql.
CREATE TABLE IF NOT EXISTS employee_accounts (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  -- The Admin whose business data this employee works in. This holds
  -- exactly the UUID that company_id will hold when the approved
  -- multi-company work lands, so it needs no remapping then.
  -- NO ACTION, not RESTRICT: identical refusal for a non-deferrable
  -- constraint, and it leaves migration_cascade_protection.sql's "exactly
  -- 49 RESTRICT foreign keys to users(id)" assertion intact.
  owner_user_id UUID NOT NULL REFERENCES users(id),
  -- One login belongs to exactly one employer.
  user_id UUID NOT NULL REFERENCES users(id) UNIQUE,
  full_name TEXT,
  mobile TEXT,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  -- {"customers":["view","create"], ...} - keys and actions from
  -- shared/access-modules.js. '{}' is NO permissions, which is what a new
  -- employee gets until an Admin grants something.
  permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 'own' = only rows this employee created; 'all' = everything the
  -- employer owns. Defaults to the narrower one.
  record_scope TEXT NOT NULL DEFAULT 'own',
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  deactivated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  deactivated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT employee_accounts_status_check CHECK (status IN ('active','suspended')),
  CONSTRAINT employee_accounts_scope_check CHECK (record_scope IN ('own','all')),
  -- An employee may not employ anyone.
  CONSTRAINT employee_accounts_not_self_check CHECK (owner_user_id <> user_id)
);
CREATE INDEX IF NOT EXISTS idx_employee_accounts_owner ON employee_accounts (owner_user_id, status);
CREATE INDEX IF NOT EXISTS idx_employee_accounts_user ON employee_accounts (user_id);

-- Who created, edited, reset, deactivated or reactivated an employee
-- account. Not in the generic CRUD registry, so the browser has no write
-- path to it. No password material is ever recorded here.
CREATE TABLE IF NOT EXISTS employee_account_audit (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  owner_user_id UUID NOT NULL REFERENCES users(id),
  employee_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  employee_code TEXT,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT employee_account_audit_action_check CHECK (action IN
    ('created','updated','permissions_changed','password_reset',
     'deactivated','reactivated','password_changed'))
);
CREATE INDEX IF NOT EXISTS idx_employee_account_audit_owner
  ON employee_account_audit (owner_user_id, created_at DESC);

-- ── Account-root foreign keys are RESTRICT, not CASCADE ───────
-- Every reference to users(id) below that carries ownership is ON DELETE
-- RESTRICT, so deleting a users row is refused while that account owns any
-- business record. It used to be CASCADE, which meant one DELETE destroyed a
-- company's customers, products, invoices, proforma invoices, vouchers,
-- payments, purchases, stock and audit log, with no recovery short of a
-- point-in-time restore. Nothing in the application deletes a user, so it
-- never fired - but that is luck, not protection. Removing an account is
-- deactivation, which leaves every row in place.
--
-- See db/migrations/migration_cascade_protection.sql, which converts an
-- existing database; this file is what a fresh one is built from, so the two
-- must agree. The `created_by` / `cancelled_by` references further down stay
-- ON DELETE SET NULL: they are attribution, not ownership, and with ownership
-- on RESTRICT they can no longer fire for a real account anyway.

-- ── Profiles (business settings, one row per user) ──
CREATE TABLE IF NOT EXISTS profiles (
  id UUID REFERENCES users(id) ON DELETE RESTRICT PRIMARY KEY,
  name TEXT,
  email TEXT,
  gstin TEXT,
  business_name TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  bank_name TEXT,
  bank_account_no TEXT,
  bank_ifsc TEXT,
  bank_branch TEXT,
  upi_id TEXT,
  logo_base64 TEXT,
  seal_base64 TEXT,
  signature_base64 TEXT,
  qr_base64 TEXT,
  header_color TEXT,
  footer_text TEXT,
  terms_conditions TEXT,
  pan TEXT,
  website TEXT,
  product_api_url TEXT,
  product_api_key TEXT,
  invoice_auto_number BOOLEAN NOT NULL DEFAULT FALSE,
  invoice_number_format TEXT NOT NULL DEFAULT 'INV-###',
  invoice_current_sequence INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  invoice_series_sequences JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Format per series: {"online": "W-#####", "amazon": "A-#####"}. The
  -- offline series is absent by design — invoice_number_format above is
  -- its format, which is what it already was before series existed.
  invoice_series_formats JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- ── GST registration details (Phase 2, Module 1) ──
  --    See db/migration_gst_registration.sql for why each of these is
  --    stored rather than derived. All additive: an existing profile
  --    with none of them set behaves exactly as it did before.
  legal_name TEXT,                 -- as on the PAN; business_name is the fallback
  trade_name TEXT,                 -- as the business is known; likewise
  business_constitution TEXT,      -- Proprietorship, Partnership, LLP, ...
  -- regular | composition | casual | sez_unit | sez_developer | isd | tds | tcs
  -- 'regular' is what every existing profile is: they file GSTR-1.
  registration_type TEXT NOT NULL DEFAULT 'regular',
  lut_number TEXT,                 -- export without payment of IGST
  lut_expiry DATE,
  iec_number TEXT,                 -- Importer Exporter Code
  default_pos TEXT,                -- blank = the state of registration
  reverse_charge_default BOOLEAN NOT NULL DEFAULT FALSE,
  -- Stated, not inferred from turnover: the thresholds move by
  -- notification and a hardcoded one silently goes stale.
  einvoice_applicable BOOLEAN NOT NULL DEFAULT FALSE,
  ewaybill_applicable BOOLEAN NOT NULL DEFAULT FALSE,
  financial_year TEXT,             -- "2026-27"
  -- Numbering for document types (vouchers, self invoices), kept apart
  -- from the invoice counters so invoice numbering is untouched. Keyed
  -- by the document registry's `series` value.
  document_series_sequences JSONB NOT NULL DEFAULT '{}'::jsonb,
  document_series_formats JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- How many HSN digits this business must report in GSTR-1 Table 12.
  -- Stated, not inferred from turnover, for the same reason
  -- einvoice_applicable is stated. NULL enforces nothing.
  hsn_digits_required SMALLINT,
  aggregate_turnover_band TEXT
);

-- ── B2B Invoices ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS b2b_invoices (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  gst_number TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  invoice_number TEXT NOT NULL,
  invoice_date DATE NOT NULL,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  transport_required BOOLEAN NOT NULL DEFAULT FALSE,
  vehicle_number TEXT,
  transporter_name TEXT,
  transport_mode TEXT,
  transport_distance_km DECIMAL(10,2),
  lr_number TEXT,
  lr_date DATE,
  transporter_gstin TEXT,
  vehicle_type TEXT,
  dispatch_from TEXT,
  dispatch_to TEXT,
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid')),
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  invoice_source TEXT NOT NULL DEFAULT 'offline',
  -- Which GSTR-1 table this supply belongs in. Stored on the document,
  -- not looked up from the customer master at export time: a filed
  -- return must not change because a master was edited afterwards.
  gst_category TEXT NOT NULL DEFAULT 'regular',
  -- Tax payable by the recipient. rchrg 'Y' in the return.
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,
  -- Exports (Batch 5). Nullable: an invoice with no export_type is
  -- exactly the invoice it was before these columns existed. WPAY means
  -- exported on payment of IGST, WOPAY under a LUT or bond.
  export_type TEXT,
  -- Ship To. NULL means the goods went to the billing address above; it is
  -- never a copy of it, so there is one address on the row and nothing that
  -- can drift when the billing address is corrected. Named to match
  -- customers.shipping_* so an invoice can be prefilled from the customer.
  shipping_address TEXT,
  shipping_state TEXT,
  shipping_district TEXT,
  shipping_bill_number TEXT,
  shipping_bill_date DATE,
  port_code TEXT,
  -- Compensation cess totalled for the document (Batch 6). The lines have
  -- carried a rate and an amount since before; this is the total the
  -- return reports. Zero for every invoice raised before it existed.
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- Supplied through an e-commerce operator: the operator's GSTIN, and
  -- whether the operator or the supplier pays the tax.
  ecom_gstin TEXT,
  ecom_supply_type TEXT,
  -- SEZ and export detail (Batch 7). An SEZ supply can be to a unit or a
  -- developer; an export can be of goods (shipping bill) or services (no
  -- shipping bill). The LUT is copied onto the invoice so replacing next
  -- year's LUT cannot change a return already filed.
  sez_recipient_type TEXT,
  export_of TEXT,
  lut_number TEXT,
  -- A vehicle bought and leased before 1 July 2017 attracts GST at 65% of
  -- the applicable rate, reported as diff_percent 0.65. Stored as a
  -- boolean because 0.65 is the only value the schema accepts.
  differential_65 BOOLEAN NOT NULL DEFAULT FALSE,

  -- Warranty. Descriptive only - read by no return, total or sequence.
  -- NULL on every invoice raised before the feature existed, and the PDF
  -- prints the block only when there is something to print.
  warranty_period_months INTEGER,
  warranty_start_date DATE,
  warranty_until DATE,
  warranty_terms TEXT,

  -- Transport charge, from migration_invoice_transport_charge.sql. An optional delivery
  -- charge on the whole invoice, not the e-way bill transport fields. NULL means no
  -- transport was charged, 0 means it was charged and free. The tax on it is
  -- derived by the save route, and its CGST/SGST/IGST split follows supply_type,
  -- so the split is not stored. Last in the table, which is where the migration
  -- adds them on a database that already existed.
  transport_charge NUMERIC(14,2),
  transport_gst_amount NUMERIC(14,2),
  CONSTRAINT b2b_invoices_transport_charge_nonneg
    CHECK (transport_charge IS NULL OR transport_charge >= 0),
  CONSTRAINT b2b_invoices_transport_gst_nonneg
    CHECK (transport_gst_amount IS NULL OR transport_gst_amount >= 0),

  -- Export in a foreign currency, from migration_invoice_export_currency.sql.
  -- NULL currency_code means the invoice is in rupees, which is what every
  -- invoice raised before this was. The rupee columns above keep meaning
  -- rupees on an export too - GSTR-1, GSTR-3B, the ledgers and every report
  -- read them - and these hold what the buyer was actually billed, so
  -- neither figure is ever derived from, or overwritten by, the other.
  -- exchange_rate is rupees per ONE unit of the currency.
  currency_code TEXT,
  exchange_rate NUMERIC(14,6),
  fx_taxable_amount NUMERIC(15,2),
  fx_gst_amount NUMERIC(15,2),
  fx_total_amount NUMERIC(15,2),
  -- Where the goods went. Descriptive: the place of supply of an export is
  -- decided by export_type, not by this.
  destination_country TEXT,
  CONSTRAINT b2b_invoices_currency_pair
    CHECK ((currency_code IS NULL AND exchange_rate IS NULL)
        OR (currency_code IS NOT NULL AND exchange_rate IS NOT NULL)),
  CONSTRAINT b2b_invoices_exchange_rate_positive
    CHECK (exchange_rate IS NULL OR exchange_rate > 0),
  CONSTRAINT b2b_invoices_fx_amounts_nonneg
    CHECK ((fx_taxable_amount IS NULL OR fx_taxable_amount >= 0)
       AND (fx_gst_amount IS NULL OR fx_gst_amount >= 0)
       AND (fx_total_amount IS NULL OR fx_total_amount >= 0))
);

-- ── B2C Invoices ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS b2c_invoices (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  gst_number TEXT,
  customer_name TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  invoice_number TEXT,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  invoice_date DATE DEFAULT CURRENT_DATE,
  transport_required BOOLEAN NOT NULL DEFAULT FALSE,
  vehicle_number TEXT,
  transporter_name TEXT,
  transport_mode TEXT,
  transport_distance_km DECIMAL(10,2),
  lr_number TEXT,
  lr_date DATE,
  transporter_gstin TEXT,
  vehicle_type TEXT,
  dispatch_from TEXT,
  dispatch_to TEXT,
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid')),
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  invoice_source TEXT NOT NULL DEFAULT 'offline',
  -- Which GSTR-1 table this supply belongs in. Stored on the document,
  -- not looked up from the customer master at export time: a filed
  -- return must not change because a master was edited afterwards.
  gst_category TEXT NOT NULL DEFAULT 'regular',
  -- Tax payable by the recipient. rchrg 'Y' in the return.
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,
  -- Exports (Batch 5). Nullable: an invoice with no export_type is
  -- exactly the invoice it was before these columns existed. WPAY means
  -- exported on payment of IGST, WOPAY under a LUT or bond.
  export_type TEXT,
  -- Ship To. NULL means the goods went to the billing address above; it is
  -- never a copy of it, so there is one address on the row and nothing that
  -- can drift when the billing address is corrected. Named to match
  -- customers.shipping_* so an invoice can be prefilled from the customer.
  shipping_address TEXT,
  shipping_state TEXT,
  shipping_district TEXT,
  shipping_bill_number TEXT,
  shipping_bill_date DATE,
  port_code TEXT,
  -- Compensation cess totalled for the document (Batch 6). The lines have
  -- carried a rate and an amount since before; this is the total the
  -- return reports. Zero for every invoice raised before it existed.
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- Supplied through an e-commerce operator: the operator's GSTIN, and
  -- whether the operator or the supplier pays the tax.
  ecom_gstin TEXT,
  ecom_supply_type TEXT,
  -- SEZ and export detail (Batch 7). An SEZ supply can be to a unit or a
  -- developer; an export can be of goods (shipping bill) or services (no
  -- shipping bill). The LUT is copied onto the invoice so replacing next
  -- year's LUT cannot change a return already filed.
  sez_recipient_type TEXT,
  export_of TEXT,
  lut_number TEXT,
  -- A vehicle bought and leased before 1 July 2017 attracts GST at 65% of
  -- the applicable rate, reported as diff_percent 0.65. Stored as a
  -- boolean because 0.65 is the only value the schema accepts.
  differential_65 BOOLEAN NOT NULL DEFAULT FALSE,

  -- Warranty. Descriptive only - read by no return, total or sequence.
  -- NULL on every invoice raised before the feature existed, and the PDF
  -- prints the block only when there is something to print.
  warranty_period_months INTEGER,
  warranty_start_date DATE,
  warranty_until DATE,
  warranty_terms TEXT,

  -- Transport charge, from migration_invoice_transport_charge.sql. An optional delivery
  -- charge on the whole invoice, not the e-way bill transport fields. NULL means no
  -- transport was charged, 0 means it was charged and free. The tax on it is
  -- derived by the save route, and its CGST/SGST/IGST split follows supply_type,
  -- so the split is not stored. Last in the table, which is where the migration
  -- adds them on a database that already existed.
  transport_charge NUMERIC(14,2),
  transport_gst_amount NUMERIC(14,2),
  CONSTRAINT b2c_invoices_transport_charge_nonneg
    CHECK (transport_charge IS NULL OR transport_charge >= 0),
  CONSTRAINT b2c_invoices_transport_gst_nonneg
    CHECK (transport_gst_amount IS NULL OR transport_gst_amount >= 0),

  -- Export in a foreign currency, from migration_invoice_export_currency.sql.
  -- NULL currency_code means the invoice is in rupees, which is what every
  -- invoice raised before this was. The rupee columns above keep meaning
  -- rupees on an export too - GSTR-1, GSTR-3B, the ledgers and every report
  -- read them - and these hold what the buyer was actually billed, so
  -- neither figure is ever derived from, or overwritten by, the other.
  -- exchange_rate is rupees per ONE unit of the currency.
  currency_code TEXT,
  exchange_rate NUMERIC(14,6),
  fx_taxable_amount NUMERIC(15,2),
  fx_gst_amount NUMERIC(15,2),
  fx_total_amount NUMERIC(15,2),
  -- Where the goods went. Descriptive: the place of supply of an export is
  -- decided by export_type, not by this.
  destination_country TEXT,
  CONSTRAINT b2c_invoices_currency_pair
    CHECK ((currency_code IS NULL AND exchange_rate IS NULL)
        OR (currency_code IS NOT NULL AND exchange_rate IS NOT NULL)),
  CONSTRAINT b2c_invoices_exchange_rate_positive
    CHECK (exchange_rate IS NULL OR exchange_rate > 0),
  CONSTRAINT b2c_invoices_fx_amounts_nonneg
    CHECK ((fx_taxable_amount IS NULL OR fx_taxable_amount >= 0)
       AND (fx_gst_amount IS NULL OR fx_gst_amount >= 0)
       AND (fx_total_amount IS NULL OR fx_total_amount >= 0))
);

-- No two invoices may share a number WITHIN A SERIES — a real DB-level
-- backstop behind the app-level scan. Scoped to invoice_source because
-- that is what a numbering book means: a shop at 138 and a website
-- starting at 1 will both reach 5, and those are two different documents
-- in two different books. Delete is permanent (no soft-delete/Recycle
-- Bin), so a deleted invoice's number is simply gone and free to reuse —
-- nothing partial needed here, a plain unique index is the correct
-- shape. NULLs (rare/legacy) never conflict with each other under a
-- unique index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_b2b_invoices_number_series ON b2b_invoices(user_id, invoice_source, invoice_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_b2c_invoices_number_series ON b2c_invoices(user_id, invoice_source, invoice_number);

-- New indexes (invoice_number, customer_name, gst_number, date)
CREATE INDEX IF NOT EXISTS idx_b2b_invoices_date ON b2b_invoices(user_id, invoice_date);
CREATE INDEX IF NOT EXISTS idx_b2c_invoices_date ON b2c_invoices(user_id, invoice_date);
CREATE INDEX IF NOT EXISTS idx_b2b_invoices_customer_name ON b2b_invoices(user_id, customer_name);
CREATE INDEX IF NOT EXISTS idx_b2c_invoices_customer_name ON b2c_invoices(user_id, customer_name);
CREATE INDEX IF NOT EXISTS idx_b2b_invoices_gst_number ON b2b_invoices(user_id, gst_number);
CREATE INDEX IF NOT EXISTS idx_b2c_invoices_gst_number ON b2c_invoices(user_id, gst_number);

-- ── B2B HSN (legacy — no longer written to; HSN Summary is computed
--    live from invoice_items. Kept for historical rows.) ──
CREATE TABLE IF NOT EXISTS b2b_hsn (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  hsn_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('goods','service')),
  quantity DECIMAL(15,3) DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_gst DECIMAL(15,2) NOT NULL,
  total_invoice_value DECIMAL(15,2) NOT NULL,
  entry_date DATE DEFAULT CURRENT_DATE,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import','auto')),
  source_invoice_id UUID,
  source_invoice_type TEXT CHECK (source_invoice_type IN ('b2b','b2c')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS b2c_hsn (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  hsn_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('goods','service')),
  taxable_value DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_gst DECIMAL(15,2) NOT NULL,
  total_invoice_value DECIMAL(15,2) NOT NULL,
  entry_date DATE DEFAULT CURRENT_DATE,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import','auto')),
  source_invoice_id UUID,
  source_invoice_type TEXT CHECK (source_invoice_type IN ('b2b','b2c')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_b2b_hsn_source_invoice ON b2b_hsn(source_invoice_id, source_invoice_type);
CREATE INDEX IF NOT EXISTS idx_b2c_hsn_source_invoice ON b2c_hsn(source_invoice_id, source_invoice_type);
-- New indexes (hsn_code)
CREATE INDEX IF NOT EXISTS idx_b2b_hsn_code ON b2b_hsn(user_id, hsn_code);
CREATE INDEX IF NOT EXISTS idx_b2c_hsn_code ON b2c_hsn(user_id, hsn_code);

-- ── Customers (Customer Master) ──────────────────────
CREATE TABLE IF NOT EXISTS customers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  -- ── Customer GST category (Phase 2, Module 2) ──
  --    Decides which GSTR-1 table a supply to this recipient appears in.
  --    'regular' is what every existing customer is: reported in 4A with
  --    inv_typ 'R'. See db/migration_customer_gst_category.sql.
  gst_category TEXT NOT NULL DEFAULT 'regular',
  pan TEXT,
  country TEXT,                    -- blank = India
  place_of_supply TEXT,            -- blank = derive as before
  shipping_address TEXT,           -- bill-to remains address/state above
  shipping_state TEXT,
  shipping_district TEXT
);

-- New indexes (customer_name, gst_number)
CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(user_id, name);
CREATE INDEX IF NOT EXISTS idx_customers_gstin ON customers(user_id, gstin);

-- ── Credit / Debit Notes ──────────────────────────────
CREATE TABLE IF NOT EXISTS cdn_notes (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  note_type TEXT NOT NULL CHECK (note_type IN ('credit','debit')),
  note_number TEXT NOT NULL,
  note_date DATE NOT NULL,
  original_invoice TEXT,
  customer_name TEXT NOT NULL,
  gstin TEXT,
  state TEXT,
  reason TEXT,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- What an amendment to this note will need. Captured now, emitted only
  -- once the amendment sections' shape is settled.
  original_invoice_date DATE,
  original_period TEXT,
  original_note_number TEXT,
  original_note_date DATE,
  -- What the note reverses: regular | expwp | expwop | sezwp | sezwop | de.
  -- 'regular' is what every note issued before this meant.
  supply_nature TEXT NOT NULL DEFAULT 'regular',
  original_invoice_id UUID,
  original_invoice_table TEXT,
  differential_65 BOOLEAN NOT NULL DEFAULT FALSE,
  -- A note reversing a reverse-charge invoice is itself a reverse-charge
  -- document; this was written as 'N' for every note until there was
  -- somewhere to record otherwise.
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,
  ecom_gstin TEXT,
  -- (id, user_id) as a key of its own, for cdn_note_items' composite
  -- foreign key: an item can only belong to a note of its own tenant.
  CONSTRAINT cdn_notes_id_user_key UNIQUE (id, user_id)
);

-- Unlike every other transactional table, cdn_notes had no index beyond
-- its primary key — js/cdnotes.js's loadCDNotes() filters by user_id and
-- sorts by note_date on every load, same shape idx_b2b_invoices_date /
-- idx_purchases_date already serve for their own tables.
CREATE INDEX IF NOT EXISTS idx_cdn_notes_date ON cdn_notes(user_id, note_date);
CREATE INDEX IF NOT EXISTS idx_cdn_notes_customer_name ON cdn_notes(user_id, customer_name);

-- ── Product Master ────────────────────────────────────
CREATE TABLE IF NOT EXISTS products (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  hsn_code TEXT,
  type TEXT NOT NULL DEFAULT 'goods' CHECK (type IN ('goods','service')),
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 18,
  default_rate DECIMAL(15,2) DEFAULT 0,
  unit TEXT,
  description TEXT,
  sku TEXT,
  category TEXT,
  warranty TEXT,
  image_url TEXT,
  external_id TEXT,
  source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local','synced')),
  stock DECIMAL(15,3),
  -- ── GST treatment (Phase 2, Module 3) ──
  --    taxable | nil_rated | exempt | non_gst. The three non-taxable
  --    treatments are reported in different columns of GSTR-1 table 8,
  --    so they are three values rather than one flag.
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,
  -- ── Product Master completion (Phase 2, Module 3A) ──
  --    Corrections to synced GST fields, which sync does not write and
  --    therefore cannot overwrite. See migration_product_gst_master.sql.
  gst_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  supply_bundle TEXT NOT NULL DEFAULT 'none',   -- none | composite | mixed
  principal_gst_rate DECIMAL(5,2),              -- composite supplies only
  -- The level this product should be reordered at, from
  -- migration_stock_ledger.sql. NULL means no level was set, which is
  -- every product raised before the ledger existed. Note there is no
  -- track_stock flag: stock IS NULL already carries that meaning and a
  -- second flag would be a second source of truth for one fact.
  reorder_level DECIMAL(15,3),
  -- Whether units of this product are tracked individually, from
  -- migration_stock_serials.sql. FALSE for every existing product on
  -- purpose: defaulting it TRUE would make a product that already holds
  -- stock claim serials nobody has entered.
  serial_tracking BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_user_external ON products(user_id, external_id) WHERE external_id IS NOT NULL;
-- New index (product_name)
CREATE INDEX IF NOT EXISTS idx_products_name ON products(user_id, name);
-- Explicit standalone index for plain user-scoped queries (list/count with
-- no other filter) — the two composite indexes above already have user_id
-- as their leading column so this is largely redundant, but explicit.
CREATE INDEX IF NOT EXISTS idx_products_user_id ON products(user_id);

-- ── Remembered Excel import column mappings ──────────
CREATE TABLE IF NOT EXISTS import_mappings (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  import_type TEXT NOT NULL DEFAULT 'invoice_excel',
  mapping JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (user_id, import_type)
);

-- ── Invoice Line Items (shared by b2b_invoices/b2c_invoices via
--    invoice_type discriminator — no real FK to either, same
--    no-real-FK pattern the source schema already used for b2b_hsn/
--    b2c_hsn) ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS invoice_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  invoice_id UUID NOT NULL,
  invoice_type TEXT NOT NULL CHECK (invoice_type IN ('b2b','b2c')),
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The line carries its own treatment: a product reclassified later
  -- must not change a return already filed.
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,

  -- Cover for this line, in months. The start date is the invoice's own,
  -- so it is not copied here where it could disagree with it.
  warranty_period_months INTEGER,

  -- The line as the buyer was billed it, on an export priced in a foreign
  -- currency (migration_invoice_export_currency.sql). rate / taxable_value /
  -- total_amount above stay in rupees for every reader that expects rupees;
  -- these stay in the invoice's currency. NULL on a domestic line.
  fx_rate NUMERIC(15,2),
  fx_taxable_value NUMERIC(15,2),
  fx_total_amount NUMERIC(15,2),
  CONSTRAINT invoice_items_fx_amounts_nonneg
    CHECK ((fx_rate IS NULL OR fx_rate >= 0)
       AND (fx_taxable_value IS NULL OR fx_taxable_value >= 0)
       AND (fx_total_amount IS NULL OR fx_total_amount >= 0)),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id, invoice_type);
-- New index (hsn_code)
CREATE INDEX IF NOT EXISTS idx_invoice_items_hsn_code ON invoice_items(user_id, hsn_code);

-- ── Defective / old machine taken in part exchange on a sales invoice ──
--
-- From migration_invoice_return_adjustments.sql. What the customer handed
-- over when buying a new machine.
--
-- THIS TABLE CHANGES NO INVOICE TOTAL. Taking an old machine as part
-- payment means the price is not wholly in money, which values the supply
-- under Rule 27 of the CGST Rules (open market value) rather than s.15(1),
-- so deducting the trade-in before GST would understate tax. The invoice
-- therefore charges GST on the full value and these rows record what was
-- received. The treatment is decided in shared/return-adjustment-rules.js
-- and stored per row below, never read from configuration at display time.
--
-- NOT stock_serials and NOT products: a returned machine is usually another
-- brand's, and nothing here may become sellable stock by accident.
-- NOT sales_returns: that is a s.34 credit note for goods we sold.
CREATE TABLE IF NOT EXISTS invoice_return_adjustments (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- (invoice_id, invoice_type) is the reference, as for invoice_items:
  -- the parent is either b2b_invoices or b2c_invoices.
  invoice_id UUID NOT NULL,
  invoice_type TEXT NOT NULL CHECK (invoice_type IN ('b2b','b2c')),

  -- The new machine this return is offset against. SET NULL, not CASCADE:
  -- re-saving an invoice deletes and re-inserts every line, and a CASCADE
  -- would destroy the record of the trade-in on the first edit.
  invoice_item_id UUID REFERENCES invoice_items(id) ON DELETE SET NULL,

  machine_name TEXT NOT NULL,
  brand_model TEXT,
  size_specification TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  condition TEXT NOT NULL
    CHECK (condition IN ('DEFECTIVE','DAMAGED','REPAIR_PENDING')),
  return_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  reason TEXT,
  remarks TEXT,

  -- Which treatment was live when this row was written, kept per row so a
  -- later setting change cannot restate an invoice already filed.
  tax_treatment TEXT NOT NULL DEFAULT 'record_only'
    CHECK (tax_treatment IN ('record_only','net_of_exchange')),
  -- What was actually subtracted before GST. Always 0 under record_only.
  applied_adjustment DECIMAL(15,2) NOT NULL DEFAULT 0,

  CONSTRAINT invoice_return_adjustments_qty_positive
    CHECK (quantity > 0),
  CONSTRAINT invoice_return_adjustments_value_nonneg
    CHECK (return_value >= 0),
  CONSTRAINT invoice_return_adjustments_applied_nonneg
    CHECK (applied_adjustment >= 0),
  CONSTRAINT invoice_return_adjustments_applied_within_value
    CHECK (applied_adjustment <= return_value),
  -- The database itself refuses an unapproved deduction.
  CONSTRAINT invoice_return_adjustments_record_only_deducts_nothing
    CHECK (tax_treatment <> 'record_only' OR applied_adjustment = 0),

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_invoice
  ON invoice_return_adjustments(invoice_id, invoice_type);
CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_user
  ON invoice_return_adjustments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoice_return_adjustments_item
  ON invoice_return_adjustments(invoice_item_id)
  WHERE invoice_item_id IS NOT NULL;

-- ── Business bank accounts (the accounts WE pay suppliers from) ──
--
-- Declared BEFORE payments, which references it.
--
-- Not to be confused with profiles.bank_* , which is the account printed on
-- an invoice so a CUSTOMER can pay US. Those stay where they are.
--
-- user_id is ON DELETE RESTRICT rather than CASCADE: a bank account is part
-- of the record of every payment that names it.
--
-- No column exists here for a password, PIN or OTP, and none may be added.
CREATE TABLE IF NOT EXISTS bank_accounts (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  nickname TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_holder TEXT,
  account_number TEXT NOT NULL,
  ifsc TEXT,
  branch TEXT,
  -- Deactivated, never deleted, so historical payments keep their account.
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bank_accounts_user_active
  ON bank_accounts(user_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_user_nickname
  ON bank_accounts(user_id, lower(btrim(nickname)));

-- ── Payment History (itemized ledger behind
--    b2b_invoices/b2c_invoices/purchases.amount_paid/payment_status) ───
CREATE TABLE IF NOT EXISTS payments (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  invoice_id UUID NOT NULL,
  -- 'purchase_order' is an ADVANCE against an order, not a bill. See
  -- migration_purchase_order_payments.sql.
  invoice_type TEXT NOT NULL,
  CONSTRAINT payments_invoice_type_values
    CHECK (invoice_type IN ('b2b','b2c','purchase','purchase_order')),
  amount DECIMAL(15,2) NOT NULL,
  method TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','upi','bank_transfer','cheque','card','other')),
  payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
  reference_number TEXT,
  note TEXT,
  -- Which of OUR accounts the money moved through. NULL on every payment
  -- recorded before bank accounts existed, and on cash, which does not come
  -- from an account at all. See migration_bank_accounts.sql.
  bank_account_id UUID REFERENCES bank_accounts(id) ON DELETE RESTRICT,
  -- Idempotency. One submission's token, and the position of this payment
  -- within that submission, so a retried request cannot file money twice.
  client_token UUID,
  client_seq SMALLINT,
  -- Cheque tracking. A cheque is a promise, not a receipt: it is recorded
  -- Pending, and only a Cleared cheque counts towards amount_paid. See
  -- migration_cheque_tracking.sql and the two sum sites in routes/payments.js.
  --
  -- All five are NULL on every non-cheque row, and on cheques recorded before
  -- that migration — which the router reads as cleared, so their arithmetic
  -- is unchanged and their history is not invented.
  cheque_number TEXT,
  cheque_date DATE,
  cheque_status TEXT,
  cheque_status_at TIMESTAMPTZ,
  -- Who last moved the status. Deliberately NOT a foreign key: two migrations
  -- assert over the foreign-key graph pointing at users(id), by count and by
  -- delete action, and a 51st edge would perturb gates this has no business
  -- touching.
  cheque_status_by UUID,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  -- Shape rules, each exempting the rows that predate cheque tracking. A
  -- legacy cheque has a NULL cheque_number, so all three are true of it.
  CONSTRAINT payments_cheque_status_values
    CHECK (cheque_status IS NULL OR cheque_status IN ('pending','cleared','bounced')),
  CONSTRAINT payments_cheque_fields_need_cheque
    CHECK (method = 'cheque'
           OR (cheque_number    IS NULL
           AND cheque_date      IS NULL
           AND cheque_status    IS NULL
           AND cheque_status_at IS NULL
           AND cheque_status_by IS NULL)),
  -- A cheque recorded from now on names its number, date, status and the
  -- account it is drawn on. The database holding the API to its own rule.
  CONSTRAINT payments_cheque_complete
    CHECK (cheque_number IS NULL
           OR (cheque_date    IS NOT NULL
           AND cheque_status   IS NOT NULL
           AND bank_account_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id, invoice_type);
-- New index (date)
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(user_id, payment_date);
CREATE INDEX IF NOT EXISTS idx_payments_bank_account ON payments(bank_account_id);
-- Idempotency backstop: one (token, position) per tenant. Partial, because
-- every payment recorded before tokens existed has none.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_user_client_token
  ON payments(user_id, client_token, client_seq)
  WHERE client_token IS NOT NULL;
-- Only the cheques still in the air: what the over-commitment guard reads.
CREATE INDEX IF NOT EXISTS idx_payments_cheque_pending
  ON payments(user_id, cheque_date)
  WHERE cheque_status = 'pending';

-- ── Invoice Series Migration log ──────────────────────
--    Every bulk change of invoice_source: when, by whom, over which
--    range, out of which series and into which.
--
--    Moving an invoice between series changes which range it is reported
--    under in GSTR-1's Documents Issued table. The figures filed do not
--    change, but the document ranges do, and a filed return has to stay
--    explainable afterwards.
CREATE TABLE IF NOT EXISTS invoice_series_migrations (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  -- As typed, not derived from what was found: "4 to 25 matched nothing"
  -- is itself worth recording.
  range_from TEXT NOT NULL,
  range_to TEXT NOT NULL,
  -- Count per source ({"offline": 22}). A map, because one range can span
  -- more than one series and recording only the first would misstate it.
  old_sources JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_source TEXT NOT NULL,
  -- Which documents moved, not just how many — that is what an audit asks.
  invoice_count INTEGER NOT NULL DEFAULT 0,
  invoice_numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_series_migrations_user
  ON invoice_series_migrations(user_id, created_at DESC);

-- ── E-Way Bills (internal transport documents) ────────
--    One record per transport movement, linked to the invoice it ships.
--    Deliberately its own table rather than more columns on the invoice:
--    an invoice can be dispatched more than once (part loads, a vehicle
--    change mid-transit), and the transport details belong to the
--    movement, not the sale. The invoice's own transport_* columns are
--    left untouched.
--
--    ewb_number/ewb_date/valid_until/status are reserved for a future
--    NIC E-Way Bill API integration and are NOT written by this phase —
--    status stays 'not_generated' until a real EWB is obtained, at which
--    point the same row is updated in place rather than replaced.
CREATE TABLE IF NOT EXISTS eway_bills (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- Source invoice. Same (id, type) pair invoice_items and payments use;
  -- number/date are denormalised so the list renders without a join.
  invoice_id UUID NOT NULL,
  invoice_type TEXT NOT NULL CHECK (invoice_type IN ('b2b','b2c')),
  invoice_number TEXT NOT NULL,
  invoice_date DATE,

  -- The only fields the user enters.
  vehicle_number TEXT,
  transporter_name TEXT,
  transport_mode TEXT,
  transport_distance_km DECIMAL(10,2),
  lr_number TEXT,
  lr_date DATE,
  transporter_gstin TEXT,
  vehicle_type TEXT,
  dispatch_from TEXT,
  dispatch_to TEXT,

  -- Reserved for future NIC integration — see note above.
  ewb_number TEXT,
  ewb_date DATE,
  valid_until DATE,
  status TEXT NOT NULL DEFAULT 'not_generated'
    CHECK (status IN ('not_generated','generated','cancelled','expired')),

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_eway_bills_invoice ON eway_bills(user_id, invoice_id, invoice_type);
CREATE INDEX IF NOT EXISTS idx_eway_bills_user ON eway_bills(user_id, created_at);

-- ── Vendor Master ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS vendors (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  state TEXT,
  -- Same vocabulary as customers.gst_category — one list of categories in
  -- the application, not two. NULL reads as 'regular', which is what every
  -- row written before this column existed already meant.
  gst_category TEXT,
  district TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vendors_name ON vendors(user_id, name);
CREATE INDEX IF NOT EXISTS idx_vendors_gstin ON vendors(user_id, gstin);

-- ── Purchase Orders (header) ──────────────────────────
-- A pre-document: it commits to buying, moves no stock, and is numbered
-- from the document book (documents.js), unlike purchases which are typed.
CREATE TABLE IF NOT EXISTS purchase_orders (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'purchase_order',
  status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT','SENT','CONFIRMED','PARTIALLY_RECEIVED','FULLY_RECEIVED','CANCELLED','CLOSED')),
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT NOT NULL,
  vendor_gstin TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  gst_category TEXT NOT NULL DEFAULT 'regular',
  purchase_representative TEXT,
  logistics_mode TEXT,
  logistics_notes TEXT,
  payment_terms TEXT,
  expected_delivery_date DATE,
  delivery_address TEXT,
  delivery_state TEXT,
  delivery_district TEXT,
  supply_type TEXT NOT NULL DEFAULT 'intrastate'
    CHECK (supply_type IN ('intrastate','interstate')),
  taxable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The ADVANCE paid against this order, recomputed from the payments
  -- ledger by routes/payments.js and never written by hand. Independent of
  -- .status above, which is the fulfilment lifecycle: an order can be
  -- FULLY_RECEIVED and unpaid, or DRAFT and paid up front.
  --
  -- An advance stays here. It is not carried into the purchase bill that
  -- /purchase-orders/:id/receive creates, because one order can be
  -- received in parts and so produce several bills. See
  -- migration_purchase_order_payments.sql.
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  terms TEXT,
  notes TEXT,
  cancelled_at TIMESTAMPTZ,
  cancelled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT purchase_orders_payment_status_values
    CHECK (payment_status IN ('unpaid', 'partial', 'paid'))
);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_user_date ON purchase_orders (user_id, document_date DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_user_status ON purchase_orders (user_id, status);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_vendor ON purchase_orders (user_id, vendor_id);
-- One number per tenant per series, case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_orders_user_series_number
  ON purchase_orders (user_id, document_series, upper(document_number));

-- ── Purchase Order line items ─────────────────────────
-- received_quantity is kept in step with receipts by routes/purchases.js;
-- the CHECK is what makes over-receipt impossible rather than merely
-- discouraged.
CREATE TABLE IF NOT EXISTS purchase_order_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  purchase_order_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL CHECK (quantity > 0),
  received_quantity DECIMAL(15,3) NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT purchase_order_items_no_over_receipt_check CHECK (received_quantity <= quantity)
);

CREATE INDEX IF NOT EXISTS idx_purchase_order_items_parent
  ON purchase_order_items (purchase_order_id, sort_order);

-- ── Purchases (header) ────────────────────────────────
CREATE TABLE IF NOT EXISTS purchases (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT NOT NULL,
  vendor_gstin TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  -- Same vocabulary as customers.gst_category — one list of categories in
  -- the application, not two. NULL reads as 'regular', which is what every
  -- row written before this column existed already meant.
  gst_category TEXT,
  district TEXT,
  purchase_number TEXT NOT NULL,
  purchase_date DATE NOT NULL,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  -- Transport charge, from migration_purchase_transport_charge.sql. An optional
  -- freight charge the VENDOR billed, at the rate the vendor's own document
  -- states -- which is why the rate is stored here and derived on a tax
  -- invoice: there this business sets the rate, here the vendor already did.
  -- NULL means no freight was billed; 0 means it was billed and was free.
  -- The CGST/SGST/IGST split lives in the igst/cgst/sgst columns above,
  -- decided by supply_type exactly as every line's split is.
  transport_charge NUMERIC(14,2),
  transport_gst_rate NUMERIC(5,2),
  transport_gst_amount NUMERIC(14,2),
  CONSTRAINT purchases_transport_charge_nonneg
    CHECK (transport_charge IS NULL OR transport_charge >= 0),
  CONSTRAINT purchases_transport_gst_rate_range
    CHECK (transport_gst_rate IS NULL OR (transport_gst_rate >= 0 AND transport_gst_rate <= 100)),
  CONSTRAINT purchases_transport_gst_nonneg
    CHECK (transport_gst_amount IS NULL OR transport_gst_amount >= 0),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','partial','paid')),
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The order this purchase received goods against, from
  -- migration_purchase_orders.sql. SET NULL rather than CASCADE:
  -- cancelling an order must never delete a purchase that really
  -- happened, and the purchase's own stock movement stays valid whatever
  -- becomes of the order. NULL is an ordinary purchase, typed directly.
  purchase_order_id UUID REFERENCES purchase_orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_number_active ON purchases(user_id, purchase_number);
CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(user_id, purchase_date);
CREATE INDEX IF NOT EXISTS idx_purchases_vendor_name ON purchases(user_id, vendor_name);
-- Partial: an ordinary purchase has no order and never appears here.
CREATE INDEX IF NOT EXISTS idx_purchases_purchase_order
  ON purchases (purchase_order_id) WHERE purchase_order_id IS NOT NULL;

-- ── Purchase Line Items ────────────────────────────────
CREATE TABLE IF NOT EXISTS purchase_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  purchase_id UUID NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The line carries its own treatment: a product reclassified later
  -- must not change a return already filed.
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  -- The order LINE this line received against, from
  -- migration_purchase_order_line_link.sql. SET NULL for the same reason
  -- as purchases.purchase_order_id, and more sharply: purchase_order_items
  -- cascades from purchase_orders, so a CASCADE here would mean deleting
  -- an order deletes the lines of purchases made against it. NULL means
  -- this line was not received against a known order line, which is the
  -- truth for every purchase raised before the column existed.
  purchase_order_item_id UUID REFERENCES purchase_order_items(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items(purchase_id);
-- Partial too: the reversal path looks lines up by this column, and only
-- linked rows are of any use to it.
CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase_order_item
  ON purchase_items (purchase_order_item_id)
  WHERE purchase_order_item_id IS NOT NULL;

-- ── Purchase Returns (header) ─────────────────────────
CREATE TABLE IF NOT EXISTS purchase_returns (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT NOT NULL,
  vendor_gstin TEXT,
  state TEXT,
  return_number TEXT NOT NULL,
  return_date DATE NOT NULL,
  original_purchase_id UUID,
  original_purchase_number TEXT,
  reason TEXT,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_returns_number_active ON purchase_returns(user_id, return_number);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_date ON purchase_returns(user_id, return_date);

-- ── Purchase Return Line Items ─────────────────────────
CREATE TABLE IF NOT EXISTS purchase_return_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  return_id UUID NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The line carries its own treatment: a product reclassified later
  -- must not change a return already filed.
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_purchase_return_items_return ON purchase_return_items(return_id);

-- ══ Purchase Orders and the Stock ledger ══
-- These arrived as migrations after the first consolidation of this file and
-- were, for a time, missing from it: a database built from schema.sql alone
-- had neither, while the application required both. Declared here so this
-- file is once again the complete current baseline.
--
-- Order below is fixed by the foreign keys, not by preference:
--   stock_locations before stock_balances and stock_movements.location_id
--   stock_serials   before stock_movements.serial_id
--
-- The purchase_orders pair moved up to sit beside vendors and before
-- purchases, because purchases and purchase_items each carry a column
-- pointing at them, and a column belongs with its own table.


-- ── Stock locations ───────────────────────────────────
-- A tenant may have none; stock then has no location and the columns
-- referencing this table stay NULL.
CREATE TABLE IF NOT EXISTS stock_locations (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  code TEXT,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_locations_user ON stock_locations (user_id, active, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_locations_one_default
  ON stock_locations (user_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_locations_user_code
  ON stock_locations (user_id, lower(code)) WHERE code IS NOT NULL;

-- ── Stock balances, per product per location ──────────
CREATE TABLE IF NOT EXISTS stock_balances (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_balances_user_location ON stock_balances (user_id, location_id);
CREATE INDEX IF NOT EXISTS idx_stock_balances_user_product ON stock_balances (user_id, product_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_balances_user_product_location
  ON stock_balances (user_id, product_id, location_id);

-- ── Serialised units ──────────────────────────────────
-- One row per physical unit. status covers the supplier- and customer-return
-- states added by later migrations; the source/sold/returned column triples
-- name the DOCUMENT a unit came from or went out on, always by its stable
-- header id - never a line id, because line rows are replaced on every save.
CREATE TABLE IF NOT EXISTS stock_serials (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  serial_no TEXT NOT NULL CHECK (btrim(serial_no) <> ''),
  -- IN_USE (Phase 2): the unit left the shelf into the company's own
  -- hands and is recorded in the Asset Register. Not sellable - and it
  -- must never be counted as on-the-shelf by reconcileSerials, because
  -- the CONSUMPTION movement already took it out of the balance.
  status TEXT NOT NULL DEFAULT 'AVAILABLE'
    CHECK (status IN ('AVAILABLE','SOLD','RETURNED','RETURNED_TO_SUPPLIER','DAMAGED','SCRAPPED','IN_USE')),
  location_id UUID REFERENCES stock_locations(id) ON DELETE SET NULL,
  source_type TEXT,
  source_id UUID,
  purchase_order_item_id UUID REFERENCES purchase_order_items(id) ON DELETE SET NULL,
  sold_source_type TEXT,
  sold_source_id UUID,
  notes TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  supplier_return_type TEXT,
  supplier_return_id UUID,
  returned_source_type TEXT,
  returned_source_id UUID
);

CREATE INDEX IF NOT EXISTS idx_stock_serials_user_product_status
  ON stock_serials (user_id, product_id, status);
CREATE INDEX IF NOT EXISTS idx_stock_serials_location
  ON stock_serials (user_id, location_id, status) WHERE location_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_serials_source
  ON stock_serials (user_id, source_type, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_serials_sold_source
  ON stock_serials (user_id, sold_source_type, sold_source_id) WHERE sold_source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_serials_supplier_return
  ON stock_serials (user_id, supplier_return_type, supplier_return_id) WHERE supplier_return_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_serials_returned_source
  ON stock_serials (user_id, returned_source_type, returned_source_id) WHERE returned_source_id IS NOT NULL;
-- One serial per tenant, compared without case or surrounding space.
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_serials_user_serial
  ON stock_serials (user_id, upper(btrim(serial_no)));

-- ── The stock ledger ──────────────────────────────────
-- Append-only. Every movement records what moved, which way, how much, the
-- balance it produced, and the document behind it. movement_type carries the
-- full set including the transfer pair; the transfer shape CHECK is what
-- keeps a transfer from being recorded with only one end.
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  movement_type TEXT NOT NULL
    CHECK (movement_type IN (
      'OPENING',
      'PURCHASE','PURCHASE_RETURN',
      'SALE','SALES_RETURN',
      'ADJUSTMENT_IN','ADJUSTMENT_OUT',
      'DAMAGE','SCRAP','CONSUMPTION','SAMPLE','FREE_ISSUE',
      'TRANSFER_IN','TRANSFER_OUT')),
  direction TEXT NOT NULL CHECK (direction IN ('IN','OUT')),
  quantity DECIMAL(15,3) NOT NULL CHECK (quantity > 0),
  unit TEXT,
  rate DECIMAL(15,2),
  balance_after DECIMAL(15,3) NOT NULL,
  source_type TEXT,
  source_id UUID,
  source_item_id UUID,
  reason TEXT,
  notes TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  location_id UUID REFERENCES stock_locations(id) ON DELETE RESTRICT,
  to_location_id UUID REFERENCES stock_locations(id) ON DELETE RESTRICT,
  transfer_id UUID,
  serial_id UUID REFERENCES stock_serials(id) ON DELETE SET NULL,
  CONSTRAINT stock_movements_transfer_shape_check CHECK (
    ((movement_type IN ('TRANSFER_IN','TRANSFER_OUT'))
       AND to_location_id IS NOT NULL AND transfer_id IS NOT NULL)
    OR
    ((movement_type NOT IN ('TRANSFER_IN','TRANSFER_OUT'))
       AND to_location_id IS NULL AND transfer_id IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_user_created ON stock_movements (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_user_product_created
  ON stock_movements (user_id, product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_user_type ON stock_movements (user_id, movement_type);
CREATE INDEX IF NOT EXISTS idx_stock_movements_source ON stock_movements (user_id, source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_user_location
  ON stock_movements (user_id, location_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_serial
  ON stock_movements (serial_id, created_at) WHERE serial_id IS NOT NULL;
-- One transfer reference produces one pair of movements, never two.
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_transfer_half
  ON stock_movements (transfer_id, movement_type) WHERE transfer_id IS NOT NULL;

-- ── Purchase Credit / Debit Notes (header) ────────────────
-- A FINANCIAL adjustment against a completed purchase - a rate difference,
-- a shortfall, a discount agreed after the bill. Deliberately NOT a
-- Purchase Return: a return moves goods and stock, this moves money only.
-- Nothing on the purchase side of the app reads these rows to change stock.
CREATE TABLE IF NOT EXISTS purchase_notes (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  note_type TEXT NOT NULL CHECK (note_type IN ('credit','debit')),
  note_number TEXT NOT NULL,
  note_date DATE NOT NULL,
  original_purchase_id UUID REFERENCES purchases(id) ON DELETE SET NULL,
  original_purchase_number TEXT,
  original_purchase_date DATE,
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT NOT NULL,
  vendor_gstin TEXT,
  state TEXT,
  reason TEXT,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  cess_amount DECIMAL(15,2) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT purchase_notes_id_user_key UNIQUE (id, user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_notes_number ON purchase_notes (user_id, note_number);
CREATE INDEX IF NOT EXISTS idx_purchase_notes_date ON purchase_notes (user_id, note_date);
CREATE INDEX IF NOT EXISTS idx_purchase_notes_source ON purchase_notes (original_purchase_id);

-- ── Purchase Credit / Debit Note items ────────────────────
-- A snapshot of the purchase lines the note was raised against, taken when
-- the note is saved. Not a reference to purchase_items, whose rows are
-- replaced whenever a purchase is saved, and never the Product Master.
CREATE TABLE IF NOT EXISTS purchase_note_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  note_id UUID NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3),
  rate DECIMAL(15,2),
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT purchase_note_items_note_fk FOREIGN KEY (note_id, user_id)
    REFERENCES purchase_notes (id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_purchase_note_items_note ON purchase_note_items (note_id, sort_order);

-- ── Expense Categories ────────────────────────────────
CREATE TABLE IF NOT EXISTS expense_categories (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_expense_categories_name ON expense_categories(user_id, name);

-- ── Expenses ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS expenses (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  category_id UUID REFERENCES expense_categories(id) ON DELETE SET NULL,
  category_name TEXT,
  expense_date DATE NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash','upi','bank_transfer','cheque','card','other')),
  payee TEXT,
  description TEXT,
  -- The longer optional remark. Description is the one-line "what this
  -- was" shown in the Expense History row; notes is not shown there.
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(user_id, expense_date);
CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(user_id, category_id);

-- ── Sales Returns (header) — always created from an existing B2B/B2C
--    invoice (original_invoice_id/type NOT NULL); b2b_invoices/
--    b2c_invoices themselves are never written to by this module ──
CREATE TABLE IF NOT EXISTS sales_returns (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  original_invoice_id UUID NOT NULL,
  original_invoice_type TEXT NOT NULL CHECK (original_invoice_type IN ('b2b','b2c')),
  original_invoice_number TEXT,
  customer_name TEXT NOT NULL,
  customer_gstin TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,
  return_number TEXT NOT NULL,
  return_date DATE NOT NULL,
  reason TEXT,
  taxable_amount DECIMAL(15,2) NOT NULL,
  gst_percentage DECIMAL(5,2) NOT NULL,
  gst_amount DECIMAL(15,2) NOT NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  supply_type TEXT NOT NULL CHECK (supply_type IN ('intrastate','interstate')),
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_returns_number_active ON sales_returns(user_id, return_number);
CREATE INDEX IF NOT EXISTS idx_sales_returns_date ON sales_returns(user_id, return_date);
CREATE INDEX IF NOT EXISTS idx_sales_returns_customer_name ON sales_returns(user_id, customer_name);
CREATE INDEX IF NOT EXISTS idx_sales_returns_original_invoice ON sales_returns(original_invoice_id, original_invoice_type);

-- ── Sales Return Line Items ────────────────────────────
CREATE TABLE IF NOT EXISTS sales_return_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  return_id UUID NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) DEFAULT 0,
  cgst DECIMAL(15,2) DEFAULT 0,
  sgst DECIMAL(15,2) DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- The line carries its own treatment: a product reclassified later
  -- must not change a return already filed.
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sales_return_items_return ON sales_return_items(return_id);

-- ── Credit / Debit Note Items ──────────────────────────
-- Which products a note applies to: a snapshot of the invoice lines it was
-- raised against, taken when the note is saved. The note keeps the money;
-- these rows only name what it is for. See migration_cdn_note_items.sql.
CREATE TABLE IF NOT EXISTS cdn_note_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  note_id UUID NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3),
  rate DECIMAL(15,2),
  taxable_value DECIMAL(15,2),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT cdn_note_items_note_fk FOREIGN KEY (note_id, user_id)
    REFERENCES cdn_notes (id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cdn_note_items_note ON cdn_note_items (note_id, sort_order);

-- ── updated_at trigger, applied to every table with that column ──
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ── Vouchers and self invoices (Phase 2, Module 4B-impl) ──
--    Four GST documents that are not sales invoices, each in its own
--    domain table. See db/migration_vouchers.sql for why they are not
--    one shared table.
-- ── Unregistered supplier master ────────────
-- A self invoice is raised on a supply RECEIVED from someone who is not
-- registered, so the counterparty is not a customer and does not belong
-- in the customer master. They have no GSTIN by definition — that is
-- what makes the self invoice necessary — so they are identified by name,
-- address, state and optionally a PAN.
CREATE TABLE IF NOT EXISTS unregistered_suppliers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  -- Present only where the supplier is registered but the supply is
  -- still under reverse charge (a GTA, for instance). Blank is the
  -- ordinary case and is why the document exists.
  gstin TEXT,
  pan TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  state TEXT,
  -- Which notified category of reverse-charge supply this supplier
  -- makes. Free text: the notified list changes, and a CHECK constraint
  -- is a poor way to track a notification.
  rcm_category TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_unreg_suppliers_user ON unregistered_suppliers(user_id, name);

-- ── Self Invoice (Table 13 row 2, GSTR-3B 3.1(d)) ──
-- Raised by the recipient on itself for an inward supply under reverse
-- charge. It is not an outward supply and appears in no GSTR-1 supply
-- table; the liability it creates is declared in GSTR-3B.
CREATE TABLE IF NOT EXISTS self_invoices (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  -- The numbering book, from the registry's `series` field.
  document_series TEXT NOT NULL DEFAULT 'self_invoice',
  -- issued | cancelled. Cancellation is what Table 13's own `cancel`
  -- column counts, which is why it is a status rather than a delete.
  status TEXT NOT NULL DEFAULT 'issued',
  supplier_id UUID REFERENCES unregistered_suppliers(id) ON DELETE SET NULL,
  supplier_name TEXT NOT NULL,
  supplier_gstin TEXT,
  supplier_state TEXT,
  place_of_supply TEXT,
  description TEXT,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── Receipt Voucher (Table 13 row 6, GSTR-1 11A) ──
-- An advance received against a supply not yet made. Taxed on receipt;
-- the turnover arrives later with the invoice, which is why this does
-- NOT count toward turnover — counting both would count the supply twice.
CREATE TABLE IF NOT EXISTS receipt_vouchers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'receipt_voucher',
  status TEXT NOT NULL DEFAULT 'issued',
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  party_name TEXT NOT NULL,
  party_gstin TEXT,
  place_of_supply TEXT NOT NULL,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  description TEXT,
  advance_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- How much of this advance has since been adjusted against invoices.
  -- The Advance module (11A / 11B) will maintain it; nothing writes it
  -- yet, and a refund voucher reads it to refuse refunding more than is
  -- left.
  adjusted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  notes TEXT,

  -- How the money arrived and what it was received against, from
  -- migration_receipt_voucher_payment.sql. The method vocabulary is the
  -- payments ledger's own six, so one set of words describes money received
  -- whichever door it came in by. proforma_invoice_id carries no foreign key
  -- on purpose: a receipt records money that genuinely changed hands and must
  -- outlive the quotation it was taken against - the save route proves the
  -- quotation belongs to the same business instead. The balance is derived
  -- from that quotation's total and the receipts against it, never stored.
  payment_method TEXT,
  reference_number TEXT,
  proforma_invoice_id UUID,
  CONSTRAINT receipt_vouchers_payment_method_known
    CHECK (payment_method IS NULL OR payment_method IN ('cash','upi','bank_transfer','cheque','card','other')),

  -- The order the advance was received against, and how it is taxed, from
  -- migration_receipt_voucher_order.sql.
  --
  -- supply_nature is the one that matters: Section 31(3)(d) requires a
  -- receipt voucher for every advance, but Notification 66/2017-Central Tax
  -- relieved every registered person other than a composition taxpayer from
  -- paying tax on an advance for a supply of GOODS - tax is due when the
  -- invoice is issued. For services tax is due on receipt (Section 13(2)).
  -- Until this column existed nothing on the voucher said which case it was.
  -- NULL means nobody recorded it, and such a voucher keeps exactly the GST
  -- it was issued with.
  --
  -- The order columns carry the order for a receipt with no quotation behind
  -- it. The taxable value (order_amount + packing_charge), the order's GST
  -- amount and its total are DERIVED wherever they are shown, never stored,
  -- for the reason the balance is not stored: a figure that can be computed
  -- from stored ones must not be able to disagree with them.
  supply_nature TEXT,
  party_address TEXT,
  payment_date DATE,
  order_quantity NUMERIC(14,3),
  order_rate NUMERIC(14,2),
  order_amount NUMERIC(14,2),
  packing_charge NUMERIC(14,2),
  order_gst_rate NUMERIC(5,2),
  CONSTRAINT receipt_vouchers_supply_nature_known
    CHECK (supply_nature IS NULL OR supply_nature IN ('goods','services')),
  CONSTRAINT receipt_vouchers_order_amount_nonneg
    CHECK (order_amount IS NULL OR order_amount >= 0),
  CONSTRAINT receipt_vouchers_packing_charge_nonneg
    CHECK (packing_charge IS NULL OR packing_charge >= 0),
  CONSTRAINT receipt_vouchers_order_rate_nonneg
    CHECK (order_rate IS NULL OR order_rate >= 0),
  CONSTRAINT receipt_vouchers_order_quantity_nonneg
    CHECK (order_quantity IS NULL OR order_quantity >= 0),
  CONSTRAINT receipt_vouchers_order_gst_rate_range
    CHECK (order_gst_rate IS NULL OR (order_gst_rate >= 0 AND order_gst_rate <= 100)),

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── Payment Voucher (Table 13 row 7 only) ──
-- Records paying a supplier under reverse charge. The liability was
-- already created by the self invoice, so this creates none — treating
-- it as a second liability would double-count the same tax.
-- ── Receipt voucher line items ──────────────────────────
-- What a manually entered advance was received against. A voucher raised
-- from a proforma stores none of these and reads the quotation's items
-- instead, so a corrected quotation and the receipt drawn from it cannot
-- disagree. See db/migrations/migration_receipt_voucher_items.sql.
CREATE TABLE IF NOT EXISTS receipt_voucher_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  -- NO ACTION, not RESTRICT: identical refusal for a non-deferrable
  -- constraint, and it keeps migration_cascade_protection.sql's "exactly
  -- 49 RESTRICT foreign keys to users(id)" assertion true.
  user_id UUID NOT NULL REFERENCES users(id),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  receipt_voucher_id UUID NOT NULL REFERENCES receipt_vouchers(id) ON DELETE CASCADE,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity NUMERIC(14,3),
  rate NUMERIC(14,2),
  -- Stored, not derived: a line may be a lump sum with no quantity, where
  -- quantity x rate would be 0.
  taxable_value NUMERIC(14,2),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT receipt_voucher_items_nonneg_check
    CHECK ((quantity IS NULL OR quantity >= 0)
       AND (rate IS NULL OR rate >= 0)
       AND (taxable_value IS NULL OR taxable_value >= 0))
);
CREATE INDEX IF NOT EXISTS idx_receipt_voucher_items_voucher
  ON receipt_voucher_items (receipt_voucher_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_receipt_voucher_items_user
  ON receipt_voucher_items (user_id);

CREATE TABLE IF NOT EXISTS payment_vouchers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'payment_voucher',
  status TEXT NOT NULL DEFAULT 'issued',
  supplier_id UUID REFERENCES unregistered_suppliers(id) ON DELETE SET NULL,
  supplier_name TEXT NOT NULL,
  supplier_gstin TEXT,
  -- The self invoice this payment settles, so the two can be reconciled.
  self_invoice_id UUID REFERENCES self_invoices(id) ON DELETE SET NULL,
  original_document_number TEXT,
  original_document_date DATE,
  description TEXT,
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  payment_mode TEXT,
  reference_number TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── Refund Voucher (Table 13 row 8, GSTR-1 11B) ──
-- Issued when an advance is returned without a supply being made, so it
-- reverses the liability the receipt voucher created. Kept separate from
-- a credit note, which reverses an invoice for a supply that WAS made.
CREATE TABLE IF NOT EXISTS refund_vouchers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'refund_voucher',
  status TEXT NOT NULL DEFAULT 'issued',
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  party_name TEXT NOT NULL,
  party_gstin TEXT,
  place_of_supply TEXT NOT NULL,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  -- The receipt voucher whose advance is being returned. Required: a
  -- refund voucher with no advance behind it reverses nothing.
  receipt_voucher_id UUID REFERENCES receipt_vouchers(id) ON DELETE RESTRICT,
  original_document_number TEXT,
  original_document_date DATE,
  reason TEXT,
  refund_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- One numbering book per document type, and a number unique within it.
-- Scoped to the series for the same reason invoice numbers are scoped to
-- their source: two books may legitimately both hold a 5.
CREATE UNIQUE INDEX IF NOT EXISTS idx_self_invoices_number
  ON self_invoices(user_id, document_series, document_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_vouchers_number
  ON receipt_vouchers(user_id, document_series, document_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_vouchers_number
  ON payment_vouchers(user_id, document_series, document_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_vouchers_number
  ON refund_vouchers(user_id, document_series, document_number);

-- Table 13 and every report reads these by period.
CREATE INDEX IF NOT EXISTS idx_self_invoices_date ON self_invoices(user_id, document_date);
CREATE INDEX IF NOT EXISTS idx_receipt_vouchers_date ON receipt_vouchers(user_id, document_date);
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_date ON payment_vouchers(user_id, document_date);
CREATE INDEX IF NOT EXISTS idx_refund_vouchers_date ON refund_vouchers(user_id, document_date);


-- Numbering counters and formats for document types, kept apart from the
-- invoice ones so nothing about invoice numbering changes.
--   profiles.document_series_sequences JSONB DEFAULT '{}'
--   profiles.document_series_formats   JSONB DEFAULT '{}'

-- ── Audit trail ─────────────────────────────
-- Who created, changed or cancelled which document, and when. One table
-- across the four document types because an audit trail IS a log rather
-- than a domain record — it holds no business data, only a reference to
-- where the business data lives.
CREATE TABLE IF NOT EXISTS document_audit_log (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  document_type TEXT NOT NULL,        -- registry key
  document_table TEXT NOT NULL,       -- the domain table the row lives in
  document_id UUID NOT NULL,
  document_number TEXT,
  action TEXT NOT NULL,               -- created | updated | cancelled | deleted
  changes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_document_audit_user ON document_audit_log(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_audit_doc ON document_audit_log(document_table, document_id);


-- ══ Delivery challans, revised invoices, job workers (Module 4C) ══
-- Mirrors db/migration_challans.sql. See there for why the four
-- challan variants share one table.
-- ── Job worker master ───────────────────────────────────────
-- A job worker is not a customer: nothing is sold to them, and putting
-- them in `customers` would surface them in invoice pickers, the customer
-- ledger and B2B party lists. They do share most identifying fields
-- though, so where a job worker is also a customer, `customer_id` records
-- that rather than copying the row.
CREATE TABLE IF NOT EXISTS job_workers (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  -- A job worker may be unregistered; Rule 45 still allows the challan,
  -- and the address then identifies the place instead of the GSTIN.
  is_registered BOOLEAN NOT NULL DEFAULT FALSE,
  address TEXT,
  city TEXT,
  state TEXT,
  district TEXT,
  state_code TEXT,
  pincode TEXT,
  phone TEXT,
  email TEXT,
  nature_of_work TEXT,
  -- Set when this job worker is the same legal person as a customer.
  -- The relationship is recorded; the data is not duplicated.
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_job_workers_user ON job_workers(user_id, name);

-- ── Delivery challans ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS delivery_challans (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  -- The registry key: 'dc_job_work' | 'dc_approval' | 'dc_liquid_gas' |
  -- 'dc_other'. Table 13 counts a row only for its own type, so the
  -- exporter never needs to know what the variants are called.
  document_type TEXT NOT NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  -- Which numbering book the challan was drawn from. Each variant has its
  -- own, so that four Table 13 rows cannot report overlapping ranges. The
  -- server stamps it from the registry; there is deliberately no default.
  document_series TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued',

  -- Who the goods go to. A job-work challan names a job worker; the other
  -- three name a customer or a free-text party. Both are optional at the
  -- database level because which one applies depends on the variant, and
  -- that rule lives in the registry, not here.
  job_worker_id UUID REFERENCES job_workers(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  party_name TEXT NOT NULL,
  party_gstin TEXT,

  -- Rule 55 requires the place of dispatch and the place of delivery.
  from_address TEXT,
  from_state TEXT,
  from_district TEXT,
  to_address TEXT,
  to_state TEXT,
  to_district TEXT,
  place_of_supply TEXT,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',

  purpose TEXT,
  reason TEXT,

  -- Rule 55(1)(a): for liquid gas the quantity is not known when the
  -- goods leave, so the challan records what was dispatched and the
  -- invoice follows once the delivered quantity is known.
  quantity_known_at_dispatch BOOLEAN NOT NULL DEFAULT TRUE,
  -- Rule 55(1)(c) / Section 31(7): goods sent on approval must be
  -- invoiced by the earlier of acceptance or six months.
  approval_due_date DATE,
  -- Rule 45: inputs must come back within one year, capital goods three.
  expected_return_date DATE,
  returned_on DATE,

  transporter_name TEXT,
  transporter_id TEXT,
  vehicle_number TEXT,
  transport_mode TEXT,
  transport_distance DECIMAL(10,2),
  lr_number TEXT,
  eway_bill_id UUID,
  eway_bill_number TEXT,

  -- Rule 55(1) requires the taxable value even though no tax is charged.
  -- These are declared values for the movement, NOT a supply: nothing
  -- here reaches B2B, B2CS, B2CL, the HSN summary or any liability.
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,

  notes TEXT,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
-- Uniqueness is per numbering book, so JW-00001 and LG-00001 can both
-- exist: they are numbers in different books, not the same number twice.
-- The index spans the table because the books share it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_challans_number
  ON delivery_challans(user_id, document_series, document_number);
CREATE INDEX IF NOT EXISTS idx_delivery_challans_date
  ON delivery_challans(user_id, document_date);
CREATE INDEX IF NOT EXISTS idx_delivery_challans_type
  ON delivery_challans(user_id, document_type, document_date);

CREATE TABLE IF NOT EXISTS delivery_challan_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  challan_id UUID REFERENCES delivery_challans(id) ON DELETE CASCADE NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  -- Liquid gas: quantity actually delivered, filled in later.
  delivered_quantity DECIMAL(15,3),
  returned_quantity DECIMAL(15,3) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_delivery_challan_items_challan
  ON delivery_challan_items(challan_id, sort_order);

-- ── Revised invoices ────────────────────────────────────────
-- Rule 53(1): issued against invoices already raised between the
-- effective date of registration and the date the certificate was
-- granted. It is its own document with its own series — not a new sale,
-- and not an edit of the original.
CREATE TABLE IF NOT EXISTS revised_invoices (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'revised_invoice',
  status TEXT NOT NULL DEFAULT 'issued',

  -- What is being revised. The number and date are kept as written even
  -- when the original row is not in this system, because a revised
  -- invoice may point at an invoice raised before the software was used.
  original_invoice_number TEXT NOT NULL,
  original_invoice_date DATE NOT NULL,
  original_invoice_id UUID,
  original_invoice_table TEXT,
  -- The return period the original was reported in, as the amendment
  -- sections need it ("072026").
  original_period TEXT,

  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  party_name TEXT NOT NULL,
  party_gstin TEXT,
  place_of_supply TEXT NOT NULL,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  -- Kept per document so a customer reclassified later cannot change a
  -- return already filed — same rule the invoice lines follow.
  gst_category TEXT,
  inv_typ TEXT NOT NULL DEFAULT 'R',
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,

  taxable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,

  reason TEXT,
  notes TEXT,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_revised_invoices_number
  ON revised_invoices(user_id, document_series, document_number);
CREATE INDEX IF NOT EXISTS idx_revised_invoices_date
  ON revised_invoices(user_id, document_date);

CREATE TABLE IF NOT EXISTS revised_invoice_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  revised_invoice_id UUID REFERENCES revised_invoices(id) ON DELETE CASCADE NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess_rate DECIMAL(6,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_revised_invoice_items_doc
  ON revised_invoice_items(revised_invoice_id, sort_order);


-- ══ Advances and bill of supply (Batch 5) ══
-- Mirrors db/migration_exports_advances.sql.
-- ── Module 7: advance adjustments (GSTR-1 Table 11B, `txpd`) ─
-- Table 11A reports advances received in the period; 11B reports advances
-- ADJUSTED against invoices in the period. The receipt voucher already
-- carries a running adjusted_amount, but a running total has no date, and
-- 11B is a question about a period. So each adjustment is its own dated
-- row and the running total stays as a convenience.
CREATE TABLE IF NOT EXISTS advance_adjustments (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  -- Which employee raised this. NULL on a row created before employee
  -- logins existed: it has no author to name, and stamping one would be
  -- inventing a fact about a historical document.
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  receipt_voucher_id UUID REFERENCES receipt_vouchers(id) ON DELETE CASCADE NOT NULL,
  -- Which invoice the advance was applied to. Kept as text as well as an
  -- id because the invoice may be edited or removed later and the
  -- adjustment still has to say what it was applied to.
  invoice_id UUID,
  invoice_table TEXT,
  invoice_number TEXT,
  invoice_date DATE,
  -- The date that decides which return this adjustment falls in.
  adjusted_on DATE NOT NULL,
  -- Copied from the receipt voucher at the time of adjustment, so a
  -- voucher corrected later cannot change a return already filed — the
  -- same rule the invoice lines follow.
  place_of_supply TEXT NOT NULL,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  adjusted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_advance_adjustments_date
  ON advance_adjustments(user_id, adjusted_on);
CREATE INDEX IF NOT EXISTS idx_advance_adjustments_voucher
  ON advance_adjustments(receipt_voucher_id);

-- ── Module 9: bill of supply (GSTR-1 Table 8, `nil`) ────────
-- Issued INSTEAD of a tax invoice by a composition dealer or a supplier
-- of exempt goods. No tax is charged, so there is no tax column here —
-- the value is the supply. It shares Table 13 row 1 with tax invoices
-- because that table reports numbering series, not tax status.
CREATE TABLE IF NOT EXISTS bill_of_supply (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued',
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  party_name TEXT NOT NULL,
  party_gstin TEXT,
  place_of_supply TEXT,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  -- Which of the three the supply is, because Table 8 splits them:
  -- 'exempted' | 'nil_rated' | 'non_gst'
  supply_nature TEXT NOT NULL DEFAULT 'exempted',
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  reason TEXT,
  notes TEXT,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_of_supply_number
  ON bill_of_supply(user_id, document_series, document_number);
CREATE INDEX IF NOT EXISTS idx_bill_of_supply_date
  ON bill_of_supply(user_id, document_date);

CREATE TABLE IF NOT EXISTS bill_of_supply_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  bill_of_supply_id UUID REFERENCES bill_of_supply(id) ON DELETE CASCADE NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_treatment TEXT NOT NULL DEFAULT 'exempted',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bill_of_supply_items_doc
  ON bill_of_supply_items(bill_of_supply_id, sort_order);


-- ══ Amendments to already-filed returns (Batch 7) ══
-- Mirrors db/migration_amendments.sql. An amendment is a record of
-- its own, never an edit of the document it amends.
CREATE TABLE IF NOT EXISTS gst_amendments (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- Which GSTR-1 section this amends: 'b2b' | 'b2cl' | 'b2cs' | 'cdnr'
  -- | 'cdnur' | 'at' | 'txpd'. Named rather than inferred, because the
  -- same original document can be amended in more than one way.
  section TEXT NOT NULL,
  -- The return period being amended ("062026") and the one it is being
  -- amended IN. Both are needed: the amendment appears in the second and
  -- refers to the first.
  original_period TEXT NOT NULL,
  amendment_period TEXT NOT NULL,

  -- What is being amended, as filed.
  original_document_id UUID,
  original_document_table TEXT,
  original_number TEXT,
  original_date DATE,

  -- What it should have said. A revised number and date are allowed
  -- because an amendment may correct them.
  revised_number TEXT,
  revised_date DATE,
  party_gstin TEXT,
  party_name TEXT,
  place_of_supply TEXT,
  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  inv_typ TEXT NOT NULL DEFAULT 'R',
  note_type TEXT,
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,

  taxable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cess DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,

  reason TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gst_amendments_period
  ON gst_amendments(user_id, amendment_period);
CREATE INDEX IF NOT EXISTS idx_gst_amendments_section
  ON gst_amendments(user_id, section, original_period);



-- ── Proforma Invoices ─────────────────────────────────
-- A quotation, not a tax invoice. Its own tables so no Dashboard,
-- Reports, ledger, Invoice List or GSTR-1 query can reach it - see
-- db/migrations/migration_proforma_invoices.sql for the full note.
CREATE TABLE IF NOT EXISTS proforma_invoices (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- Its own numbering book. document_series is what keeps it out of the tax
  -- invoice sequence: the two count separately and cannot interleave.
  document_number TEXT NOT NULL,
  document_date DATE NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'proforma_invoice',

  -- An offer is open for a while and then it is not. Defaulted by the form
  -- to 30 days, and editable, so a business that quotes for 7 or 90 can.
  valid_until DATE,

  -- What a person did to it. Expiry is NOT here - see the note above.
  status TEXT NOT NULL DEFAULT 'draft',

  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  gst_number TEXT,
  phone TEXT,
  address TEXT,
  state TEXT,
  district TEXT,

  -- Same meaning as on an invoice: NULL is "same as the billing address".
  shipping_address TEXT,
  shipping_state TEXT,
  shipping_district TEXT,

  supply_type TEXT NOT NULL DEFAULT 'intrastate',
  gst_category TEXT NOT NULL DEFAULT 'regular',

  taxable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,

  notes TEXT,
  terms TEXT,

  -- Written only after the tax invoice has actually saved.
  converted_invoice_id UUID,
  converted_invoice_type TEXT,

  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  -- Exports. Mirrors b2b_invoices/b2c_invoices column for column, so a
  -- proforma converted into an invoice is copied rather than translated.
  -- NULL export_type means the proforma is not an export.
  export_type TEXT,
  shipping_bill_number TEXT,
  shipping_bill_date DATE,
  port_code TEXT,
  export_of TEXT,
  sez_recipient_type TEXT,
  lut_number TEXT,
  differential_65 BOOLEAN NOT NULL DEFAULT FALSE,

  -- Transport charge, from migration_proforma_transport_charge.sql. An optional delivery
  -- charge on the whole quotation, not the e-way bill transport fields. NULL means no
  -- transport was charged, 0 means it was charged and free. The tax on it is
  -- derived by the save route, and its CGST/SGST/IGST split follows supply_type,
  -- so the split is not stored. Last in the table, which is where the migration
  -- adds them on a database that already existed.
  transport_charge NUMERIC(14,2),
  transport_gst_amount NUMERIC(14,2),
  CONSTRAINT proforma_invoices_transport_charge_nonneg
    CHECK (transport_charge IS NULL OR transport_charge >= 0),
  CONSTRAINT proforma_invoices_transport_gst_nonneg
    CHECK (transport_gst_amount IS NULL OR transport_gst_amount >= 0),

  -- What the quotation asks for up front, from
  -- migration_proforma_advance.sql. A term of the quote, not a payment:
  -- nothing has necessarily been received, so this writes no receipt
  -- voucher, no advance adjustment and no payment, and it reaches no
  -- return. NULL means no advance was quoted - which is what every
  -- proforma older than this column means - and every reader treats NULL
  -- as zero. The balance is total_amount - advance_amount and is derived
  -- wherever it is shown, never stored.
  advance_amount NUMERIC(14,2),
  CONSTRAINT proforma_invoices_advance_amount_nonneg
    CHECK (advance_amount IS NULL OR advance_amount >= 0)
);

CREATE TABLE IF NOT EXISTS proforma_invoice_items (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  proforma_invoice_id UUID REFERENCES proforma_invoices(id) ON DELETE CASCADE NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT,
  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  gst_percentage DECIMAL(5,2) NOT NULL DEFAULT 0,
  taxable_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  igst DECIMAL(15,2) NOT NULL DEFAULT 0,
  cgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  sgst DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_treatment TEXT NOT NULL DEFAULT 'taxable',
  cess_rate DECIMAL(5,3) NOT NULL DEFAULT 0,
  cess_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_proforma_invoices_user     ON proforma_invoices(user_id, document_date);
CREATE INDEX IF NOT EXISTS idx_proforma_invoices_status   ON proforma_invoices(user_id, status);
CREATE INDEX IF NOT EXISTS idx_proforma_items_parent      ON proforma_invoice_items(proforma_invoice_id, sort_order);

DROP TRIGGER IF EXISTS proforma_invoices_upd ON proforma_invoices;
CREATE TRIGGER proforma_invoices_upd BEFORE UPDATE ON proforma_invoices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS proforma_invoice_items_upd ON proforma_invoice_items;
CREATE TRIGGER proforma_invoice_items_upd BEFORE UPDATE ON proforma_invoice_items
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER unregistered_suppliers_upd BEFORE UPDATE ON unregistered_suppliers FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER self_invoices_upd    BEFORE UPDATE ON self_invoices    FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER receipt_vouchers_upd BEFORE UPDATE ON receipt_vouchers FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER payment_vouchers_upd BEFORE UPDATE ON payment_vouchers FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER refund_vouchers_upd  BEFORE UPDATE ON refund_vouchers  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER job_workers_upd        BEFORE UPDATE ON job_workers        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER delivery_challans_upd  BEFORE UPDATE ON delivery_challans  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER revised_invoices_upd   BEFORE UPDATE ON revised_invoices   FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER advance_adjustments_upd BEFORE UPDATE ON advance_adjustments FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER bill_of_supply_upd      BEFORE UPDATE ON bill_of_supply      FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER gst_amendments_upd      BEFORE UPDATE ON gst_amendments      FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER b2b_invoices_upd    BEFORE UPDATE ON b2b_invoices    FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER b2c_invoices_upd    BEFORE UPDATE ON b2c_invoices    FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER b2b_hsn_upd         BEFORE UPDATE ON b2b_hsn         FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER b2c_hsn_upd         BEFORE UPDATE ON b2c_hsn         FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER customers_upd       BEFORE UPDATE ON customers       FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER cdn_notes_upd       BEFORE UPDATE ON cdn_notes       FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER products_upd        BEFORE UPDATE ON products        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER import_mappings_upd BEFORE UPDATE ON import_mappings FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER invoice_items_upd   BEFORE UPDATE ON invoice_items   FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER vendors_upd              BEFORE UPDATE ON vendors              FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER purchases_upd            BEFORE UPDATE ON purchases            FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER purchase_items_upd       BEFORE UPDATE ON purchase_items       FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER purchase_returns_upd     BEFORE UPDATE ON purchase_returns     FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER purchase_return_items_upd BEFORE UPDATE ON purchase_return_items FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER expense_categories_upd BEFORE UPDATE ON expense_categories FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER expenses_upd           BEFORE UPDATE ON expenses           FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER sales_returns_upd       BEFORE UPDATE ON sales_returns       FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER sales_return_items_upd  BEFORE UPDATE ON sales_return_items  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER eway_bills_upd          BEFORE UPDATE ON eway_bills          FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS warranties (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  -- Its own numbering book (WAR-#####). Never the invoice series: a warranty
  -- must not consume a tax invoice number.
  warranty_number TEXT NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'warranty',

  -- Where it came from. invoice_item_id is what makes "already created"
  -- answerable, so opening Invoice Details twice cannot mint a second record
  -- for the same line.
  invoice_id UUID NOT NULL,
  invoice_type TEXT NOT NULL,
  invoice_item_id UUID,
  invoice_number TEXT,
  invoice_date DATE,

  -- Copied, not joined. A warranty is honoured years later and has to keep
  -- saying what was sold and to whom even if the customer record is renamed
  -- or the product is withdrawn from the catalogue.
  customer_id UUID,
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  product_id UUID,
  product_name TEXT NOT NULL,
  product_sku TEXT,

  -- Typed by hand when the goods carry one; blank is normal and allowed.
  serial_number TEXT,

  quantity DECIMAL(15,3) NOT NULL DEFAULT 1,
  rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  purchase_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  purchase_date DATE,

  warranty_period_months INTEGER,
  warranty_start_date DATE,
  warranty_until DATE,
  warranty_terms TEXT,

  -- Only what a person decided: 'active' or 'cancelled'. EXPIRED is derived
  -- from warranty_until when the row is read, so no nightly job is needed and
  -- a record cannot sit stale between runs.
  status TEXT NOT NULL DEFAULT 'active',
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,

  -- Room for what comes later without another migration on this table:
  -- an extension writes a new until-date and says why, and notes carry
  -- service history until a claims module earns its own table.
  extended_until DATE,
  extension_reason TEXT,
  notes TEXT,
  -- The individual unit this warranty covers, from
  -- migration_stock_serial_links.sql. The warranty points at the serial
  -- rather than the other way round, which leaves the serial
  -- authoritative and the warranty a reader of it. ON DELETE SET NULL for
  -- the same reason the purchase line link uses it: losing the reference
  -- must never take the warranty with it.
  serial_id UUID REFERENCES stock_serials(id) ON DELETE SET NULL,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_warranties_user ON warranties(user_id);
-- Partial: a warranty on counted goods names no unit and is of no use here.
CREATE INDEX IF NOT EXISTS idx_warranties_serial
  ON warranties (serial_id)
  WHERE serial_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_warranties_invoice ON warranties(user_id, invoice_type, invoice_id);
CREATE INDEX IF NOT EXISTS idx_warranties_until ON warranties(user_id, warranty_until);

-- One warranty per invoice line. Partial, because a record created by hand
-- rather than from a specific line has no item to be unique against.
CREATE UNIQUE INDEX IF NOT EXISTS uq_warranties_invoice_item
  ON warranties(user_id, invoice_type, invoice_id, invoice_item_id)
  WHERE invoice_item_id IS NOT NULL;

-- The number is unique within its own book, per company.
CREATE UNIQUE INDEX IF NOT EXISTS uq_warranties_number
  ON warranties(user_id, document_series, warranty_number);

DROP TRIGGER IF EXISTS warranties_upd ON warranties;
CREATE TRIGGER warranties_upd BEFORE UPDATE ON warranties
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ══ Asset Register (Phase 1) ══════════════════════════════════════
-- Mirrors db/migrations/migration_asset_register.sql. See there for why
-- this is its own register and not an extension of `warranties`, and for
-- why several columns are declared ahead of the phase that writes them
-- (approved decision D5).
--
-- Declared LAST in this file because every table it references -- users,
-- vendors, purchases, purchase_items, products, stock_locations,
-- stock_serials -- is declared above it, and asset_categories is declared
-- before assets for the same reason.
--
-- Nothing in this module writes to purchases, invoices, payments or
-- expenses. Depreciation (Phase 3) is computed and stored, never posted.

-- ── Asset categories ─────────────────────────────────────────────────
-- it_block_name and depreciation_rate carry the Income Tax Act block and
-- its rate (decision D2). Phase 1 stores them and computes nothing.
CREATE TABLE IF NOT EXISTS asset_categories (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,

  name TEXT NOT NULL,

  it_block_name TEXT,
  depreciation_rate DECIMAL(5,2),

  description TEXT,
  -- Deactivation rather than deletion, as stock_locations does: a
  -- category an asset already points at must stay readable.
  active BOOLEAN NOT NULL DEFAULT TRUE,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT asset_categories_rate_range
    CHECK (depreciation_rate IS NULL
           OR (depreciation_rate >= 0 AND depreciation_rate <= 100))
);

CREATE INDEX IF NOT EXISTS idx_asset_categories_user
  ON asset_categories (user_id, active, name);
-- One category per name per company, without case or surrounding space.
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

  -- Its own numbering book (AST-#####), from the fixed registry in
  -- routes/documents.js. Never a tax invoice counter.
  asset_number TEXT NOT NULL,
  document_series TEXT NOT NULL DEFAULT 'asset',

  name TEXT NOT NULL,

  -- Copied as well as linked, as expenses carries category_name: a
  -- category renamed later must not change what an asset says it was
  -- filed under at the time.
  category_id UUID REFERENCES asset_categories(id) ON DELETE SET NULL,
  category_name TEXT,

  -- The company's own sticker. Optional, unique when present.
  asset_tag TEXT,
  -- The manufacturer's serial, typed. Deliberately NOT unique: two
  -- vendors legitimately reuse the same serial pattern.
  serial_number TEXT,

  purchase_date DATE,
  purchase_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
  vendor_id UUID REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name TEXT,
  -- The vendor's own bill number, for an asset with no purchases row
  -- behind it.
  invoice_reference TEXT,

  -- When it was put to use, which is not always when it was bought.
  -- Phase 3 reads this and nothing else for the Income Tax half-year
  -- rule (decision D2).
  in_service_date DATE,

  -- stock_locations, not a parallel asset-location master. RESTRICT, and
  -- the Stock Locations delete guard counts assets so the refusal happens
  -- before the click (decision D6).
  location_id UUID REFERENCES stock_locations(id) ON DELETE RESTRICT,

  -- The full set, so no later phase alters this constraint. Phase 1's API
  -- accepts only 'active' and 'idle'; the other three belong to Phases 4,
  -- 6 and 7, each alongside the record that justifies it.
  status TEXT NOT NULL DEFAULT 'active',

  notes TEXT,

  -- ── Declared ahead of use (decision D5) ──
  -- Phase 2 writes these four when a stock item is capitalised.
  purchase_id UUID REFERENCES purchases(id) ON DELETE SET NULL,
  purchase_item_id UUID REFERENCES purchase_items(id) ON DELETE SET NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  serial_id UUID REFERENCES stock_serials(id) ON DELETE SET NULL,
  -- Phase 6. No foreign key until the Staff master exists; safe because
  -- nothing writes the column, so every value is NULL when it arrives.
  assigned_employee_id UUID,

  -- ── Phase 2: where this asset came from ──
  -- 'purchase' (capitalised off a bill), 'stock' (issued for company use
  -- out of inventory), NULL for one typed in by hand.
  capitalised_from TEXT,
  capitalised_at TIMESTAMPTZ,
  -- The PERSON who capitalised it; user_id stays the company.
  capitalised_by UUID REFERENCES users(id) ON DELETE SET NULL,
  -- The stable identity of a capitalised purchase line. NOT
  -- purchase_item_id: saving a purchase deletes and re-inserts every
  -- line, and purchase_item_id is ON DELETE SET NULL, so an ordinary
  -- edit would cut the asset loose from its line. Built from the
  -- purchase, the product and the line's position among that product's
  -- lines, the way warranty-sync.js identifies an invoice line.
  purchase_line_key TEXT,
  -- The CONSUMPTION movement the capitalisation wrote. A convenience:
  -- that movement already carries source_type='asset' and source_id.
  stock_movement_id UUID REFERENCES stock_movements(id) ON DELETE SET NULL,
  -- Read off the purchase line, never retyped. Three numbers and not
  -- one, because the cost that enters the Income Tax WDV block depends
  -- on whether the GST was claimed as ITC.
  purchase_taxable_value DECIMAL(15,2),
  purchase_gst_percentage DECIMAL(5,2),
  purchase_gst_amount DECIMAL(15,2),
  -- The tax position, RECORDED and never decided by the application.
  -- Phase 2 reverses no credit and changes no return. The CHECK pinning
  -- the permitted values of itc_treatment is deliberately absent until
  -- the CA settles the vocabulary; the API validates it meanwhile.
  itc_treatment TEXT,
  itc_claimed_period TEXT,
  intended_use TEXT,
  itc_note TEXT,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  CONSTRAINT assets_status_values
    CHECK (status IN ('active','idle','under_repair','transferred','disposed')),
  CONSTRAINT assets_purchase_cost_nonneg
    CHECK (purchase_cost >= 0),
  CONSTRAINT assets_capitalised_from_values
    CHECK (capitalised_from IS NULL OR capitalised_from IN ('purchase','stock')),
  -- Rules 42 and 43 turn on USE, not on the accounting classification.
  CONSTRAINT assets_intended_use_values
    CHECK (intended_use IS NULL OR intended_use IN
      ('wholly_taxable','mixed','exempt','non_business')),
  -- 'YYYY-MM', the tax period the original credit was claimed in.
  CONSTRAINT assets_itc_period_shape
    CHECK (itc_claimed_period IS NULL OR itc_claimed_period ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT assets_purchase_tax_nonneg
    CHECK ((purchase_taxable_value  IS NULL OR purchase_taxable_value  >= 0)
       AND (purchase_gst_amount     IS NULL OR purchase_gst_amount     >= 0)
       AND (purchase_gst_percentage IS NULL OR purchase_gst_percentage >= 0)),
  -- An asset cannot be put to use before it was bought: Phase 3 counts
  -- days from in_service_date and a date before the purchase would make
  -- that count meaningless.
  CONSTRAINT assets_in_service_after_purchase
    CHECK (in_service_date IS NULL
           OR purchase_date IS NULL
           OR in_service_date >= purchase_date)
);

CREATE INDEX IF NOT EXISTS idx_assets_user ON assets (user_id);
CREATE INDEX IF NOT EXISTS idx_assets_user_status ON assets (user_id, status);
CREATE INDEX IF NOT EXISTS idx_assets_user_category ON assets (user_id, category_id);
-- Partial: an asset with no location is of no use to a location-wise
-- question, and the Stock Locations delete guard reads this.
CREATE INDEX IF NOT EXISTS idx_assets_location
  ON assets (location_id) WHERE location_id IS NOT NULL;
-- Partial too, and empty until Phase 2.
CREATE INDEX IF NOT EXISTS idx_assets_purchase
  ON assets (purchase_id) WHERE purchase_id IS NOT NULL;

-- The number is unique within its own book, per company.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_number
  ON assets (user_id, document_series, asset_number);
-- One tag per company, without case or surrounding space. Partial,
-- because a tag is optional and many assets carry none.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_tag
  ON assets (user_id, upper(btrim(asset_tag)))
  WHERE asset_tag IS NOT NULL;

-- Phase 2's duplicate guards. Both partial, because both columns are
-- NULL on every hand-typed asset and a plain unique index would then
-- allow exactly one of those per company. In the database and not only
-- in the endpoint, so two people capitalising the same unit at the same
-- moment have it settled at COMMIT: one wins, the other gets a 409.
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_serial
  ON assets (user_id, serial_id) WHERE serial_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_purchase_line
  ON assets (user_id, purchase_line_key) WHERE purchase_line_key IS NOT NULL;
-- "What was capitalised, and when" - the ITC review report's own query.
CREATE INDEX IF NOT EXISTS idx_assets_capitalised
  ON assets (user_id, capitalised_from, capitalised_at)
  WHERE capitalised_from IS NOT NULL;

DROP TRIGGER IF EXISTS assets_upd ON assets;
CREATE TRIGGER assets_upd BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
