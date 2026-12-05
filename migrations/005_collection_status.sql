-- Up Migration
ALTER TABLE source_checks ADD COLUMN collection jsonb;

-- Down Migration
ALTER TABLE source_checks DROP COLUMN collection;
