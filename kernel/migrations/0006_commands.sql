-- Chat commands and chat answerers.

-- Per-Person settings a person sets from chat: quiet hours (`HH:MM` local; may wrap past midnight)
-- and the home Thread for alerts and digests.
CREATE TABLE person_settings (
  person_id      TEXT PRIMARY KEY REFERENCES persons (person_id),
  quiet_from     TEXT CHECK (quiet_from IS NULL OR quiet_from GLOB '[0-2][0-9]:[0-5][0-9]'),
  quiet_to       TEXT CHECK (quiet_to IS NULL OR quiet_to GLOB '[0-2][0-9]:[0-5][0-9]'),
  home_thread_id TEXT REFERENCES threads (thread_id),
  updated_at     TEXT NOT NULL
);

-- A question put to a person in chat for a host answerer (approval or user question). Only
-- `answerer_person_id` can answer it; an unanswered question expires and the host fails closed.
CREATE TABLE questions (
  question_id        TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('approval', 'question')),
  thread_id          TEXT NOT NULL REFERENCES threads (thread_id),
  answerer_person_id TEXT NOT NULL REFERENCES persons (person_id),
  text               TEXT NOT NULL,
  options            TEXT NOT NULL CHECK (json_valid(options)),
  allow_text         INTEGER NOT NULL CHECK (allow_text IN (0, 1)),
  outbox_item_id     TEXT REFERENCES outbox_items (item_id),
  state              TEXT NOT NULL CHECK (state IN ('open', 'answered', 'expired', 'cancelled')),
  answer_option      TEXT,
  answer_text        TEXT,
  answered_by        TEXT,
  asked_at           TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  closed_at          TEXT
);

CREATE INDEX questions_open_by_thread ON questions (thread_id, asked_at) WHERE state = 'open';
