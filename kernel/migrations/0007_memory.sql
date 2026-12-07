-- Memory, Level 0. Owner only.

-- Captured, redacted conversation text: the owner's own words and daemon's delivered replies to them.
CREATE TABLE mem_messages (
  id          TEXT PRIMARY KEY,
  person_id   TEXT NOT NULL REFERENCES persons (person_id),
  thread_id   TEXT NOT NULL,
  -- `envelope:<id>` or `outbox:<id>`: where the text came from; unique, so capture is idempotent.
  source      TEXT NOT NULL UNIQUE,
  session_id  TEXT,
  at          TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('person', 'agent')),
  text        TEXT NOT NULL
);

CREATE INDEX mem_messages_by_person ON mem_messages (person_id, at);

CREATE VIRTUAL TABLE mem_messages_fts USING fts5(text, content='mem_messages', content_rowid='rowid', tokenize='porter unicode61');

CREATE TRIGGER mem_messages_ai AFTER INSERT ON mem_messages BEGIN
  INSERT INTO mem_messages_fts (rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER mem_messages_ad AFTER DELETE ON mem_messages BEGIN
  INSERT INTO mem_messages_fts (mem_messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER mem_messages_no_update BEFORE UPDATE ON mem_messages
BEGIN SELECT RAISE(ABORT, 'captured messages are not edited; forget deletes them'); END;

-- Every remembered statement about a person. Level 0 writes `pinned` and `stated`, verbatim.
CREATE TABLE mem_facts (
  id            TEXT PRIMARY KEY,
  person_id     TEXT NOT NULL REFERENCES persons (person_id),
  kind          TEXT NOT NULL CHECK (kind IN ('pinned', 'stated', 'explicit', 'deductive', 'inductive')),
  text          TEXT NOT NULL,
  keywords      TEXT NOT NULL DEFAULT '',
  -- JSON [{ messageId, quote }]
  evidence      TEXT NOT NULL CHECK (json_valid(evidence)),
  -- JSON [factId] for deductive/inductive facts
  premises      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(premises)),
  confidence    TEXT,
  origin        TEXT NOT NULL CHECK (origin IN ('command', 'pattern', 'deriver', 'dream')),
  status        TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'suppressed')),
  superseded_by TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  uses          INTEGER NOT NULL DEFAULT 0,
  harmful       INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX mem_facts_by_person ON mem_facts (person_id, status, kind);

CREATE VIRTUAL TABLE mem_facts_fts USING fts5(text, keywords, content='mem_facts', content_rowid='rowid', tokenize='porter unicode61');

CREATE TRIGGER mem_facts_ai AFTER INSERT ON mem_facts BEGIN
  INSERT INTO mem_facts_fts (rowid, text, keywords) VALUES (new.rowid, new.text, new.keywords);
END;
CREATE TRIGGER mem_facts_ad AFTER DELETE ON mem_facts BEGIN
  INSERT INTO mem_facts_fts (mem_facts_fts, rowid, text, keywords) VALUES ('delete', old.rowid, old.text, old.keywords);
END;
CREATE TRIGGER mem_facts_au AFTER UPDATE OF text, keywords ON mem_facts BEGIN
  INSERT INTO mem_facts_fts (mem_facts_fts, rowid, text, keywords) VALUES ('delete', old.rowid, old.text, old.keywords);
  INSERT INTO mem_facts_fts (rowid, text, keywords) VALUES (new.rowid, new.text, new.keywords);
END;

-- Episode summaries (dsh compaction summaries at Level 0, deriver summaries at Level 1).
CREATE TABLE mem_episodes (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  person_ids TEXT NOT NULL CHECK (json_valid(person_ids)),
  summary    TEXT NOT NULL,
  from_seq   INTEGER,
  to_seq     INTEGER,
  at         TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('compaction', 'deriver'))
);

CREATE VIRTUAL TABLE mem_episodes_fts USING fts5(summary, content='mem_episodes', content_rowid='rowid', tokenize='porter unicode61');

CREATE TRIGGER mem_episodes_ai AFTER INSERT ON mem_episodes BEGIN
  INSERT INTO mem_episodes_fts (rowid, summary) VALUES (new.rowid, new.summary);
END;
CREATE TRIGGER mem_episodes_ad AFTER DELETE ON mem_episodes BEGIN
  INSERT INTO mem_episodes_fts (mem_episodes_fts, rowid, summary) VALUES ('delete', old.rowid, old.summary);
END;

-- The short stable profile per person (≤ 15 lines), rebuilt by rule whenever a fact changes.
CREATE TABLE mem_cards (
  person_id  TEXT PRIMARY KEY REFERENCES persons (person_id),
  lines      TEXT NOT NULL CHECK (json_valid(lines)),
  revision   INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('rules', 'dream'))
);

-- /forget leaves its terms here, so nothing re-learns or recalls what was forgotten.
CREATE TABLE suppressions (
  id         TEXT PRIMARY KEY,
  person_id  TEXT NOT NULL REFERENCES persons (person_id),
  term       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (person_id, term)
);

-- Capture position per source stream (e.g. `kernel:outbox`, the last delivered outbox seq read).
CREATE TABLE capture_cursors (
  session_id TEXT PRIMARY KEY,
  sent       INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- A /forget waiting for the owner's Confirm button.
CREATE TABLE forget_requests (
  question_id TEXT PRIMARY KEY REFERENCES questions (question_id),
  person_id   TEXT NOT NULL REFERENCES persons (person_id),
  trigger_id  TEXT NOT NULL,
  terms       TEXT NOT NULL CHECK (json_valid(terms)),
  fact_ids    TEXT NOT NULL CHECK (json_valid(fact_ids)),
  message_ids TEXT NOT NULL CHECK (json_valid(message_ids)),
  done_at     TEXT
);

