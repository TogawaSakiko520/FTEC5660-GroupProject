-- Up Migration
ALTER TABLE analysis_jobs DROP CONSTRAINT analysis_jobs_state_check;
ALTER TABLE analysis_jobs ADD CONSTRAINT analysis_jobs_state_check
    CHECK (state IN ('pending', 'awaiting-configuration', 'complete', 'unavailable', 'superseded'));

UPDATE analysis_jobs j
SET state = 'awaiting-configuration', failures = 0, first_failure_at = NULL, next_attempt_at = '-infinity'
FROM notes n
WHERE j.note_id = n.id AND n.mode = 'live' AND j.state = 'unavailable'
  AND j.claim < 3 AND j.last_error = 'DeepSeek API key is not configured.'
  AND j.id = (SELECT MAX(other.id) FROM analysis_jobs other WHERE other.note_id = n.id)
  AND j.data_version_id = (SELECT v.id FROM note_versions v WHERE v.note_id = n.id ORDER BY v.number DESC LIMIT 1);

DROP INDEX analysis_jobs_pending;
CREATE UNIQUE INDEX analysis_jobs_pending ON analysis_jobs (note_id)
    WHERE state IN ('pending', 'awaiting-configuration');

-- Down Migration
UPDATE analysis_jobs SET state = 'unavailable' WHERE state = 'awaiting-configuration';
DROP INDEX analysis_jobs_pending;
CREATE UNIQUE INDEX analysis_jobs_pending ON analysis_jobs (note_id) WHERE state = 'pending';
ALTER TABLE analysis_jobs DROP CONSTRAINT analysis_jobs_state_check;
ALTER TABLE analysis_jobs ADD CONSTRAINT analysis_jobs_state_check
    CHECK (state IN ('pending', 'complete', 'unavailable', 'superseded'));
