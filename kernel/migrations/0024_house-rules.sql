-- House rules and lesson cards: short rules the owner approved in their exact wording,
-- pushed into briefs, on probation by code; the cards that offered them; the owner's feedback.
CREATE TABLE house_rules (
  rule_id       TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  text          TEXT NOT NULL,
  surface       TEXT NOT NULL CHECK (surface IN ('work', 'chat')),
  scope         TEXT NOT NULL CHECK (json_valid(scope)),
  status        TEXT NOT NULL CHECK (status IN ('trial', 'active', 'suspended', 'archived')),
  source        TEXT NOT NULL CHECK (source IN ('teach', 'card', 'pinned')),
  card_id       TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- Every change of a rule, with its text after the change: the rule's lineage and what a rollback restores.
CREATE TABLE rule_events (
  event_id   TEXT PRIMARY KEY,
  rule_id    TEXT NOT NULL REFERENCES house_rules (rule_id),
  kind       TEXT NOT NULL CHECK (kind IN ('kept', 'refined', 'promoted', 'suspended', 'restored', 'expired', 'rolled-back')),
  text       TEXT NOT NULL,
  status     TEXT NOT NULL,
  detail     TEXT,
  at         TEXT NOT NULL
);

-- Probation evidence: one mark per rule and Ticket or Desk burst.
CREATE TABLE rule_marks (
  rule_id   TEXT NOT NULL REFERENCES house_rules (rule_id),
  ref_kind  TEXT NOT NULL CHECK (ref_kind IN ('ticket', 'burst')),
  ref       TEXT NOT NULL,
  mark      TEXT NOT NULL CHECK (mark IN ('good', 'harm')),
  at        TEXT NOT NULL,
  PRIMARY KEY (rule_id, ref_kind, ref)
);

CREATE TABLE lesson_cards (
  card_id        TEXT PRIMARY KEY,
  origin         TEXT NOT NULL CHECK (origin IN ('correction', 'propose', 'agent', 'pinned')),
  text           TEXT NOT NULL,
  surface        TEXT NOT NULL CHECK (surface IN ('work', 'chat')),
  scope          TEXT NOT NULL CHECK (json_valid(scope)),
  state          TEXT NOT NULL CHECK (state IN ('staged', 'offered', 'kept', 'discarded', 'expired')),
  replaces       TEXT,
  thread_id      TEXT,
  outbox_item_id TEXT,
  episode_id     TEXT,
  created_at     TEXT NOT NULL,
  offered_at     TEXT,
  decided_at     TEXT
);
CREATE INDEX lesson_cards_by_state ON lesson_cards (state, created_at);

-- Which house rules each owner Desk session was shown (the chat surface's exposures).
CREATE TABLE desk_briefs (
  session_id  TEXT PRIMARY KEY,
  rule_ids    TEXT NOT NULL CHECK (json_valid(rule_ids)),
  at          TEXT NOT NULL
);

-- The owner's thumbs on daemon's messages and their corrections, bound by code to a Ticket or burst.
CREATE TABLE feedback (
  feedback_id     TEXT PRIMARY KEY,
  value           TEXT NOT NULL CHECK (value IN ('up', 'down')),
  source          TEXT NOT NULL CHECK (source IN ('reaction', 'command')),
  outbox_item_id  TEXT,
  ticket_id       TEXT,
  burst           TEXT,
  at              TEXT NOT NULL
);
CREATE INDEX feedback_by_ticket ON feedback (ticket_id);
CREATE INDEX feedback_by_burst ON feedback (burst);
