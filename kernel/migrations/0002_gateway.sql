-- Gateway: identity and intake.

CREATE TABLE persons (
  person_id    TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  class        TEXT NOT NULL CHECK (class IN ('owner', 'trusted', 'known', 'blocked')),
  created_at   TEXT NOT NULL
);

-- account_id is `platform:platformUserId`. No person yet means the sender is `unknown`.
CREATE TABLE accounts (
  account_id       TEXT PRIMARY KEY,
  platform         TEXT NOT NULL,
  platform_user_id TEXT NOT NULL,
  person_id        TEXT REFERENCES persons (person_id),
  display_name     TEXT,
  is_bot           INTEGER NOT NULL CHECK (is_bot IN (0, 1)),
  first_seen_at    TEXT NOT NULL
);

CREATE TABLE pairing_codes (
  code       TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (account_id),
  issued_at  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);

CREATE INDEX pairing_codes_by_account ON pairing_codes (account_id, issued_at);

-- thread_id is `platform:chatId[:threadId]`.
CREATE TABLE threads (
  thread_id          TEXT PRIMARY KEY,
  platform           TEXT NOT NULL,
  platform_chat_id   TEXT NOT NULL,
  platform_thread_id TEXT,
  kind               TEXT NOT NULL,
  title              TEXT,
  created_at         TEXT NOT NULL
);

CREATE TABLE thread_participants (
  thread_id  TEXT NOT NULL REFERENCES threads (thread_id),
  account_id TEXT NOT NULL REFERENCES accounts (account_id),
  PRIMARY KEY (thread_id, account_id)
);

CREATE TABLE envelopes (
  envelope_id         TEXT PRIMARY KEY,
  dedupe_key          TEXT NOT NULL UNIQUE,
  platform            TEXT NOT NULL,
  received_at         TEXT NOT NULL,
  account_id          TEXT NOT NULL REFERENCES accounts (account_id),
  thread_id           TEXT NOT NULL REFERENCES threads (thread_id),
  addressed           INTEGER NOT NULL CHECK (addressed IN (0, 1)),
  platform_message_id TEXT,
  reply_to_message_id TEXT,
  text                TEXT NOT NULL,
  quoted              TEXT NOT NULL CHECK (json_valid(quoted)),
  command_name        TEXT,
  command_args        TEXT,
  raw_path            TEXT NOT NULL
);

CREATE INDEX envelopes_by_account ON envelopes (account_id, received_at);
CREATE INDEX envelopes_by_thread ON envelopes (thread_id, received_at);

-- One Trigger per Envelope that passed the flood throttle. gate_result stays NULL until the gate
-- has run, so boot replay finds every Trigger the gate never saw.
CREATE TABLE triggers (
  trigger_id      TEXT PRIMARY KEY,
  envelope_id     TEXT NOT NULL UNIQUE REFERENCES envelopes (envelope_id),
  thread_id       TEXT NOT NULL REFERENCES threads (thread_id),
  account_id      TEXT NOT NULL REFERENCES accounts (account_id),
  sender_class    TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  gate_result     TEXT,
  gate_row        INTEGER,
  policy_revision INTEGER,
  decided_at      TEXT,
  -- Explicit Triggers are claimed by the host with a lease and marked delivered once handed to a
  -- Desk; an expired lease re-delivers after a host restart.
  claimed_at      TEXT,
  delivered_at    TEXT
);

CREATE INDEX triggers_undecided ON triggers (created_at) WHERE gate_result IS NULL;
CREATE INDEX triggers_for_host ON triggers (created_at) WHERE gate_result = 'explicit' AND delivered_at IS NULL;

-- Small kernel flags, e.g. the kill switch.
CREATE TABLE kernel_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
