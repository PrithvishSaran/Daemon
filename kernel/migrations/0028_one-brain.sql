-- One brain, many machines: the deployment's identity and epoch, machines by install id,
-- where a Ticket runs, the site link's keys, pairing codes and link periods, and the fingerprints of
-- the platform tokens each epoch connected.

-- One row. The epoch counts how often this state changed machines; a seal means it was handed on.
CREATE TABLE deployment (
  one              INTEGER PRIMARY KEY CHECK (one = 1),
  deployment_id    TEXT NOT NULL,
  epoch            INTEGER NOT NULL CHECK (epoch > 0),
  sealed_at        TEXT,
  sealed_for_epoch INTEGER,
  time_zone        TEXT NOT NULL,
  imported_from    TEXT,
  created_at       TEXT NOT NULL
);

-- A machine site is the install with that id; a repo site is on a machine.
ALTER TABLE sites ADD COLUMN install_id TEXT;
ALTER TABLE sites ADD COLUMN machine_id TEXT REFERENCES sites (site_id);
-- `win32` or `linux`: picks the shell hands command lines are composed for.
ALTER TABLE sites ADD COLUMN platform TEXT;
-- A repo site on a remote machine: what the site offered (`read` = copy mode only, `write`).
ALTER TABLE sites ADD COLUMN access TEXT CHECK (access IS NULL OR access IN ('read', 'write'));
CREATE UNIQUE INDEX sites_by_install ON sites (install_id) WHERE install_id IS NOT NULL;

-- The machine a Ticket's legs run on; NULL is this install's own machine.
ALTER TABLE tickets ADD COLUMN exec_site_id TEXT REFERENCES sites (site_id);

-- Public halves only: a backup carries no secret.
CREATE TABLE site_keys (
  key_id      TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL REFERENCES sites (site_id),
  public_key  TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT,
  reason      TEXT
);
CREATE INDEX site_keys_by_site ON site_keys (site_id);

-- Only the code's hash is kept; a code is single use, short-lived and dies after too many misses.
CREATE TABLE site_pairings (
  pairing_id  TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  code_hash   TEXT NOT NULL UNIQUE,
  thread_id   TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  used_at     TEXT,
  site_id     TEXT REFERENCES sites (site_id)
);

-- One row per link period; the open one has no closed_at. The hello's facts are kept for /sites.
CREATE TABLE site_links (
  link_id     TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL REFERENCES sites (site_id),
  opened_at   TEXT NOT NULL,
  closed_at   TEXT,
  reason      TEXT,
  skew_ms     INTEGER,
  hello       TEXT NOT NULL CHECK (json_valid(hello))
);
CREATE INDEX site_links_by_site ON site_links (site_id, opened_at);

-- The first 16 hex of sha256 of each platform token, with the epoch that connected it.
CREATE TABLE platform_tokens (
  platform    TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  first_at    TEXT NOT NULL,
  PRIMARY KEY (platform, fingerprint)
);

-- Probes on a remote machine also measure a folder's layout there; `egress` is the
-- Linux worker principal's tripwire.
CREATE TABLE probe_jobs_next (
  job_id      TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL REFERENCES sites (site_id),
  kind        TEXT NOT NULL CHECK (kind IN ('tools', 'layout', 'egress')),
  request     TEXT NOT NULL CHECK (json_valid(request)),
  state       TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  created_at  TEXT NOT NULL,
  claimed_at  TEXT,
  done_at     TEXT,
  detail      TEXT
);
INSERT INTO probe_jobs_next SELECT * FROM probe_jobs;
DROP TABLE probe_jobs;
ALTER TABLE probe_jobs_next RENAME TO probe_jobs;

-- Quota readings the broker took from the provider's response headers: a brain
-- with no Codex CLI logs learns its scale from its own traffic. One row per metered request.
CREATE TABLE quota_readings (
  request_id     TEXT PRIMARY KEY,
  at             TEXT NOT NULL,
  model          TEXT NOT NULL,
  primary_pct    REAL NOT NULL,
  window_minutes INTEGER NOT NULL,
  reset_at       INTEGER NOT NULL,
  input          INTEGER NOT NULL,
  cached         INTEGER NOT NULL,
  output         INTEGER NOT NULL
);
CREATE INDEX quota_readings_by_at ON quota_readings (at);

-- Where a day's scale came from: the owner's Codex CLI logs, or the broker's readings.
ALTER TABLE quota_scale ADD COLUMN source TEXT NOT NULL DEFAULT 'codex-log' CHECK (source IN ('codex-log', 'broker'));
