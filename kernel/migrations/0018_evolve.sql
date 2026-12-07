-- Evolve. Nothing writes these until Policy `evolve.enabled`
-- and the data gate both allow it.

-- Every variant ever proposed, with lineage, and its scores per task subset.
CREATE TABLE evolve_archive (
  variant_id  TEXT PRIMARY KEY,
  target      TEXT NOT NULL CHECK (target IN ('prompt', 'skill')),
  name        TEXT NOT NULL,
  parent_id   TEXT REFERENCES evolve_archive (variant_id),
  body        TEXT NOT NULL,
  -- {"subset": pass rate, ...} on the validation replays; NULL until evaluated.
  scores      TEXT CHECK (scores IS NULL OR json_valid(scores)),
  status      TEXT NOT NULL CHECK (status IN ('candidate', 'evaluated', 'rejected', 'promoted', 'retired')),
  reason      TEXT,
  created_at  TEXT NOT NULL
);

CREATE INDEX evolve_archive_by_name ON evolve_archive (target, name, created_at);

-- Validation vs hidden holdout scores per evaluation round (G5): the gap monitor's series.
CREATE TABLE evolve_gap (
  round        INTEGER PRIMARY KEY AUTOINCREMENT,
  variant_id   TEXT NOT NULL REFERENCES evolve_archive (variant_id),
  validation   REAL NOT NULL,
  holdout      REAL NOT NULL,
  at           TEXT NOT NULL
);

-- A promoted variant's staged rollout: shadow, a share of new sessions, then all; or rolled back.
CREATE TABLE evolve_rollouts (
  rollout_id   TEXT PRIMARY KEY,
  variant_id   TEXT NOT NULL REFERENCES evolve_archive (variant_id),
  stage        TEXT NOT NULL CHECK (stage IN ('shadow', 'share', 'all', 'rolled-back')),
  share        REAL NOT NULL CHECK (share >= 0 AND share <= 1),
  baseline     REAL NOT NULL,
  stage_at     TEXT NOT NULL,
  reason       TEXT,
  started_at   TEXT NOT NULL
);
