-- Routines and digests: standing orders compiled from
-- <OS_HOME>/routines/*.md onto the kernel clock, and the daily digest per Person.

-- One row per routine file; `revision` grows whenever the file's content changes.
CREATE TABLE routines (
  routine_id       TEXT PRIMARY KEY,
  revision         INTEGER NOT NULL CHECK (revision > 0),
  content_hash     TEXT NOT NULL,
  spec             TEXT NOT NULL CHECK (json_valid(spec)),
  -- 0 when the file is gone or fails to compile; its occurrences stop.
  enabled          INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  -- Occurrences at or before this instant have been handled (run, caught up, or skipped).
  checked_through  TEXT NOT NULL,
  compiled_at      TEXT NOT NULL
);

-- Each scheduled occurrence, exactly once (occurrence-id idempotency). `missed` ones got a
-- catch-up line instead of a run (they fell due while the machine slept or the kernel was down).
CREATE TABLE routine_occurrences (
  routine_id     TEXT NOT NULL REFERENCES routines (routine_id),
  occurrence_at  TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('ran', 'missed', 'skipped')),
  ticket_id      TEXT REFERENCES tickets (ticket_id),
  reason         TEXT,
  at             TEXT NOT NULL,
  PRIMARY KEY (routine_id, occurrence_at)
);

-- The digest that carried a `digest`-severity item; the item itself is never sent alone.
ALTER TABLE outbox_items ADD COLUMN folded_into TEXT REFERENCES outbox_items (item_id);

-- One digest per Person per local day.
CREATE TABLE digest_runs (
  person_id  TEXT NOT NULL REFERENCES persons (person_id),
  day        TEXT NOT NULL,
  item_id    TEXT REFERENCES outbox_items (item_id),
  folded     INTEGER NOT NULL,
  at         TEXT NOT NULL,
  PRIMARY KEY (person_id, day)
);
