-- mist-voice media ledger — every cached synthesis is visible here.
-- Cache hits increment `hits` so the "accumulated canned responses" doctrine is measurable.
CREATE TABLE IF NOT EXISTS mist_media (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- 'tts' | 'image'
  text TEXT,
  voice TEXT,
  emotion TEXT,
  model TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  hits INTEGER NOT NULL DEFAULT 0,
  misses INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mist_media_kind ON mist_media(kind);
