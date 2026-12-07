ALTER TABLE room_session_players
ALTER COLUMN cartela_number DROP NOT NULL;

ALTER TABLE room_session_players
ALTER COLUMN card_data DROP NOT NULL;

ALTER TABLE room_session_players
ADD CONSTRAINT room_session_players_cartela_card_pair
CHECK (
    (cartela_number IS NULL AND card_data IS NULL)
    OR (cartela_number BETWEEN 1 AND 100 AND card_data IS NOT NULL)
);
