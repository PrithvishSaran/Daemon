-- The learner.

-- An episode as Capture saw it: origin-labelled spans, assigned by code.
CREATE TABLE learn_episodes (
  episode_id  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('ticket', 'desk')),
  ref         TEXT NOT NULL,
  trigger     TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'corrected')),
  spans       TEXT NOT NULL CHECK (json_valid(spans)),
  created_at  TEXT NOT NULL
);

CREATE UNIQUE INDEX learn_episodes_once ON learn_episodes (kind, ref, trigger);

-- A proposed lesson. Staging refusals (G1, the library's rules) are stored as `rejected`
-- for the record; only a lesson Consolidate rejected on its replays is `buffered`: the rejected buffer
-- (30 days, by `delta_hash`) that keeps it from being proposed again.
CREATE TABLE candidates (
  candidate_id  TEXT PRIMARY KEY,
  episode_id    TEXT NOT NULL REFERENCES learn_episodes (episode_id),
  kind          TEXT NOT NULL CHECK (kind IN ('skill-add', 'skill-refine', 'skill-scope')),
  skill         TEXT NOT NULL,
  description   TEXT NOT NULL,
  delta         TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (json_valid(scope)),
  "check"       TEXT NOT NULL,
  evidence      TEXT NOT NULL CHECK (json_valid(evidence)),
  origins       TEXT NOT NULL CHECK (json_valid(origins)),
  delta_hash    TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('staged', 'testing', 'admitted', 'rejected', 'narrowed')),
  reason        TEXT,
  buffered      INTEGER NOT NULL DEFAULT 0 CHECK (buffered IN (0, 1)),
  narrowed_from TEXT REFERENCES candidates (candidate_id),
  created_at    TEXT NOT NULL,
  decided_at    TEXT
);

CREATE INDEX candidates_by_status ON candidates (status, created_at);
CREATE INDEX candidates_by_hash ON candidates (delta_hash, decided_at);

-- A frozen past task with a known outcome. Holdouts live under learn/eval/.
CREATE TABLE replays (
  replay_id    TEXT PRIMARY KEY,
  ticket_id    TEXT NOT NULL UNIQUE REFERENCES tickets (ticket_id),
  title        TEXT NOT NULL,
  request      TEXT NOT NULL,
  base_commit  TEXT NOT NULL,
  repo_path    TEXT NOT NULL,
  checks       TEXT NOT NULL CHECK (json_valid(checks)),
  project      TEXT NOT NULL,
  task_class   TEXT NOT NULL,
  holdout      INTEGER NOT NULL CHECK (holdout IN (0, 1)),
  created_at   TEXT NOT NULL
);

-- One A/B arm run of a replay. `candidate_id` NULL: a retention run.
CREATE TABLE replay_runs (
  run_id        TEXT PRIMARY KEY,
  replay_id     TEXT NOT NULL REFERENCES replays (replay_id),
  candidate_id  TEXT REFERENCES candidates (candidate_id),
  arm           TEXT NOT NULL CHECK (arm IN ('with', 'without')),
  seed          INTEGER NOT NULL,
  passed        INTEGER CHECK (passed IN (0, 1)),
  report        TEXT CHECK (report IS NULL OR json_valid(report)),
  error         TEXT,
  started_at    TEXT NOT NULL,
  ended_at      TEXT
);

CREATE INDEX replay_runs_by_candidate ON replay_runs (candidate_id, replay_id, arm);

-- The skill library's index; bodies live in <OS_HOME>/library/<name>/SKILL.md.
CREATE TABLE skills (
  name            TEXT PRIMARY KEY,
  description     TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (json_valid(scope)),
  status          TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  locked          INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  revision        INTEGER NOT NULL,
  helpful         INTEGER NOT NULL DEFAULT 0,
  harmful         INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- Which skills a session loaded, to credit outcomes.
CREATE TABLE skill_loads (
  session_id  TEXT NOT NULL,
  skill       TEXT NOT NULL,
  ticket_id   TEXT REFERENCES tickets (ticket_id),
  at          TEXT NOT NULL,
  PRIMARY KEY (session_id, skill)
);

CREATE INDEX skill_loads_by_skill ON skill_loads (skill, at);

-- Library changes with lineage. `body` is the skill after the change, so a rollback
-- restores the body before it; NULL after an archive or for a removed skill.
CREATE TABLE learn_entries (
  entry_id        TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('admit', 'narrow', 'reject', 'demote', 'archive', 'rollback', 'pin', 'lock')),
  skill           TEXT,
  candidate_id    TEXT REFERENCES candidates (candidate_id),
  parents         TEXT NOT NULL CHECK (json_valid(parents)),
  evidence        TEXT NOT NULL CHECK (json_valid(evidence)),
  body            TEXT,
  meta            TEXT CHECK (meta IS NULL OR json_valid(meta)),
  at              TEXT NOT NULL,
  rolled_back_by  TEXT
);

CREATE INDEX learn_entries_by_skill ON learn_entries (skill, at);

-- Capture's work list: finished Tickets and corrections waiting for the host's reflection.
CREATE TABLE capture_queue (
  item_id     TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('ticket', 'desk')),
  ref         TEXT NOT NULL,
  trigger     TEXT NOT NULL CHECK (trigger IN ('checker-recovery', 'multi-step', 'correction', 'fallback')),
  note        TEXT,
  claimed_at  TEXT,
  done_at     TEXT,
  result      TEXT CHECK (result IS NULL OR result IN ('captured', 'skipped', 'failed')),
  detail      TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (kind, ref, trigger)
);

-- One Consolidate per night, opened by the kernel clock at Policy `learner.consolidateAt`.
CREATE TABLE consolidate_runs (
  run_id      TEXT PRIMARY KEY,
  day         TEXT NOT NULL UNIQUE,
  state       TEXT NOT NULL CHECK (state IN ('due', 'running', 'done', 'skipped')),
  edits       INTEGER NOT NULL DEFAULT 0,
  summary     TEXT CHECK (summary IS NULL OR json_valid(summary)),
  opened_at   TEXT NOT NULL,
  claimed_at  TEXT,
  ended_at    TEXT
);
