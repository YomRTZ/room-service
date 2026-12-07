const pool = require('../config/database');

async function findActiveMembership(stakeAmount, telegramId) {
  const result = await pool.query(
    `SELECT rs.id, rs.room_id, rs.status, rs.created_at,
            r.stake_amount, r.commission_percent,
            rsp.cartela_number, rsp.card_data
     FROM room_session_players rsp
     JOIN room_sessions rs ON rs.id = rsp.session_id
     JOIN rooms r ON r.id = rs.room_id
     WHERE r.stake_amount = $1
       AND rsp.telegram_id = $2
       AND rsp.stake_paid = TRUE
       AND rs.status IN ('OPEN', 'LOCKED')
     ORDER BY rsp.joined_at DESC
     LIMIT 1`,
    [stakeAmount, telegramId]
  );
  return result.rows[0] || null;
}

async function getOrCreateOpenSession(stakeAmount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const roomResult = await client.query(
      'SELECT id FROM rooms WHERE stake_amount = $1 AND is_active = TRUE',
      [stakeAmount]
    );
    if (!roomResult.rowCount) {
      const error = new Error('This stake room is not available.');
      error.code = 'ROOM_NOT_FOUND';
      throw error;
    }

    const roomId = roomResult.rows[0].id;
    let sessionResult = await client.query(
      `SELECT rs.id, rs.room_id, rs.status, rs.created_at, r.stake_amount, r.commission_percent
       FROM room_sessions rs JOIN rooms r ON r.id = rs.room_id
       WHERE rs.room_id = $1 AND rs.status = 'OPEN'
       FOR UPDATE`,
      [roomId]
    );

    let created = false;
    if (!sessionResult.rowCount) {
      sessionResult = await client.query(
        `INSERT INTO room_sessions (room_id, status)
         VALUES ($1, 'OPEN')
         ON CONFLICT (room_id) WHERE status = 'OPEN' DO NOTHING
         RETURNING id, room_id, status, created_at`,
        [roomId]
      );
      created = Boolean(sessionResult.rowCount);
      if (!sessionResult.rowCount) {
        sessionResult = await client.query(
          `SELECT rs.id, rs.room_id, rs.status, rs.created_at, r.stake_amount, r.commission_percent
           FROM room_sessions rs JOIN rooms r ON r.id = rs.room_id
           WHERE rs.room_id = $1 AND rs.status = 'OPEN'
           FOR UPDATE`,
          [roomId]
        );
      } else {
        sessionResult = await client.query(
          `SELECT rs.id, rs.room_id, rs.status, rs.created_at, r.stake_amount, r.commission_percent
           FROM room_sessions rs JOIN rooms r ON r.id = rs.room_id
           WHERE rs.id = $1`,
          [sessionResult.rows[0].id]
        );
      }
    }

    await client.query('COMMIT');
    return { ...sessionResult.rows[0], created };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function reservePlayer({ sessionId, telegramId, cartelaNumber, stakeAmount, firstName, username, card }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sessionResult = await client.query(
      `SELECT rs.id, rs.status, r.stake_amount
       FROM room_sessions rs
       JOIN rooms r ON r.id = rs.room_id
       WHERE rs.id = $1
       FOR UPDATE OF rs`,
      [sessionId]
    );
    if (!sessionResult.rowCount || sessionResult.rows[0].status !== 'OPEN') {
      const error = new Error('This game session is already locked.');
      error.code = 'SESSION_LOCKED';
      throw error;
    }
    if (Number(sessionResult.rows[0].stake_amount) !== stakeAmount) {
      const error = new Error('Stake amount does not match the selected session.');
      error.code = 'STAKE_MISMATCH';
      throw error;
    }

    const existing = await client.query(
      `SELECT cartela_number, card_data, stake_paid
       FROM room_session_players
       WHERE session_id = $1 AND telegram_id = $2`,
      [sessionId, telegramId]
    );
    if (existing.rowCount) {
      const membership = existing.rows[0];
      if (membership.cartela_number !== cartelaNumber) {
        const error = new Error(`You already reserved cartela ${membership.cartela_number} in this session.`);
        error.code = 'ALREADY_JOINED';
        throw error;
      }
      await client.query('COMMIT');
      return { created: false, paid: membership.stake_paid, card: membership.card_data };
    }

    const occupied = await client.query(
      `SELECT 1 FROM room_session_players
       WHERE session_id = $1 AND cartela_number = $2`,
      [sessionId, cartelaNumber]
    );
    if (occupied.rowCount) {
      const error = new Error('That cartela has already been selected.');
      error.code = 'CARTELA_TAKEN';
      throw error;
    }

    await client.query(
      `INSERT INTO room_session_players
       (session_id, telegram_id, cartela_number, stake_amount, first_name, username, card_data, stake_paid)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, FALSE)`,
      [sessionId, telegramId, cartelaNumber, stakeAmount, firstName, username, JSON.stringify(card)]
    );
    await client.query('COMMIT');
    return { created: true, paid: false, card };
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') {
      const conflict = new Error('That cartela has already been selected.');
      conflict.code = 'CARTELA_TAKEN';
      throw conflict;
    }
    throw error;
  } finally {
    client.release();
  }
}

async function markStakePaid(sessionId, telegramId) {
  await pool.query(
    `UPDATE room_session_players SET stake_paid = TRUE
     WHERE session_id = $1 AND telegram_id = $2`,
    [sessionId, telegramId]
  );
}

async function removeUnpaidReservation(sessionId, telegramId) {
  await pool.query(
    `DELETE FROM room_session_players
     WHERE session_id = $1 AND telegram_id = $2 AND stake_paid = FALSE`,
    [sessionId, telegramId]
  );
}

async function lockSession(sessionId) {
  const result = await pool.query(
    `UPDATE room_sessions SET status = 'LOCKED'
     WHERE id = $1 AND status = 'OPEN'
     RETURNING id`,
    [sessionId]
  );
  return result.rowCount > 0;
}

module.exports = {
  findActiveMembership,
  getOrCreateOpenSession,
  reservePlayer,
  markStakePaid,
  removeUnpaidReservation,
  lockSession,
};
