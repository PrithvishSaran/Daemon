-- The evaluation lane.

-- The webhook hook that delivered an Envelope, if any (gate row 13).
ALTER TABLE envelopes ADD COLUMN webhook TEXT;

-- One Eval per offer of an `inferred` Trigger to the Router, under one Policy revision and the rules
-- it was considered for. A rules change discards a pending Eval and re-queues its Trigger as a new
-- Eval. A settled Eval never changes.
CREATE TABLE evals (
  eval_id          TEXT PRIMARY KEY,
  trigger_id       TEXT NOT NULL REFERENCES triggers (trigger_id),
  policy_revision  INTEGER NOT NULL REFERENCES policy_revisions (revision),
  -- The rules to judge, in order (JSON array of ids): every one exactly once.
  rule_ids         TEXT NOT NULL CHECK (json_valid(rule_ids)),
  state            TEXT NOT NULL CHECK (state IN ('pending', 'decided', 'discarded')),
  claimed_at       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  outcome          TEXT CHECK (outcome IN ('accept', 'would-accept', 'ignore', 'no-rule', 'failed')),
  judgements       TEXT CHECK (judgements IS NULL OR json_valid(judgements)),
  evidence         TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
  -- The matched rules whose mode decided the outcome (JSON array of ids).
  matched_rules    TEXT CHECK (matched_rules IS NULL OR json_valid(matched_rules)),
  title            TEXT,
  reason           TEXT,
  ticket_id        TEXT REFERENCES tickets (ticket_id),
  created_at       TEXT NOT NULL,
  decided_at       TEXT
);

CREATE UNIQUE INDEX evals_one_pending ON evals (trigger_id) WHERE state = 'pending';
CREATE INDEX evals_by_trigger ON evals (trigger_id);
CREATE INDEX evals_by_outcome ON evals (outcome, decided_at);

CREATE TRIGGER evals_settled BEFORE UPDATE ON evals WHEN OLD.state != 'pending'
BEGIN SELECT RAISE(ABORT, 'a settled eval is final'); END;
