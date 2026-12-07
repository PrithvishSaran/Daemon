-- The service desk: watches checked by code, their runs and incidents; probes the host runs
-- in the hands world for them; routine and watch files proposed from chat; backups.
CREATE TABLE watches (
  watch_id        TEXT PRIMARY KEY,
  revision        INTEGER NOT NULL CHECK (revision > 0),
  content_hash    TEXT NOT NULL,
  spec            TEXT NOT NULL CHECK (json_valid(spec)),
  -- 0 when the file is gone or fails to compile; built-in self-watches are always 1.
  enabled         INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  -- The owner's `/watch off` from chat: recorded here, the file is not edited.
  switched_off    INTEGER NOT NULL DEFAULT 0 CHECK (switched_off IN (0, 1)),
  state           TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'failing')),
  streak          INTEGER NOT NULL DEFAULT 0,
  unknown_streak  INTEGER NOT NULL DEFAULT 0,
  checked_through TEXT NOT NULL,
  running_since   TEXT,
  last_value      TEXT,
  changes         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(changes)),
  muted_until     TEXT,
  compiled_at     TEXT NOT NULL
);

CREATE TABLE watch_runs (
  run_id     TEXT PRIMARY KEY,
  watch_id   TEXT NOT NULL REFERENCES watches (watch_id),
  revision   INTEGER NOT NULL,
  result     TEXT NOT NULL CHECK (result IN ('ok', 'fail', 'unknown')),
  value      TEXT CHECK (value IS NULL OR json_valid(value)),
  detail     TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX watch_runs_by_watch ON watch_runs (watch_id, at);

CREATE TABLE incidents (
  incident_id  TEXT PRIMARY KEY,
  watch_id     TEXT NOT NULL REFERENCES watches (watch_id),
  opened_at    TEXT NOT NULL,
  closed_at    TEXT,
  open_value   TEXT,
  close_value  TEXT,
  ticket_id    TEXT REFERENCES tickets (ticket_id)
);
CREATE UNIQUE INDEX incidents_one_open ON incidents (watch_id) WHERE closed_at IS NULL;

-- Watch probes that run in the hands world (command, git, deps), served by the relay.
CREATE TABLE watch_jobs (
  job_id      TEXT PRIMARY KEY,
  watch_id    TEXT NOT NULL REFERENCES watches (watch_id),
  request     TEXT NOT NULL CHECK (json_valid(request)),
  state       TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done')),
  created_at  TEXT NOT NULL,
  claimed_at  TEXT,
  done_at     TEXT
);

CREATE TABLE file_proposals (
  proposal_id     TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('routine', 'watch')),
  file_id         TEXT NOT NULL,
  bytes           TEXT NOT NULL,
  sha256          TEXT NOT NULL,
  replaces        INTEGER NOT NULL CHECK (replaces IN (0, 1)),
  origin          TEXT NOT NULL CHECK (origin IN ('desk', 'starter')),
  thread_id       TEXT NOT NULL,
  outbox_item_id  TEXT,
  state           TEXT NOT NULL CHECK (state IN ('proposed', 'applied', 'discarded')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT
);

CREATE TABLE backups (
  backup_id      TEXT PRIMARY KEY,
  day            TEXT NOT NULL UNIQUE,
  path           TEXT NOT NULL,
  bytes          INTEGER NOT NULL,
  manifest_sha   TEXT NOT NULL,
  mirrored       INTEGER NOT NULL DEFAULT 0,
  verified_at    TEXT,
  verify_result  TEXT,
  at             TEXT NOT NULL
);

-- The owner's `/routine off` from chat: recorded here, the file is not edited.
ALTER TABLE routines ADD COLUMN switched_off INTEGER NOT NULL DEFAULT 0;
