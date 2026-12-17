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

async function reserveRoomEntry({ sessionId, telegramId, stakeAmount, firstName, username, entryEndsAt }) {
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
    if (Date.now() >= entryEndsAt) {
      const error = new Error('The room entry window has ended.');
      error.code = 'SESSION_LOCKED';
      throw error;
    }

    const existing = await client.query(
      `SELECT cartela_number, card_data, stake_paid
       FROM room_session_players
       WHERE session_id = $1 AND telegram_id = $2
       FOR UPDATE`,
      [sessionId, telegramId]
    );
    if (existing.rowCount) {
      const membership = existing.rows[0];
      await client.query('COMMIT');
      return {
        created: false,
        paid: membership.stake_paid,
        cartelaNumber: membership.cartela_number,
        card: membership.card_data,
      };
    }

    await client.query(
      `INSERT INTO room_session_players
       (session_id, telegram_id, cartela_number, stake_amount, first_name, username, card_data, stake_paid)
       VALUES ($1, $2, NULL, $3, $4, $5, NULL, FALSE)`,
      [sessionId, telegramId, stakeAmount, firstName, username]
    );
    await client.query('COMMIT');
    return { created: true, paid: false, cartelaNumber: null, card: null };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function assignCartela({ sessionId, telegramId, cartelaNumber, card, selectionEndsAt }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sessionResult = await client.query(
      'SELECT status FROM room_sessions WHERE id = $1 FOR UPDATE',
      [sessionId]
    );
    if (!sessionResult.rowCount || sessionResult.rows[0].status !== 'OPEN' ||
        Date.now() >= selectionEndsAt) {
      const error = new Error('The cartela selection window has ended.');
      error.code = 'SESSION_LOCKED';
      throw error;
    }

    const membershipResult = await client.query(
      `SELECT cartela_number, card_data, stake_paid
       FROM room_session_players
       WHERE session_id = $1 AND telegram_id = $2
       FOR UPDATE`,
      [sessionId, telegramId]
    );
    if (!membershipResult.rowCount || !membershipResult.rows[0].stake_paid) {
      const error = new Error('Enter the room before choosing a cartela.');
      error.code = 'NOT_JOINED';
      throw error;
    }

    const membership = membershipResult.rows[0];
    if (membership.cartela_number !== null) {
      if (membership.cartela_number !== cartelaNumber) {
        const error = new Error(`You already selected cartela ${membership.cartela_number}.`);
        error.code = 'ALREADY_JOINED';
        throw error;
      }
      await client.query('COMMIT');
      return { created: false, card: membership.card_data };
    }

    await client.query(
      `UPDATE room_session_players
       SET cartela_number = $1, card_data = $2::jsonb
       WHERE session_id = $3 AND telegram_id = $4`,
      [cartelaNumber, JSON.stringify(card), sessionId, telegramId]
    );
    await client.query('COMMIT');
    return { created: true, card };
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

async function clearCartelaSelection(sessionId, telegramId) {
  await pool.query(
    `UPDATE room_session_players
     SET cartela_number = NULL, card_data = NULL
     WHERE session_id = $1 AND telegram_id = $2 AND stake_paid = TRUE`,
    [sessionId, telegramId]
  );
}

async function markStakePaid(sessionId, telegramId) {
  const result = await pool.query(
    `UPDATE room_session_players SET stake_paid = TRUE
     WHERE session_id = $1 AND telegram_id = $2 AND stake_paid = FALSE`,
    [sessionId, telegramId]
  );
  if (!result.rowCount) {
    const error = new Error('The room entry was closed before the stake could be finalized.');
    error.code = 'SESSION_LOCKED';
    throw error;
  }
}

async function removeUnpaidReservation(sessionId, telegramId) {
  await pool.query(
    `DELETE FROM room_session_players
     WHERE session_id = $1 AND telegram_id = $2 AND stake_paid = FALSE`,
    [sessionId, telegramId]
  );
}

async function removeSessionPlayer(sessionId, telegramId) {
  await pool.query(
    'DELETE FROM room_session_players WHERE session_id = $1 AND telegram_id = $2',
    [sessionId, telegramId]
  );
}

/**
 * leaveSession
 *
 * Removes a player from a session before the game starts.
 * Returns:
 *   { found, stakePaid, cartelaChosen, stakeAmount }
 *
 * The caller is responsible for deciding what to do based on these flags:
 *   - !found           → player was never in this session
 *   - found, !stakePaid → unpaid reservation; just delete the row, no refund needed
 *   - found, stakePaid, !cartelaChosen → refund the stake then remove
 *   - found, stakePaid, cartelaChosen  → caller must cancel the whole session
 */
async function leaveSession(sessionId, telegramId) {
  const result = await pool.query(
    `SELECT stake_paid, cartela_number, stake_amount
     FROM room_session_players
     WHERE session_id = $1 AND telegram_id = $2`,
    [sessionId, telegramId]
  );
  if (!result.rowCount) return { found: false };

  const row = result.rows[0];
  return {
    found: true,
    stakePaid: Boolean(row.stake_paid),
    cartelaChosen: row.cartela_number !== null,
    stakeAmount: Number(row.stake_amount),
  };
}

async function reopenSession(sessionId) {
  const result = await pool.query(
    `UPDATE room_sessions
     SET status = 'OPEN',
         locked_at = NULL
     WHERE id = $1 AND status = 'LOCKED'`,
    [sessionId]
  );
  return Boolean(result.rowCount);
}

async function completeSession(sessionId) {
  const result = await pool.query(
    `UPDATE room_sessions
     SET status = 'COMPLETED',
         completed_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status <> 'COMPLETED'`,
    [sessionId]
  );
  return Boolean(result.rowCount);
}

async function persistSessionPhase(sessionId, { entryEndsAt, selectionEndsAt, lockedAt, cancelledAt, playerCount }) {
  const sets = [];
  const values = [sessionId];
  let idx = 2;
  if (entryEndsAt !== undefined)    { sets.push(`entry_ends_at = $${idx++}`);     values.push(entryEndsAt ? new Date(entryEndsAt) : null); }
  if (selectionEndsAt !== undefined) { sets.push(`selection_ends_at = $${idx++}`); values.push(selectionEndsAt ? new Date(selectionEndsAt) : null); }
  if (lockedAt !== undefined)        { sets.push(`locked_at = $${idx++}`);          values.push(lockedAt ? new Date(lockedAt) : null); }
  if (cancelledAt !== undefined)     { sets.push(`cancelled_at = $${idx++}`);       values.push(cancelledAt ? new Date(cancelledAt) : null); }
  if (playerCount !== undefined)     { sets.push(`player_count = $${idx++}`);       values.push(playerCount); }
  if (!sets.length) return;
  await pool.query(
    `UPDATE room_sessions SET ${sets.join(', ')} WHERE id = $1`,
    values
  );
}

async function lockSession(sessionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE room_sessions SET status = 'LOCKED'
       WHERE id = $1 AND status = 'OPEN'`,
      [sessionId]
    );
    const unselected = await client.query(
      `SELECT telegram_id, stake_amount
       FROM room_session_players
       WHERE session_id = $1 AND cartela_number IS NULL
       ORDER BY joined_at`,
      [sessionId]
    );
    await client.query('COMMIT');
    return unselected.rows.map((player) => ({
      telegramId: player.telegram_id,
      stakeAmount: Number(player.stake_amount),
    }));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  findActiveMembership,
  getOrCreateOpenSession,
  reserveRoomEntry,
  assignCartela,
  clearCartelaSelection,
  markStakePaid,
  removeUnpaidReservation,
  removeSessionPlayer,
  lockSession,
  reopenSession,
  completeSession,
  persistSessionPhase,
  leaveSession,
};
