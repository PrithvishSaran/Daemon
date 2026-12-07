-- Sites and field notes: the machine and each attached or adopted folder,
-- typed facts measured by code with an expiry, probes the host runs in the hands world, and the
-- brief every worker session was shown.
CREATE TABLE sites (
  site_id        TEXT PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE,
  kind           TEXT NOT NULL CHECK (kind IN ('machine', 'repo')),
  path           TEXT UNIQUE,
  adopted        INTEGER NOT NULL DEFAULT 0,
  manifest_hash  TEXT,
  probed_at      TEXT,
  created_at     TEXT NOT NULL,
  retired_at     TEXT
);

CREATE TABLE site_facts (
  fact_id      TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL REFERENCES sites (site_id),
  kind         TEXT NOT NULL CHECK (kind IN ('os', 'shell', 'tool', 'layout', 'command', 'limit')),
  key          TEXT NOT NULL,
  value        TEXT NOT NULL CHECK (json_valid(value)),
  source       TEXT NOT NULL CHECK (source IN ('probe', 'declared', 'observed', 'verified')),
  status       TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  seen         INTEGER NOT NULL DEFAULT 1,
  observed_at  TEXT NOT NULL,
  verified_at  TEXT,
  expires_at   TEXT,
  retired_at   TEXT
);
CREATE UNIQUE INDEX site_facts_live ON site_facts (site_id, kind, key) WHERE status = 'active';

-- What legs ran into, before it is a fact: a limit class becomes a fact after `sites.limitAfter` legs.
CREATE TABLE site_sightings (
  site_id    TEXT NOT NULL REFERENCES sites (site_id),
  kind       TEXT NOT NULL CHECK (kind IN ('limit', 'tool-missing', 'command')),
  key        TEXT NOT NULL,
  leg_id     TEXT NOT NULL,
  seen_at    TEXT NOT NULL,
  PRIMARY KEY (site_id, kind, key, leg_id)
);

-- Fixed-template probes the host runs through the hands daemon's `probe` op (no free command line).
CREATE TABLE probe_jobs (
  job_id      TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL REFERENCES sites (site_id),
  kind        TEXT NOT NULL CHECK (kind IN ('tools')),
  request     TEXT NOT NULL CHECK (json_valid(request)),
  state       TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  created_at  TEXT NOT NULL,
  claimed_at  TEXT,
  done_at     TEXT,
  detail      TEXT
);

CREATE TABLE leg_briefs (
  brief_id     TEXT PRIMARY KEY,
  ticket_id    TEXT NOT NULL REFERENCES tickets (ticket_id),
  session      TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('worker', 'checker')),
  site_id      TEXT REFERENCES sites (site_id),
  fact_ids     TEXT NOT NULL CHECK (json_valid(fact_ids)),
  rule_ids     TEXT NOT NULL CHECK (json_valid(rule_ids)),
  tokens       INTEGER NOT NULL,
  hash         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  UNIQUE (ticket_id, session)
);

ALTER TABLE tickets ADD COLUMN site_id TEXT REFERENCES sites (site_id);
-- The worker's own dsh session id, so code can read that leg's session log.
ALTER TABLE legs ADD COLUMN dsh_session_id TEXT;
