-- Up Migration
CREATE FUNCTION release_time(value text) RETURNS timestamptz
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT (CASE WHEN length(value) = 10 THEN value || 'T23:59:59.999+08:00' ELSE value END)::timestamptz
$$;

ALTER TABLE releases ADD COLUMN available_at timestamptz;
UPDATE releases r SET available_at = CASE
    WHEN r.mode = 'live' AND EXISTS (
        SELECT 1 FROM releases p WHERE p.mode = r.mode AND p.kind = r.kind AND p.period = r.period
          AND p.id < r.id AND release_time(p.published_at) >= release_time(r.published_at)
    ) THEN GREATEST(r.fetched_at, release_time(r.published_at))
    ELSE release_time(r.published_at) END;
ALTER TABLE releases ALTER COLUMN available_at SET NOT NULL;
CREATE INDEX releases_available ON releases (mode, period, available_at, id);
CREATE INDEX releases_policy_available ON releases (mode, available_at) WHERE kind = 'research:policy';

CREATE TABLE analysis_jobs (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note_id integer NOT NULL REFERENCES notes(id),
    facts jsonb NOT NULL,
    evidence_pool jsonb NOT NULL,
    skill jsonb NOT NULL,
    activity jsonb NOT NULL,
    reason text NOT NULL CHECK (reason IN ('initial', 'correction', 'coverage')),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'complete', 'unavailable', 'superseded')),
    failures integer NOT NULL DEFAULT 0,
    first_failure_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT '-infinity',
    last_error text,
    lease_until timestamptz,
    claim integer NOT NULL DEFAULT 0,
    data_version_id integer REFERENCES note_versions(id),
    analysis_version_id integer REFERENCES note_versions(id)
);
CREATE UNIQUE INDEX analysis_jobs_pending ON analysis_jobs (note_id) WHERE state = 'pending';
CREATE INDEX analysis_jobs_due ON analysis_jobs (next_attempt_at, id) WHERE state = 'pending';

ALTER TABLE note_versions ADD COLUMN publication_reason text CHECK (
    publication_reason IN ('initial', 'correction', 'coverage', 'analysis-update')
);

-- Down Migration
ALTER TABLE note_versions DROP COLUMN publication_reason;
DROP TABLE analysis_jobs;
DROP INDEX releases_policy_available, releases_available;
ALTER TABLE releases DROP COLUMN available_at;
DROP FUNCTION release_time(text);
