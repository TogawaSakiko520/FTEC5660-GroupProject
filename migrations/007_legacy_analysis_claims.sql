-- Up Migration
ALTER TABLE analysis_jobs ADD COLUMN configuration_claims smallint NOT NULL DEFAULT 0
    CHECK (configuration_claims IN (0, 1) AND configuration_claims <= claim);

UPDATE analysis_jobs j SET configuration_claims = 1
FROM note_versions v, schema_migrations m
WHERE v.id = j.data_version_id AND j.claim > 0
  AND m.name = '006_analysis_configuration' AND v.created_at < m.run_on::timestamptz
  AND v.interpretation->>'fallbackReason' = 'DeepSeek API key is not configured.'
  AND v.interpretation->'activity' = '[]'::jsonb;

UPDATE analysis_jobs j SET state = 'pending'
FROM notes n
WHERE n.id = j.note_id AND n.mode = 'live' AND j.state = 'unavailable'
  AND j.claim = 3 AND j.configuration_claims = 1 AND j.failures = 2
  AND j.lease_until IS NULL AND j.analysis_version_id IS NULL
  AND j.last_error LIKE '%The numeric value % is unsupported here.%'
  AND j.id = (SELECT max(other.id) FROM analysis_jobs other WHERE other.note_id = n.id)
  AND j.data_version_id = (SELECT v.id FROM note_versions v WHERE v.note_id = n.id ORDER BY v.number DESC LIMIT 1);

-- Down Migration
UPDATE analysis_jobs SET state = 'unavailable'
WHERE state = 'pending' AND claim >= 3 AND configuration_claims > 0;
ALTER TABLE analysis_jobs DROP COLUMN configuration_claims;
