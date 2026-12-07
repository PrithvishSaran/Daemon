-- Policy changes proposed from the owner's Desk: stored with the exact patch the owner was shown,
-- applied only on the owner's Apply press (a new Policy revision, author `owner-button`).
CREATE TABLE policy_changes (
  change_id       TEXT PRIMARY KEY,
  trigger_id      TEXT NOT NULL REFERENCES triggers (trigger_id),
  thread_id       TEXT NOT NULL REFERENCES threads (thread_id),
  summary         TEXT NOT NULL,
  patch           TEXT NOT NULL CHECK (json_valid(patch)),
  base_revision   INTEGER NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('proposed', 'applied', 'discarded', 'failed')),
  revision        INTEGER,
  result          TEXT,
  outbox_item_id  TEXT,
  created_at      TEXT NOT NULL,
  decided_at      TEXT
);
