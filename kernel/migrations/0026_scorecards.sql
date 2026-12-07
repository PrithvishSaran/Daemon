-- The weekly scorecard: one row a week, the numbers as computed, kept forever.
CREATE TABLE scorecards (
  week        TEXT PRIMARY KEY,
  data        TEXT NOT NULL CHECK (json_valid(data)),
  created_at  TEXT NOT NULL
);
