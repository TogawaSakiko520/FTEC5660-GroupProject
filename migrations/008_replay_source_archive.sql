-- Up Migration
ALTER TABLE releases ADD COLUMN replay_origin_id integer UNIQUE REFERENCES releases(id);

-- Down Migration
ALTER TABLE releases DROP COLUMN replay_origin_id;
