-- =====================================================================
-- Transport charge on a purchase
--
-- An optional, purchase-level freight charge the VENDOR billed, recorded
-- at the rate the vendor's own document states. It is NOT a product: it
-- has no quantity, no rate per unit and no HSN, so it is not in
-- purchase_items and never becomes a fake SKU in the stock ledger.
--
-- Why a STORED rate here, when the tax invoice derives one
-- --------------------------------------------------------
-- On a tax invoice this business is the supplier, so the rate is not a
-- choice: delivery is taxed at the rate of the principal supply, and
-- b2b_invoices/b2c_invoices therefore store only the charge and the tax
-- (migration_invoice_transport_charge.sql derives the rest).
--
-- A purchase is the mirror image. Here the vendor decided the rate and
-- printed it on the bill; this record is a copy of that bill, not a
-- recomputation of it. A purchase whose products are at 12% can carry
-- freight the vendor charged at 5%, and the ITC claimed has to match the
-- vendor's document or the 2B reconciliation fails. So the rate is a
-- stored fact, not a derived one, and it needs a column of its own.
--
-- Three columns, not six
-- ----------------------
-- The CGST/SGST/IGST split of the freight tax is decided by the purchase's
-- own supply_type, exactly as every line's split is, and the split is
-- already folded into purchases.igst / cgst / sgst. Storing
-- transport_cgst / transport_sgst / transport_igst as well would be a
-- second place for the same split to be decided - and a second place for
-- it to drift.
--
-- NULL, not 0
-- -----------
-- NULL means "no freight was billed on this purchase". 0 means "freight
-- was billed and it was free". They are different facts, and every
-- purchase that already exists means the first one, so NULL is the default
-- and there is NO backfill: not one existing row is read or written by
-- this migration.
-- =====================================================================

ALTER TABLE purchases
  ADD COLUMN IF NOT EXISTS transport_charge NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS transport_gst_rate NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS transport_gst_amount NUMERIC(14,2);

-- A charge cannot be negative, and a GST rate cannot sit outside 0-100.
-- Every existing row is NULL and NULL passes a CHECK, so these validate
-- against nothing: they are stated so the rule lives with the column
-- rather than only in the route that writes it.
ALTER TABLE purchases
  ADD CONSTRAINT purchases_transport_charge_nonneg
  CHECK (transport_charge IS NULL OR transport_charge >= 0);

ALTER TABLE purchases
  ADD CONSTRAINT purchases_transport_gst_rate_range
  CHECK (transport_gst_rate IS NULL OR (transport_gst_rate >= 0 AND transport_gst_rate <= 100));

ALTER TABLE purchases
  ADD CONSTRAINT purchases_transport_gst_nonneg
  CHECK (transport_gst_amount IS NULL OR transport_gst_amount >= 0);

-- Deliberately NOT done here
-- --------------------------
-- No UPDATE. No backfill. No DEFAULT 0. Every purchase that exists today
-- keeps all three columns NULL, which is what it has always meant, and its
-- stored taxable_amount, gst_amount, igst, cgst, sgst and total_amount are
-- untouched.
--
-- purchase_returns and purchase_orders are deliberately absent. A return
-- sends goods back; what the vendor charged to deliver them is not
-- reversed line by line, and a purchase order is a request, not a bill.
-- Neither form offers the field, so neither can silently lose it.
