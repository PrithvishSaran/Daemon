-- Book: open loops both ways and decisions, each with an exact quote.

-- kind, from the speaker's side: `agent-owes` (daemon owes the Person: a request or a reminder),
-- `person-owes` (the Person promised something to someone), `owed-to-person` (someone owes the
-- Person), `decision` (something the Person decided).
CREATE TABLE book_entries (
  entry_id           TEXT PRIMARY KEY,
  person_id          TEXT NOT NULL REFERENCES persons (person_id),
  kind               TEXT NOT NULL CHECK (kind IN ('agent-owes', 'person-owes', 'owed-to-person', 'decision')),
  -- The other party when the text names one ("Sam", "the landlord"); NULL when it is daemon or unnamed.
  counterparty       TEXT,
  what               TEXT NOT NULL,
  -- Exact substring of the source message; never paraphrased.
  quote              TEXT NOT NULL,
  source_envelope_id TEXT REFERENCES envelopes (envelope_id),
  thread_id          TEXT NOT NULL REFERENCES threads (thread_id),
  -- Parsed by code: `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM` local time; due_text is the words it came from.
  due_at             TEXT,
  due_text           TEXT,
  origin             TEXT NOT NULL CHECK (origin IN ('rule', 'desk', 'ticket')),
  ticket_id          TEXT,
  status             TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  created_at         TEXT NOT NULL,
  closed_at          TEXT,
  UNIQUE (source_envelope_id, quote)
);

CREATE INDEX book_open_by_person ON book_entries (person_id, due_at) WHERE status = 'open';

CREATE TABLE book_events (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL REFERENCES book_entries (entry_id),
  kind     TEXT NOT NULL CHECK (kind IN ('created', 'note', 'closed')),
  actor    TEXT NOT NULL,
  text     TEXT,
  at       TEXT NOT NULL
);

CREATE INDEX book_events_by_entry ON book_events (entry_id, seq);

CREATE TRIGGER book_events_no_update BEFORE UPDATE ON book_events
BEGIN SELECT RAISE(ABORT, 'book events are append-only'); END;

-- Durable per-entry inbox: notes wait here until whoever works the entry (a Ticket's next leg)
-- has seen them.
CREATE TABLE book_inbox (
  note_id  TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES book_entries (entry_id),
  actor    TEXT NOT NULL,
  text     TEXT NOT NULL,
  at       TEXT NOT NULL,
  seen_at  TEXT
);

CREATE INDEX book_inbox_unseen ON book_inbox (entry_id, at) WHERE seen_at IS NULL;
