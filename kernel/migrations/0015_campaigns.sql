-- Campaigns: the contract and task ledger proposed through the
-- baton RPC, checker runs, the context keeper's records, checker bearers, and two new leg outcomes.

-- `contract.json` by revision. Proposed by the planner leg; frozen and hashed at the checker's
-- sign-off (`signed_at`), after which no row of that revision can change.
CREATE TABLE baton_contracts (
  ticket_id     TEXT NOT NULL REFERENCES tickets (ticket_id),
  rev           INTEGER NOT NULL CHECK (rev > 0),
  contract      TEXT NOT NULL CHECK (json_valid(contract)),
  sha256        TEXT NOT NULL,
  proposed_leg  INTEGER NOT NULL,
  proposed_at   TEXT NOT NULL,
  signed_at     TEXT,
  signed_by     TEXT,
  PRIMARY KEY (ticket_id, rev)
);

CREATE TRIGGER baton_contracts_frozen BEFORE UPDATE ON baton_contracts
WHEN OLD.signed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a signed contract is frozen'); END;

CREATE TRIGGER baton_contracts_no_delete_signed BEFORE DELETE ON baton_contracts
WHEN OLD.signed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a signed contract is frozen'); END;

-- `tasks.json`: the ordered ledger. `passes` is set only through the checker path: the
-- trigger refuses any update that sets it without a check id in `checked_by`.
CREATE TABLE baton_tasks (
  ticket_id   TEXT NOT NULL REFERENCES tickets (ticket_id),
  task_id     TEXT NOT NULL,
  title       TEXT NOT NULL,
  priority    INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
  criteria    TEXT NOT NULL CHECK (json_valid(criteria)),
  passes      INTEGER NOT NULL DEFAULT 0 CHECK (passes IN (0, 1)),
  evidence    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence)),
  checked_by  TEXT,
  checked_at  TEXT,
  source      TEXT NOT NULL CHECK (source IN ('planner', 'worker', 'checker')),
  added_leg   INTEGER NOT NULL,
  added_at    TEXT NOT NULL,
  PRIMARY KEY (ticket_id, task_id)
);

CREATE TRIGGER baton_tasks_passes_by_checker BEFORE UPDATE OF passes ON baton_tasks
WHEN NEW.passes = 1 AND (NEW.checked_by IS NULL OR NEW.checked_by NOT LIKE 'check:%')
BEGIN SELECT RAISE(ABORT, 'only the checker sets passes'); END;

CREATE TRIGGER baton_tasks_no_insert_passing BEFORE INSERT ON baton_tasks
WHEN NEW.passes = 1
BEGIN SELECT RAISE(ABORT, 'only the checker sets passes'); END;

-- One checker run: `signoff` reviews a proposed contract, `verdict` judges the work
-- against the signed one. Open while `ended_at` is NULL (stage `checking`). `report` is the
-- CheckReport: code results of executable criteria, the checker's verdicts, and code overrides.
CREATE TABLE checks (
  check_id      TEXT PRIMARY KEY,
  ticket_id     TEXT NOT NULL REFERENCES tickets (ticket_id),
  kind          TEXT NOT NULL CHECK (kind IN ('signoff', 'verdict')),
  after_leg     INTEGER NOT NULL,
  contract_rev  INTEGER NOT NULL,
  -- The contract text the check reviewed: sign-off freezes exactly this.
  contract_sha256 TEXT NOT NULL,
  head          TEXT,
  opened_at     TEXT NOT NULL,
  started_at    TEXT,
  ended_at      TEXT,
  result        TEXT CHECK (result IS NULL OR result IN ('pass', 'fail', 'error')),
  -- What the checker submitted through `checker_verdict`; judged by code at completion.
  verdict       TEXT CHECK (verdict IS NULL OR json_valid(verdict)),
  report        TEXT CHECK (report IS NULL OR json_valid(report)),
  audit         INTEGER NOT NULL DEFAULT 0 CHECK (audit IN (0, 1))
);

CREATE INDEX checks_by_ticket ON checks (ticket_id, opened_at);
CREATE INDEX checks_open ON checks (ended_at) WHERE ended_at IS NULL;

-- Context keeper: each compaction a leg reports, and the latest memory flush.
CREATE TABLE baton_compactions (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  leg        INTEGER NOT NULL,
  at         TEXT NOT NULL
);

CREATE TABLE baton_flushes (
  ticket_id  TEXT PRIMARY KEY REFERENCES tickets (ticket_id),
  leg        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  at         TEXT NOT NULL
);

-- A bearer is a worker's or a checker's: the checker's reaches only its narrow view and the verdict.
ALTER TABLE leg_bearers ADD COLUMN role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('worker', 'checker'));

-- Two new leg outcomes: `interrupted` (the host restarted under the leg; not a crash) and `stalled`
-- (the watchdog cancelled it; counts as a crash). SQLite cannot widen a CHECK, so the table is rebuilt.
CREATE TABLE leg_reports_v2 (
  leg_id        TEXT PRIMARY KEY REFERENCES legs (leg_id),
  ticket_id     TEXT NOT NULL REFERENCES tickets (ticket_id),
  status        TEXT NOT NULL CHECK (status IN ('continue', 'done', 'blocked', 'crashed', 'stopped', 'budget', 'interrupted', 'stalled')),
  summary       TEXT NOT NULL,
  evidence      TEXT NOT NULL CHECK (json_valid(evidence)),
  next          TEXT NOT NULL CHECK (json_valid(next)),
  blocker       TEXT,
  human_action  TEXT,
  unreadable    TEXT NOT NULL CHECK (json_valid(unreadable)),
  rounds        INTEGER NOT NULL CHECK (rounds >= 0),
  after_event_seq INTEGER NOT NULL,
  at            TEXT NOT NULL
);

INSERT INTO leg_reports_v2 SELECT * FROM leg_reports;
DROP TABLE leg_reports;
ALTER TABLE leg_reports_v2 RENAME TO leg_reports;
CREATE INDEX leg_reports_by_ticket ON leg_reports (ticket_id, at);
