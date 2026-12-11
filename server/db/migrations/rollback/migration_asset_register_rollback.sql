-- =====================================================================
-- Rollback for migration_asset_register.sql
--
-- Drops the Asset Register and, with it, every asset and category
-- recorded in it. Nothing else is touched: this migration added no column
-- to an existing table, so there is nothing else to undo.
--
-- Order matters. assets.category_id references asset_categories, so the
-- register goes first; dropping the categories first would be refused.
--
-- Not dropped: the AST numbering counter in
-- profiles.document_series_sequences. It is one key in a JSONB column
-- shared by every numbering book, and removing a key by hand risks the
-- others. A stale counter is harmless - nextDocumentNumberOn() walks
-- forward past anything already issued, so a re-applied migration starts
-- from a free number either way.
-- =====================================================================

DROP TRIGGER IF EXISTS assets_upd ON assets;
DROP TABLE IF EXISTS assets;

DROP TRIGGER IF EXISTS asset_categories_upd ON asset_categories;
DROP TABLE IF EXISTS asset_categories;
