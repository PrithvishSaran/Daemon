-- Tickets and Mandates. Stage is derived from the rows
-- below, never stored.

CREATE TABLE tickets (
  ticket_id          TEXT PRIMARY KEY,
  class              TEXT NOT NULL CHECK (class IN ('quick', 'task', 'campaign')),
  title              TEXT NOT NULL,
  requester_kind     TEXT NOT NULL CHECK (requester_kind IN ('person', 'routine', 'rule')),
  requester_id       TEXT NOT NULL,
  -- Where the result goes: a Thread, and the Person it is for (attention is counted per Person).
  thread_id          TEXT NOT NULL REFERENCES threads (thread_id),
  deliver_person_id  TEXT NOT NULL REFERENCES persons (person_id),
  -- `next` for explicit requests; routines may deliver as `digest`.
  severity           TEXT NOT NULL CHECK (severity IN ('next', 'digest')),
  -- Ticket 1──1 BookEntry: the open loop "daemon owes X" with its durable inbox.
  entry_id           TEXT NOT NULL UNIQUE REFERENCES book_entries (entry_id),
  source_trigger_id  TEXT REFERENCES triggers (trigger_id),
  -- One Ticket per key, ever: `trigger:<triggerId>`, `occurrence:<routine>:<id>`.
  idempotency_key    TEXT NOT NULL UNIQUE,
  -- Budgets: weekly-% of the allowance and wall minutes; NULL = no cap (owner).
  budget_pct         REAL CHECK (budget_pct IS NULL OR budget_pct > 0),
  budget_minutes     INTEGER CHECK (budget_minutes IS NULL OR budget_minutes > 0),
  -- `task` round cap; `quick` is always one round.
  max_rounds         INTEGER NOT NULL CHECK (max_rounds > 0),
  created_at         TEXT NOT NULL
);

CREATE INDEX tickets_by_thread ON tickets (thread_id, created_at);

-- Immutable: a scope change is a new Ticket.
CREATE TABLE mandates (
  ticket_id         TEXT PRIMARY KEY REFERENCES tickets (ticket_id),
  strength          TEXT NOT NULL CHECK (strength IN ('explicit', 'inferred', 'standing-order')),
  policy_revision   INTEGER NOT NULL REFERENCES policy_revisions (revision),
  scope             TEXT NOT NULL,
  sender_person_id  TEXT REFERENCES persons (person_id),
  matched_rules     TEXT NOT NULL CHECK (json_valid(matched_rules)),
  routine_id        TEXT,
  routine_revision  INTEGER,
  -- Hosts the egress proxy lets this Ticket's workers reach, JSON array.
  egress_allow      TEXT NOT NULL CHECK (json_valid(egress_allow)),
  granted_at        TEXT NOT NULL
);

CREATE TRIGGER mandates_no_update BEFORE UPDATE ON mandates
BEGIN SELECT RAISE(ABORT, 'mandates are immutable'); END;

-- Done criteria by contract revision: `quote` is an exact substring of the requester's
-- own words, checked by code; NULL means the criterion is shown as "(assumed)".
CREATE TABLE ticket_criteria (
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  rev        INTEGER NOT NULL CHECK (rev > 0),
  idx        INTEGER NOT NULL CHECK (idx >= 0),
  text       TEXT NOT NULL,
  quote      TEXT,
  PRIMARY KEY (ticket_id, rev, idx)
);

-- Threads a Ticket subscribes to: follow-ups there reach its inbox (gate rows 3, 4, 6).
CREATE TABLE ticket_threads (
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  thread_id  TEXT NOT NULL REFERENCES threads (thread_id),
  PRIMARY KEY (ticket_id, thread_id)
);

CREATE INDEX ticket_threads_by_thread ON ticket_threads (thread_id);

-- Stop, park, resume, revoke and notices: the records stage derivation reads.
CREATE TABLE ticket_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  kind       TEXT NOT NULL CHECK (kind IN ('stop', 'park', 'resume', 'revoked', 'notice', 'delivered')),
  reason     TEXT,
  actor      TEXT NOT NULL,
  at         TEXT NOT NULL
);

CREATE INDEX ticket_events_by_ticket ON ticket_events (ticket_id, seq);

CREATE TRIGGER ticket_events_no_update BEFORE UPDATE ON ticket_events
BEGIN SELECT RAISE(ABORT, 'ticket events are append-only'); END;

-- One worker session per leg (`quick`: one leg; `task`: one leg, several rounds; `campaign`: many).
CREATE TABLE legs (
  leg_id      TEXT PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets (ticket_id),
  number      INTEGER NOT NULL CHECK (number > 0),
  session_id  TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  UNIQUE (ticket_id, number)
);

-- Durable before anything acts on it. `crashed`, `stopped` and `budget` are written by
-- the relay, never by a worker.
CREATE TABLE leg_reports (
  leg_id        TEXT PRIMARY KEY REFERENCES legs (leg_id),
  ticket_id     TEXT NOT NULL REFERENCES tickets (ticket_id),
  status        TEXT NOT NULL CHECK (status IN ('continue', 'done', 'blocked', 'crashed', 'stopped', 'budget')),
  summary       TEXT NOT NULL,
  evidence      TEXT NOT NULL CHECK (json_valid(evidence)),
  next          TEXT NOT NULL CHECK (json_valid(next)),
  blocker       TEXT,
  human_action  TEXT,
  unreadable    TEXT NOT NULL CHECK (json_valid(unreadable)),
  rounds        INTEGER NOT NULL CHECK (rounds >= 0),
  -- The newest `ticket_events.seq` when this report was stored: orders reports against events.
  after_event_seq INTEGER NOT NULL,
  at            TEXT NOT NULL
);

CREATE INDEX leg_reports_by_ticket ON leg_reports (ticket_id, at);

-- A note that reached a Ticket from a Trigger remembers it, so the worker can hand it back
--; a question can belong to a Ticket (stage `waiting-person`).
ALTER TABLE book_inbox ADD COLUMN source_trigger_id TEXT REFERENCES triggers (trigger_id);
ALTER TABLE questions ADD COLUMN ticket_id TEXT REFERENCES tickets (ticket_id);
