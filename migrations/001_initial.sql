-- Up Migration
CREATE TABLE releases (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('live', 'replay')),
    kind text NOT NULL,
    period text NOT NULL,
    url text NOT NULL,
    published_at text NOT NULL,
    fetched_at timestamptz NOT NULL,
    title text NOT NULL,
    html text NOT NULL,
    background jsonb
);

CREATE INDEX releases_latest ON releases (mode, period, kind, id DESC);

CREATE TABLE observations (
    release_id integer NOT NULL REFERENCES releases(id),
    indicator text NOT NULL,
    period text NOT NULL,
    value numeric NOT NULL,
    unit text NOT NULL CHECK (unit = 'percent'),
    frequency text NOT NULL CHECK (frequency = 'year_over_year'),
    definition text NOT NULL,
    locator text NOT NULL,
    excerpt text NOT NULL,
    PRIMARY KEY (release_id, indicator, period)
);

CREATE TABLE notes (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('live', 'replay')),
    series text NOT NULL CHECK (series IN ('prices', 'money')),
    period text NOT NULL,
    UNIQUE (mode, series, period)
);

CREATE TABLE note_versions (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note_id integer NOT NULL REFERENCES notes(id),
    number integer NOT NULL,
    revision integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    approved_at timestamptz,
    facts jsonb NOT NULL,
    interpretation jsonb NOT NULL,
    UNIQUE (note_id, number)
);

CREATE TABLE source_checks (
    publisher text PRIMARY KEY CHECK (publisher IN ('NBS', 'PBOC')),
    checked_at timestamptz NOT NULL,
    articles integer NOT NULL,
    errors jsonb NOT NULL
);

-- Down Migration
DROP TABLE source_checks, note_versions, notes, observations, releases;
