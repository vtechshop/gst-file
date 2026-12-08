-- =====================================================================
-- Optional Notes on an expense
--
-- The form already has a Description: a one-line "what this was". Notes is
-- the longer, optional remark that does not belong on the line of a table -
-- who approved it, which vehicle the petrol went into, which month's rent.
-- Two fields rather than one because Description is shown in the Expense
-- History row and Notes is not; folding them together would either crowd
-- the table or hide the description.
--
-- NULLable with no DEFAULT and no backfill. Every expense already recorded
-- reads as "no notes", which is what it has always meant, and its amount,
-- date, category and payment method are untouched: not one existing row is
-- read or written by this migration.
--
-- expenses is a bookkeeping table of its own. It has no link to purchases,
-- invoices or stock, and nothing here gives it one - a daily expense is not
-- an input-tax-credit document and must never reach a GST total.
-- =====================================================================

ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS notes TEXT;
