-- Up Migration
ALTER TABLE releases ADD COLUMN commentary jsonb;
ALTER TABLE source_checks ADD COLUMN activity jsonb NOT NULL DEFAULT '[]';

-- Down Migration
ALTER TABLE source_checks DROP COLUMN activity;
ALTER TABLE releases DROP COLUMN commentary;
