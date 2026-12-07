-- Desk: one dsh session per conversation burst.

-- desk_key is the Thread for a DM, or `<threadId>~<personId>` in a shared channel.
CREATE TABLE desk_bindings (
  desk_key        TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads (thread_id),
  person_id       TEXT,
  session_id      TEXT NOT NULL,
  rotation        INTEGER NOT NULL CHECK (rotation > 0),
  started_at      TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  message_count   INTEGER NOT NULL,
  -- Set by /new: the next message starts a fresh session.
  rotate_next     INTEGER NOT NULL DEFAULT 0 CHECK (rotate_next IN (0, 1))
);

-- The session a Trigger was routed to, so a Trigger offered again after a host crash lands in the
-- same session instead of counting twice.
ALTER TABLE triggers ADD COLUMN desk_session_id TEXT;
ALTER TABLE triggers ADD COLUMN desk_fresh INTEGER;
