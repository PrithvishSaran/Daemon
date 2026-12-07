-- Memory, Level 1: one row per deriver, dream or ask run, so `/memory`
-- can say which level ran and why, and three bad deriver batches in a row pause Level 1.
CREATE TABLE memory_runs (
  run_id     TEXT PRIMARY KEY,
  person_id  TEXT NOT NULL REFERENCES persons (person_id),
  kind       TEXT NOT NULL CHECK (kind IN ('derive', 'dream', 'ask')),
  at         TEXT NOT NULL,
  -- `ok`: stored what passed the validator; `bad`: the validator rejected most of the batch;
  -- `fallback`: Level 1 did not run (budget, rate limit, subagent failure) and Level 0 stood in.
  outcome    TEXT NOT NULL CHECK (outcome IN ('ok', 'bad', 'fallback')),
  accepted   INTEGER NOT NULL DEFAULT 0,
  rejected   INTEGER NOT NULL DEFAULT 0,
  reason     TEXT
);

CREATE INDEX memory_runs_by_person ON memory_runs (person_id, kind, at);

-- Every card the dream replaced, for rollback.
CREATE TABLE mem_card_history (
  person_id  TEXT NOT NULL REFERENCES persons (person_id),
  revision   INTEGER NOT NULL,
  lines      TEXT NOT NULL CHECK (json_valid(lines)),
  source     TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (person_id, revision)
);
