-- Outbox: store, then send.

CREATE TABLE outbox_items (
  seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id              TEXT NOT NULL UNIQUE,
  thread_id            TEXT NOT NULL REFERENCES threads (thread_id),
  purpose              TEXT NOT NULL CHECK (purpose IN ('ack', 'answer', 'result', 'question', 'pairing', 'digest', 'alert')),
  severity             TEXT NOT NULL CHECK (severity IN ('interrupt', 'next', 'digest')),
  text                 TEXT NOT NULL,
  buttons              TEXT CHECK (buttons IS NULL OR json_valid(buttons)),
  reply_to_envelope_id TEXT REFERENCES envelopes (envelope_id),
  ticket_id            TEXT,
  idempotency_key      TEXT NOT NULL UNIQUE,
  state                TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'held')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      TEXT NOT NULL,
  recovered            INTEGER NOT NULL DEFAULT 0 CHECK (recovered IN (0, 1)),
  last_error           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE INDEX outbox_open_by_thread ON outbox_items (thread_id, seq) WHERE state NOT IN ('sent', 'failed');

CREATE TABLE delivery_receipts (
  item_id             TEXT PRIMARY KEY REFERENCES outbox_items (item_id),
  platform_message_id TEXT NOT NULL,
  delivered_at        TEXT NOT NULL
);
