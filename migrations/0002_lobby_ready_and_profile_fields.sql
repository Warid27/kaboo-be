-- Lobby ready flags + profile fields
ALTER TABLE room_registry ADD COLUMN ready_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE profiles ADD COLUMN display_name TEXT;
ALTER TABLE profiles ADD COLUMN avatar_url TEXT;
