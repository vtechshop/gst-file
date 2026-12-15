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
