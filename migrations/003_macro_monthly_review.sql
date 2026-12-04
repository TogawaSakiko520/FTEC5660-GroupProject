-- Up Migration
ALTER TABLE releases ADD COLUMN publisher text;
UPDATE releases SET publisher = CASE WHEN kind = 'money' THEN 'PBOC' ELSE 'NBS' END;

CREATE TABLE macro_readings (
    release_id integer NOT NULL REFERENCES releases(id),
    indicator text NOT NULL,
    period_start text NOT NULL,
    period_end text NOT NULL,
    value numeric NOT NULL,
    unit text NOT NULL CHECK (unit IN ('%', 'index points', 'CNY 100m', 'USD 100m', 'CNY per USD', 'CNH per USD', 'pp', 'bp')),
    basis text NOT NULL CHECK (basis IN ('YoY', 'YTD YoY', 'Level', 'YTD amount', 'End of period', 'Effective rate', 'Derived')),
    cadence text NOT NULL CHECK (cadence IN ('monthly', 'daily', 'event')),
    locator text NOT NULL,
    excerpt text NOT NULL,
    detail text,
    available_at text NOT NULL,
    PRIMARY KEY (release_id, indicator, period_end),
    CHECK (period_start <= period_end)
);
CREATE INDEX macro_readings_period ON macro_readings (period_end, indicator);

ALTER TABLE notes DROP CONSTRAINT notes_series_check;
ALTER TABLE notes ADD CONSTRAINT notes_series_check CHECK (series IN ('prices', 'money', 'macro'));
ALTER TABLE source_checks DROP CONSTRAINT source_checks_publisher_check;
ALTER TABLE source_checks ADD CONSTRAINT source_checks_publisher_check
    CHECK (publisher IN ('NBS', 'PBOC', 'MOF', 'SAFE', 'CFETS', 'CHINABOND', 'TMA'));

-- Down Migration
DELETE FROM note_versions WHERE note_id IN (SELECT id FROM notes WHERE series = 'macro');
DELETE FROM notes WHERE series = 'macro';
DELETE FROM source_checks WHERE publisher NOT IN ('NBS', 'PBOC');
ALTER TABLE notes DROP CONSTRAINT notes_series_check;
ALTER TABLE notes ADD CONSTRAINT notes_series_check CHECK (series IN ('prices', 'money'));
ALTER TABLE source_checks DROP CONSTRAINT source_checks_publisher_check;
ALTER TABLE source_checks ADD CONSTRAINT source_checks_publisher_check CHECK (publisher IN ('NBS', 'PBOC'));
DROP TABLE macro_readings;
DELETE FROM releases WHERE kind LIKE 'macro:%';
ALTER TABLE releases DROP COLUMN publisher;
