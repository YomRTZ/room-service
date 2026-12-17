-- Persist the phase window timestamps directly on room_sessions so they
-- survive a Redis flush and can be queried for auditing / admin reporting.
ALTER TABLE room_sessions
ADD COLUMN IF NOT EXISTS entry_ends_at    TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS selection_ends_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS locked_at        TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS cancelled_at     TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS completed_at     TIMESTAMPTZ;

-- Count of players who actually reached the PLAYING phase (cartela selected).
ALTER TABLE room_sessions
ADD COLUMN IF NOT EXISTS player_count INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_room_sessions_status_room
ON room_sessions (room_id, status);
