-- Krikbuzz Live — Additive Innings Summaries Schema (002_innings_summaries.sql)
-- Stores grounded AI-generated innings summaries with exactly three highlights.
-- Safe and idempotent for existing databases.

CREATE TABLE IF NOT EXISTS innings_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings_number INTEGER NOT NULL CHECK (innings_number IN (1, 2)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'generating', 'completed', 'failed')),
  highlights_json TEXT,
  evidence_json TEXT,
  model TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  generated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (match_id, innings_number)
);

CREATE INDEX IF NOT EXISTS idx_innings_summaries_status
  ON innings_summaries(status, updated_at);
