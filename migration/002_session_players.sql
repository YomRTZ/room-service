CREATE TABLE IF NOT EXISTS room_session_players (
    session_id INT NOT NULL REFERENCES room_sessions(id) ON DELETE CASCADE,
    telegram_id VARCHAR(64) NOT NULL,
    cartela_number INT NOT NULL CHECK (cartela_number BETWEEN 1 AND 100),
    stake_amount DECIMAL(10, 2) NOT NULL CHECK (stake_amount > 0),
    first_name VARCHAR(100) NOT NULL,
    username VARCHAR(100),
    card_data JSONB NOT NULL,
    stake_paid BOOLEAN NOT NULL DEFAULT FALSE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, telegram_id),
    UNIQUE (session_id, cartela_number)
);

CREATE INDEX IF NOT EXISTS idx_room_session_players_session
ON room_session_players (session_id, stake_paid);
