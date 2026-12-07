-- Edits from chat.

-- Files sent with an outbox item: JSON [{ path, name }]. Only the kernel sets it (never host RPC),
-- so no model can make daemon attach an arbitrary file.
ALTER TABLE outbox_items ADD COLUMN attachments TEXT CHECK (attachments IS NULL OR json_valid(attachments));

-- One proposed edit: the patch the owner sees attached is the patch that gets applied (sha256).
CREATE TABLE edits (
  edit_id        TEXT PRIMARY KEY,
  trigger_id     TEXT NOT NULL REFERENCES triggers (trigger_id),
  thread_id      TEXT NOT NULL REFERENCES threads (thread_id),
  repo           TEXT NOT NULL,
  path           TEXT NOT NULL,
  summary        TEXT NOT NULL,
  patch_path     TEXT NOT NULL,
  patch_sha256   TEXT NOT NULL,
  outbox_item_id TEXT REFERENCES outbox_items (item_id),
  state          TEXT NOT NULL CHECK (state IN ('proposed', 'applied', 'discarded', 'failed')),
  result         TEXT,
  created_at     TEXT NOT NULL,
  decided_at     TEXT
);
