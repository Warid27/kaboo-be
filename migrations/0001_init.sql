-- kaboo D1 schema
-- Users
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  pw_hash     TEXT NOT NULL,
  pw_salt     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Sessions (single active session per user)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Room registry (3-room cap enforced at app level)
CREATE TABLE IF NOT EXISTS room_registry (
  code           TEXT PRIMARY KEY,
  host_id        TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','playing','ended')),
  players_json   TEXT NOT NULL DEFAULT '[]',
  settings_json  TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rooms_cap ON room_registry(status);

-- Profiles
CREATE TABLE IF NOT EXISTS profiles (
  id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins         INTEGER NOT NULL DEFAULT 0,
  best_score   INTEGER
);
