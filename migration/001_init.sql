CREATE TABLE IF NOT EXISTS rooms (
    id SERIAL PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    stake_amount DECIMAL(10, 2) UNIQUE NOT NULL CHECK (stake_amount > 0),
    commission_percent DECIMAL(5, 2) DEFAULT 20.00 CHECK (commission_percent >= 0 AND commission_percent <= 100),
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS room_sessions (
    id SERIAL PRIMARY KEY,
    room_id INT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    status VARCHAR(20) DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED', 'COMPLETED')),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Ensures two simultaneous requests never create duplicate OPEN lobbies for the same Birr tier
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_session_per_room
ON room_sessions (room_id)
WHERE status = 'OPEN';

-- Seed the supported stake rooms.
INSERT INTO rooms (name, stake_amount, commission_percent, is_active) VALUES
    ('10 Birr Room', 10.00, 20.00, TRUE),
    ('20 Birr Room', 20.00, 20.00, TRUE),
    ('50 Birr Room', 50.00, 20.00, TRUE),
    ('100 Birr Room', 100.00, 20.00, TRUE)
ON CONFLICT (stake_amount) DO NOTHING;
