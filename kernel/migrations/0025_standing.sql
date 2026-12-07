-- Standing answers: every answered question of a keyed class, so the kernel can count
-- identical answers and offer "Always". The standing answers themselves are Policy.
CREATE TABLE decision_log (
  decision_id  TEXT PRIMARY KEY,
  class        TEXT NOT NULL CHECK (class IN ('folder-mode', 'fetch-host')),
  key          TEXT NOT NULL,
  answer       TEXT NOT NULL,
  question_id  TEXT,
  at           TEXT NOT NULL
);
CREATE INDEX decision_log_by_key ON decision_log (class, key, at);
