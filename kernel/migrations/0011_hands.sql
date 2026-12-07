-- Hands world, kernel side: per-leg bearers, the baton
-- records workers propose through schema-checked RPC, and every egress proxy request.

-- One bearer per leg: reaches only its Ticket's baton RPC and proxy, and dies with the leg. Only its
-- hash is stored; the plaintext exists in the host (to hand to the child) and in the child.
CREATE TABLE leg_bearers (
  token_hash  TEXT PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets (ticket_id),
  leg         INTEGER NOT NULL CHECK (leg > 0),
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE INDEX leg_bearers_by_ticket ON leg_bearers (ticket_id, leg);

-- `baton_progress_append`: an append-only log per Ticket (`progress.md`).
CREATE TABLE baton_progress (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  leg        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  at         TEXT NOT NULL
);

CREATE INDEX baton_progress_by_ticket ON baton_progress (ticket_id, seq);

CREATE TRIGGER baton_progress_no_update BEFORE UPDATE ON baton_progress
BEGIN SELECT RAISE(ABORT, 'baton progress is append-only'); END;

-- `baton_handoff`: the leg's last word (`handoff.json`); the relay turns it into the
-- LegReport. One per leg; a later call in the same leg replaces it until the leg ends.
CREATE TABLE baton_handoffs (
  ticket_id  TEXT NOT NULL REFERENCES tickets (ticket_id),
  leg        INTEGER NOT NULL,
  handoff    TEXT NOT NULL CHECK (json_valid(handoff)),
  at         TEXT NOT NULL,
  PRIMARY KEY (ticket_id, leg)
);

-- Every hands-world proxy request. `path_hash` only for plain HTTP; a CONNECT
-- tunnel shows the host alone.
CREATE TABLE egress_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  ticket_id   TEXT,
  method      TEXT NOT NULL,
  host        TEXT NOT NULL,
  port        INTEGER NOT NULL,
  path_hash   TEXT,
  bytes_up    INTEGER NOT NULL DEFAULT 0,
  bytes_down  INTEGER NOT NULL DEFAULT 0,
  allowed     INTEGER NOT NULL CHECK (allowed IN (0, 1)),
  reason      TEXT
);

CREATE INDEX egress_log_by_ticket ON egress_log (ticket_id, seq);
