-- Evolve's search loop. Still nothing runs until Policy `evolve.enabled` and
-- the data gate allow it.

-- A variant's hidden-holdout pass rate (G5), kept apart from its validation scores.
ALTER TABLE evolve_archive ADD COLUMN holdout REAL;

-- One search round: a target skill, the parent chosen, the child proposed, how it ended.
CREATE TABLE evolve_rounds (
  round_id    TEXT PRIMARY KEY,
  day         TEXT NOT NULL,
  skill       TEXT NOT NULL,
  parent_id   TEXT NOT NULL REFERENCES evolve_archive (variant_id),
  child_id    TEXT REFERENCES evolve_archive (variant_id),
  state       TEXT NOT NULL CHECK (state IN ('running', 'done')),
  outcome     TEXT,
  opened_at   TEXT NOT NULL,
  ended_at    TEXT
);

CREATE INDEX evolve_rounds_by_day ON evolve_rounds (day);

-- Every scored run of a variant on a replay; `split` keeps holdout results away from the mutation.
CREATE TABLE evolve_runs (
  run_id      TEXT PRIMARY KEY,
  round_id    TEXT NOT NULL REFERENCES evolve_rounds (round_id),
  variant_id  TEXT NOT NULL REFERENCES evolve_archive (variant_id),
  replay_id   TEXT NOT NULL REFERENCES replays (replay_id),
  split       TEXT NOT NULL CHECK (split IN ('validation', 'holdout')),
  seed        INTEGER NOT NULL,
  passed      INTEGER CHECK (passed IS NULL OR passed IN (0, 1)),
  report      TEXT,
  error       TEXT,
  at          TEXT NOT NULL
);

CREATE INDEX evolve_runs_by_variant ON evolve_runs (variant_id, split);

-- Harness changes the mutation proposed: drafted for a person as a branch, never applied by daemon.
CREATE TABLE evolve_harness (
  proposal_id TEXT PRIMARY KEY,
  round_id    TEXT NOT NULL REFERENCES evolve_rounds (round_id),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  branch      TEXT,
  at          TEXT NOT NULL
);
