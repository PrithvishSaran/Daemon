-- Foundation: Policy revisions, the append-only ledger, and the learned quota scale.

CREATE TABLE policy_revisions (
  revision   INTEGER PRIMARY KEY CHECK (revision > 0),
  author     TEXT NOT NULL,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  document   TEXT NOT NULL CHECK (json_valid(document))
);

CREATE TRIGGER policy_revisions_no_update BEFORE UPDATE ON policy_revisions
BEGIN SELECT RAISE(ABORT, 'policy revisions are immutable'); END;

CREATE TRIGGER policy_revisions_no_delete BEFORE DELETE ON policy_revisions
BEGIN SELECT RAISE(ABORT, 'policy revisions are immutable'); END;

CREATE TABLE ledger (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  id      TEXT NOT NULL UNIQUE,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL,
  actor   TEXT NOT NULL,
  subject TEXT,
  data    TEXT CHECK (data IS NULL OR json_valid(data))
);

CREATE INDEX ledger_by_kind ON ledger (kind, seq);

CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger
BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;

CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger
BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;

-- Learned primary-% per credit, per UTC day; model '*' is the pooled scale.
CREATE TABLE quota_scale (
  day         TEXT NOT NULL,
  model       TEXT NOT NULL,
  scale       REAL NOT NULL CHECK (scale >= 0),
  credits     REAL NOT NULL CHECK (credits >= 0),
  primary_pct REAL NOT NULL CHECK (primary_pct >= 0),
  computed_at TEXT NOT NULL,
  PRIMARY KEY (day, model)
);
