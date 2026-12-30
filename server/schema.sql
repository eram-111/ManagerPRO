-- Install alongside the disposable demo table. The ordered checklist and
-- move-in evidence are frozen once per inspection, even across a reseed.
CREATE TABLE IF NOT EXISTS inspections (
    inspection_id TEXT PRIMARY KEY NOT NULL,
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('move_in', 'move_out')),
    baseline_id TEXT,
    checklist_json TEXT NOT NULL CHECK (length(trim(checklist_json)) > 0),
    CHECK ((kind = 'move_in' AND baseline_id IS NULL) OR
           (kind = 'move_out' AND baseline_id IS NOT NULL AND baseline_id <> inspection_id))
);

-- A committed revision is also the receipt for exactly one client operation.
CREATE TABLE IF NOT EXISTS inspection_revisions (
    inspection_id TEXT NOT NULL REFERENCES inspections(inspection_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    operation_id TEXT NOT NULL UNIQUE,
    request_hash BLOB NOT NULL,
    step TEXT NOT NULL CHECK (step IN ('capture', 'review', 'repairs')),
    saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (inspection_id, revision)
);

-- Each edit retains the complete item value at that revision. Omitted items
-- inherit their last value. The key also supports as-of reads by item.
CREATE TABLE IF NOT EXISTS inspection_observations (
    inspection_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'rated', 'not_inspected')),
    rating INTEGER,
    note TEXT NOT NULL,
    media_ids_json TEXT NOT NULL,
    final_label TEXT CHECK (final_label IN ('normal_wear', 'damage', 'maintenance')),
    observation_date TEXT,
    PRIMARY KEY (inspection_id, item_id, revision),
    FOREIGN KEY (inspection_id, revision)
        REFERENCES inspection_revisions(inspection_id, revision),
    CHECK ((state = 'rated' AND rating IS NOT NULL AND typeof(rating) = 'integer'
            AND rating BETWEEN 1 AND 5) OR (state <> 'rated' AND rating IS NULL)),
    CHECK (state <> 'not_inspected' OR length(trim(note)) > 0),
    CHECK (state = 'rated' OR final_label IS NULL),
    CHECK (observation_date IS NULL OR
           (length(observation_date) = 10
            AND observation_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'))
);
