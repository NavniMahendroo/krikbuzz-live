-- Krikbuzz Live — Initial SQLite Schema (001_initial_schema.sql)
-- Requires PRAGMA foreign_keys = ON

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS user_mutes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  muted_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_user_mutes_user_expires ON user_mutes(user_id, expires_at);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'T20' CHECK (format IN ('T20')),
  total_overs INTEGER NOT NULL DEFAULT 20 CHECK (total_overs > 0),
  venue TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'live', 'completed')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  simulation_label TEXT NOT NULL DEFAULT 'Simulated Demo Match',
  team_a_name TEXT NOT NULL,
  team_a_short TEXT NOT NULL,
  team_b_name TEXT NOT NULL,
  team_b_short TEXT NOT NULL,
  toss_winner_side TEXT CHECK (toss_winner_side IN ('A', 'B') OR toss_winner_side IS NULL),
  toss_decision TEXT CHECK (toss_decision IN ('bat', 'bowl') OR toss_decision IS NULL),
  current_innings INTEGER NOT NULL DEFAULT 1 CHECK (current_innings IN (1, 2)),
  target_runs INTEGER,
  winner_side TEXT CHECK (winner_side IN ('A', 'B', 'tie', 'no_result') OR winner_side IS NULL),
  result_summary TEXT,
  last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_side TEXT NOT NULL CHECK (team_side IN ('A', 'B')),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('batter', 'bowler', 'all_rounder', 'wicketkeeper')),
  batting_order INTEGER NOT NULL CHECK (batting_order BETWEEN 1 AND 11),
  UNIQUE (match_id, team_side, batting_order)
);
CREATE INDEX IF NOT EXISTS idx_players_match ON players(match_id, team_side);

CREATE TABLE IF NOT EXISTS innings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings_number INTEGER NOT NULL CHECK (innings_number IN (1, 2)),
  batting_team_side TEXT NOT NULL CHECK (batting_team_side IN ('A', 'B')),
  bowling_team_side TEXT NOT NULL CHECK (bowling_team_side IN ('A', 'B')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed')),
  target_runs INTEGER,
  started_at TEXT,
  ended_at TEXT,
  CHECK (batting_team_side <> bowling_team_side),
  UNIQUE (match_id, innings_number)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings_number INTEGER NOT NULL CHECK (innings_number IN (1, 2)),
  seq INTEGER NOT NULL CHECK (seq > 0),
  over_number INTEGER NOT NULL CHECK (over_number BETWEEN 1 AND 20),
  ball_in_over INTEGER NOT NULL CHECK (ball_in_over BETWEEN 0 AND 6),
  delivery_index INTEGER NOT NULL CHECK (delivery_index > 0),
  is_legal_ball INTEGER NOT NULL CHECK (is_legal_ball IN (0, 1)),
  striker_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
  non_striker_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
  bowler_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
  runs_batter INTEGER NOT NULL DEFAULT 0 CHECK (runs_batter >= 0),
  runs_extras INTEGER NOT NULL DEFAULT 0 CHECK (runs_extras >= 0),
  extra_type TEXT CHECK (extra_type IN ('wide', 'no_ball', 'bye', 'leg_bye') OR extra_type IS NULL),
  is_wicket INTEGER NOT NULL DEFAULT 0 CHECK (is_wicket IN (0, 1)),
  wicket_kind TEXT,
  dismissed_player_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
  fielder_name TEXT,
  commentary_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (match_id, seq),
  UNIQUE (match_id, innings_number, over_number, delivery_index)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_match_seq ON deliveries(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_deliveries_match_innings_over ON deliveries(match_id, innings_number, over_number);

CREATE TABLE IF NOT EXISTS match_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq > 0),
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_match_events_match_seq ON match_events(match_id, seq);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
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
  UNIQUE (user_id, match_id, innings_number, over_number)
);
CREATE INDEX IF NOT EXISTS idx_predictions_match_innings_over ON predictions(match_id, innings_number, over_number);
CREATE INDEX IF NOT EXISTS idx_predictions_user_settled ON predictions(user_id, status, settled_at);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'flagged', 'deleted')),
  moderation_reason TEXT,
  moderated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  moderated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_match_created ON chat_messages(match_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_status ON chat_messages(status);

CREATE TABLE IF NOT EXISTS ai_commentary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  delivery_id INTEGER NOT NULL UNIQUE REFERENCES deliveries(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'unavailable', 'failed')),
  text TEXT,
  model TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_commentary_match_seq ON ai_commentary(match_id, seq);

CREATE TABLE IF NOT EXISTS analytics_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings_number INTEGER NOT NULL CHECK (innings_number IN (1, 2)),
  over_number INTEGER NOT NULL CHECK (over_number BETWEEN 1 AND 20),
  seq INTEGER NOT NULL CHECK (seq > 0),
  team_a_win_prob REAL NOT NULL CHECK (team_a_win_prob BETWEEN 0 AND 1),
  team_b_win_prob REAL NOT NULL CHECK (team_b_win_prob BETWEEN 0 AND 1),
  momentum_score REAL NOT NULL,
  momentum_team_side TEXT CHECK (momentum_team_side IN ('A', 'B', 'even')),
  methodology_version TEXT NOT NULL,
  is_estimate INTEGER NOT NULL DEFAULT 1 CHECK (is_estimate IN (0, 1)),
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_analytics_match_seq ON analytics_snapshots(match_id, seq);
