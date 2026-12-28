-- Krikbuzz Live — Demo Match Cycles & Multi-Cycle Prediction Uniqueness (003_demo_cycles_and_history.sql)
-- Preserves all existing match and prediction rows while allowing fans to predict
-- the same over number again when the looping `demo` match starts a new cycle.

ALTER TABLE matches ADD COLUMN current_cycle INTEGER NOT NULL DEFAULT 1 CHECK (current_cycle >= 1);

CREATE TABLE predictions_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle_number INTEGER NOT NULL DEFAULT 1 CHECK (cycle_number >= 1),
  innings_number INTEGER NOT NULL CHECK (innings_number IN (1, 2)),
  over_number INTEGER NOT NULL CHECK (over_number BETWEEN 1 AND 20),
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'locked', 'settled', 'void')),
  actual_runs INTEGER CHECK (actual_runs IS NULL OR actual_runs >= 0),
  actual_bucket TEXT CHECK (actual_bucket IS NULL OR actual_bucket IN ('0-5', '6-10', '11+')),
  points_awarded INTEGER CHECK (points_awarded IS NULL OR points_awarded IN (0, 3, 10)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  settled_at TEXT,
  UNIQUE (user_id, match_id, cycle_number, innings_number, over_number)
);

INSERT INTO predictions_new (
  id, user_id, match_id, cycle_number, innings_number, over_number,
  bucket, status, actual_runs, actual_bucket, points_awarded,
  created_at, updated_at, settled_at
)
SELECT
  id, user_id, match_id, 1, innings_number, over_number,
  bucket, status, actual_runs, actual_bucket, points_awarded,
  created_at, updated_at, settled_at
FROM predictions;

DROP TABLE predictions;
ALTER TABLE predictions_new RENAME TO predictions;

CREATE INDEX IF NOT EXISTS idx_predictions_match_innings_over
  ON predictions(match_id, cycle_number, innings_number, over_number);
CREATE INDEX IF NOT EXISTS idx_predictions_user_settled
  ON predictions(user_id, status, settled_at);
