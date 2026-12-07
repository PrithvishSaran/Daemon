-- Budget meter: every model request's usage, converted to weekly-%
-- of the subscription allowance at the time it was recorded.

CREATE TABLE spend (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  -- One row per provider request; the host's id makes a retried report harmless.
  request_id  TEXT NOT NULL UNIQUE,
  at          TEXT NOT NULL,
  -- Local calendar day (`YYYY-MM-DD`), the scope of the daily caps.
  day         TEXT NOT NULL,
  ticket_id   TEXT REFERENCES tickets (ticket_id),
  role        TEXT NOT NULL,
  model       TEXT NOT NULL,
  input       INTEGER NOT NULL CHECK (input >= 0),
  cached      INTEGER NOT NULL CHECK (cached >= 0 AND cached <= input),
  output      INTEGER NOT NULL CHECK (output >= 0),
  -- NULL when the model has no published price (it is then metered by tokens only).
  credits     REAL CHECK (credits IS NULL OR credits >= 0),
  -- credits × scale × weekly/primary; NULL without a price or a learned scale.
  weekly_pct  REAL CHECK (weekly_pct IS NULL OR weekly_pct >= 0),
  scale       REAL,
  source      TEXT NOT NULL CHECK (source IN ('broker', 'desk', 'host'))
);

CREATE INDEX spend_by_ticket ON spend (ticket_id) WHERE ticket_id IS NOT NULL;
CREATE INDEX spend_by_day ON spend (day, role);

CREATE TRIGGER spend_no_update BEFORE UPDATE ON spend
BEGIN SELECT RAISE(ABORT, 'spend records are append-only'); END;
