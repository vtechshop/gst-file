-- =====================================================================
-- Rollback for migration_expense_notes.sql
--
-- Drops the column and, with it, every note recorded in it. Nothing else
-- on an expense is touched: amount, date, category, payment method, payee
-- and description are all independent of this column.
-- =====================================================================

ALTER TABLE expenses
  DROP COLUMN IF EXISTS notes;
