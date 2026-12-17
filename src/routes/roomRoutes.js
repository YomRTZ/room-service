const express = require('express');
const redis = require('../config/redis');
const generateCard = require('../domain/generateCard');
const {
  findActiveMembership,
  getOrCreateOpenSession,
  reserveRoomEntry,
  assignCartela,
  clearCartelaSelection,
  markStakePaid,
  removeUnpaidReservation,
  leaveSession,
} = require('../repositories/roomRepository');
const {
  resolvePlayer,
  debitStake,
  refundStake,
  notifyGame,
  fetchGameSessionWinners,
  cancelSessionInGameService,
} = require('../services/serviceClients');

const router = express.Router();
const ALLOWED_STAKES = new Set([10, 20, 50, 100]);
const CARTELA_TTL_SECONDS = 60 * 60;
const LIVE_SESSION_STATUSES = ['WAITING', 'SELECTING', 'PLAYING'];

function sessionStateKey(sessionId) {
  return `session:${sessionId}:state`;
}

async function readSessionState(sessionId) {
  const value = await redis.get(sessionStateKey(sessionId));
  return value ? JSON.parse(value) : null;
}

function sessionAcceptsEntries(state) {
  return Boolean(
    state
    && state.status === 'WAITING'
    && Number.isFinite(state.entryEndsAt)
    && Date.now() < state.entryEndsAt
  );
}

function cartelaKeys(sessionId) {
  return {
    cartelas: `session:${sessionId}:cartelas`,
    reservations: `session:${sessionId}:reservations`,
    players: `session:${sessionId}:players`,
  };
}

async function reserveRedisCartela(sessionId, telegramId, cartelaNumber) {
  const keys = cartelaKeys(sessionId);
  const result = await redis.eval(
    `local owner = redis.call('HGET', KEYS[2], ARGV[1])
     if owner and owner ~= ARGV[2] then return 0 end
     redis.call('SADD', KEYS[1], ARGV[1])
     redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
     redis.call('EXPIRE', KEYS[1], ARGV[3])
     redis.call('EXPIRE', KEYS[2], ARGV[3])
     return 1`,
    {
       keys: [keys.cartelas, keys.reservations],
      arguments: [String(cartelaNumber), telegramId, String(CARTELA_TTL_SECONDS)],
    }
  );
  return Number(result) === 1;
}

async function releaseRedisCartela(sessionId, telegramId, cartelaNumber) {
  const keys = cartelaKeys(sessionId);
  await redis.eval(
    `if redis.call('HGET', KEYS[2], ARGV[1]) == ARGV[2] then
       redis.call('SREM', KEYS[1], ARGV[1])
       redis.call('HDEL', KEYS[2], ARGV[1])
     end
     return 1`,
    {
     keys: [keys.cartelas, keys.reservations],
      arguments: [String(cartelaNumber), telegramId],
    }
  );
}

async function addRedisPlayer(sessionId, player, cartelaNumber, stakeAmount, card) {
  const { cartelas, reservations, players } = cartelaKeys(sessionId);
  await redis.hSet(players, player.telegramId, JSON.stringify({
    telegramId: player.telegramId,
    firstName: player.firstName,
    username: player.username,
    stakeAmount,
    cartelaNumber,
    card,
  }));
  await redis.expire(cartelas, CARTELA_TTL_SECONDS);
  await redis.expire(reservations, CARTELA_TTL_SECONDS);
  await redis.expire(players, CARTELA_TTL_SECONDS);
}

async function getLobby(session) {
  const keys = cartelaKeys(session.id);
  const occupiedCartelas = (await redis.sMembers(keys.cartelas))
    .map(Number)
    .sort((left, right) => left - right);
  const players = await redis.hVals(keys.players);
  const stateValue = await redis.get(`session:${session.id}:state`);
  const state = stateValue ? JSON.parse(stateValue) : null;

  const derivedStatus = state?.status || (session.status === 'OPEN' ? 'WAITING' : 'FINISHED');

  // For finished sessions, resolve winners — Redis state first, then game-service DB.
  let winners = state?.winners || null;
  if (!winners && derivedStatus === 'FINISHED') {
    winners = await fetchGameSessionWinners(session.id);
  }

  return {
    sessionId: session.id,
    roomId: session.room_id,
    stakeAmount: Number(session.stake_amount),
    commissionPercent: Number(session.commission_percent),
    status: derivedStatus,
    countdownEndsAt: state?.countdownEndsAt || null,
    entryEndsAt: state?.entryEndsAt || null,
    selectionEndsAt: state?.selectionEndsAt || null,
    currentBall: state?.currentBall || null,
    calledNumbers: state?.calledNumbers || [],
    winners,
    playersCount: players.length,
    occupiedCartelas,
    cartelas: Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      occupied: occupiedCartelas.includes(index + 1),
    })),
  };
}

async function authenticatePlayer(req) {
  const initData = req.get('X-Telegram-Init-Data');
  if (!initData) {
    const error = new Error('Open the Mini App in Telegram to join a game.');
    error.status = 401;
    throw error;
  }
  return resolvePlayer(initData);
}

router.get('/lobby', async (req, res, next) => {
  try {
    const stakeAmount = Number(req.query.stake);
    if (!ALLOWED_STAKES.has(stakeAmount)) {
      return res.status(400).json({ error: 'Choose a supported stake: 10, 20, 50, or 100 Birr.' });
    }

    const player = await authenticatePlayer(req);
    const membership = await findActiveMembership(stakeAmount, player.telegramId);
    if (membership) {
      const state = await readSessionState(membership.id);
      if (state && LIVE_SESSION_STATUSES.includes(state.status)) {
        await notifyGame('/internal/sessions/register', {
          sessionId: membership.id,
          roomId: membership.room_id,
          stakeAmount,
          commissionPercent: Number(membership.commission_percent),
          createdAt: membership.created_at,
        });
        await notifyGame(`/internal/sessions/${membership.id}/refresh`, {});
        return res.json({
          ...await getLobby(membership),
          joined: true,
          cartelaNumber: membership.cartela_number,
          card: membership.card_data,
        });
      }
    }

    const session = await getOrCreateOpenSession(stakeAmount);
    await notifyGame('/internal/sessions/register', {
      sessionId: session.id,
      roomId: session.room_id,
      stakeAmount,
      commissionPercent: Number(session.commission_percent),
      createdAt: session.created_at,
    });

    res.json(await getLobby(session));
  } catch (error) {
    next(error);
  }
});

router.post('/enter', async (req, res, next) => {
  let reservation;
  let { sessionId, stakeAmount } = req.body || {};

  try {
    if (!Number.isInteger(sessionId) || sessionId <= 0 ||
        !ALLOWED_STAKES.has(stakeAmount)) {
      return res.status(400).json({ error: 'Choose a valid stake room.' });
    }

    const player = await authenticatePlayer(req);

    let targetSessionId = sessionId;
    let state = await readSessionState(targetSessionId);

    // Rejoin path: the player is already seated in the requested session and
    // that session is still live (waiting, selecting, or playing).
    if (state && LIVE_SESSION_STATUSES.includes(state.status)) {
      const keys = cartelaKeys(targetSessionId);
      const existingPlayer = await redis.hGet(keys.players, player.telegramId);
      if (existingPlayer) {
        await notifyGame(`/internal/sessions/${targetSessionId}/refresh`, {});
        return res.json({
          sessionId: targetSessionId,
          cartelaNumber: JSON.parse(existingPlayer).cartelaNumber,
          card: null,
          balance: player.balance,
          status: 'joined',
        });
      }
    }

    // The requested room is closed (or its entry window ended): fall back to
    // the player's live membership for this stake, otherwise open the next
    // session for the selected stake automatically.
    if (!sessionAcceptsEntries(state)) {
      const membership = await findActiveMembership(stakeAmount, player.telegramId);
      const membershipState = membership ? await readSessionState(membership.id) : null;
      if (sessionAcceptsEntries(membershipState)) {
        targetSessionId = membership.id;
        state = membershipState;
      } else {
        const session = await getOrCreateOpenSession(stakeAmount);
        await notifyGame('/internal/sessions/register', {
          sessionId: session.id,
          roomId: session.room_id,
          stakeAmount,
          commissionPercent: Number(session.commission_percent),
          createdAt: session.created_at,
        });
        targetSessionId = session.id;
        state = await readSessionState(targetSessionId);
      }
      if (!sessionAcceptsEntries(state)) {
        return res.status(409).json({ error: 'This room just closed. Please try joining again.' });
      }
    }

    sessionId = targetSessionId;
    const keys = cartelaKeys(sessionId);
    const existingPlayer = await redis.hGet(keys.players, player.telegramId);
    if (existingPlayer) {
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
      return res.json({
        sessionId,
        cartelaNumber: JSON.parse(existingPlayer).cartelaNumber,
        card: null,
        balance: player.balance,
        status: 'joined',
      });
    }

    reservation = await reserveRoomEntry({
      sessionId,
      telegramId: player.telegramId,
      stakeAmount,
      firstName: player.firstName,
      username: player.username,
      entryEndsAt: state.entryEndsAt,
    });

    if (!reservation.paid) {
      let debit;
      try {
        debit = await debitStake({
          telegramId: player.telegramId,
          amount: stakeAmount,
          idempotencyKey: `stake:${sessionId}:${player.telegramId}`,
        });
      } catch (error) {
        if (error.status && error.status < 500) {
          await removeUnpaidReservation(sessionId, player.telegramId);
        } else {
          error.code = 'STAKE_RESULT_UNKNOWN';
          error.message = 'Stake status is being confirmed. Retry entering this room.';
        }
        throw error;
      }
      try {
        await markStakePaid(sessionId, player.telegramId);
      } catch (markError) {
        if (markError.code === 'SESSION_LOCKED') {
          const refund = await refundStake({
            telegramId: player.telegramId,
            amount: stakeAmount,
            sessionId,
          });
          await removeUnpaidReservation(sessionId, player.telegramId);
          const error = new Error(refund.refunded
            ? 'The room closed before entry completed. Your stake was refunded.'
            : 'The room closed before entry completed. No stake was charged.');
          error.status = 409;
          throw error;
        }
        markError.code = 'STAKE_FINALIZATION_FAILED';
        markError.message = 'Your stake may have been charged. Retry entering this room to safely finish joining.';
        throw markError;
      }
      player.balance = debit.balance;
    }

    await addRedisPlayer(sessionId, player, null, stakeAmount, null);
    await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});

    res.status(reservation.created ? 201 : 200).json({
      sessionId,
      cartelaNumber: null,
      card: null,
      balance: player.balance,
      status: 'joined',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/cartela', async (req, res, next) => {
  const { sessionId, cartelaNumber } = req.body || {};

  try {
    if (!Number.isInteger(sessionId) || sessionId <= 0 ||
        !Number.isInteger(cartelaNumber) || cartelaNumber < 1 || cartelaNumber > 100) {
      return res.status(400).json({ error: 'Select an available cartela from 1 to 100.' });
    }

    const player = await authenticatePlayer(req);
    const stateValue = await redis.get(`session:${sessionId}:state`);
    const state = stateValue ? JSON.parse(stateValue) : null;
    if (!state || state.status !== 'SELECTING' || !Number.isFinite(state.selectionEndsAt) ||
        Date.now() >= state.selectionEndsAt) {
      return res.status(409).json({ error: 'The cartela selection window has ended.' });
    }

    const keys = cartelaKeys(sessionId);
    const existingPlayer = await redis.hGet(keys.players, player.telegramId);
    if (!existingPlayer) {
      return res.status(409).json({ error: 'Enter the room before choosing a cartela.' });
    }
    const existing = JSON.parse(existingPlayer);
    if (existing.cartelaNumber !== null && existing.cartelaNumber !== cartelaNumber) {
      return res.status(409).json({ error: `You already selected cartela ${existing.cartelaNumber}.` });
    }

    const assignment = await assignCartela({
      sessionId,
      telegramId: player.telegramId,
      cartelaNumber,
      card: existing.card || generateCard(),
      selectionEndsAt: state.selectionEndsAt,
    });
    if (!await reserveRedisCartela(sessionId, player.telegramId, cartelaNumber)) {
      if (assignment.created) await clearCartelaSelection(sessionId, player.telegramId);
      return res.status(409).json({ error: 'That cartela has already been selected.' });
    }

    const card = assignment.card;
    try {
      await addRedisPlayer(sessionId, player, cartelaNumber, existing.stakeAmount, card);
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
    } catch (error) {
      if (assignment.created) {
        await releaseRedisCartela(sessionId, player.telegramId, cartelaNumber);
        await clearCartelaSelection(sessionId, player.telegramId);
        await addRedisPlayer(sessionId, player, null, existing.stakeAmount, null);
      }
      throw error;
    }

    res.json({ sessionId, cartelaNumber, card, status: 'selected' });
  } catch (error) {
    next(error);
  }
});

router.post('/leave', async (req, res, next) => {
  try {
    const { sessionId } = req.body || {};
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }

    const player = await authenticatePlayer(req);

    // Check the session's current Redis state — only allow leaving while
    // WAITING or SELECTING (not mid-game).
    const stateValue = await redis.get(`session:${sessionId}:state`);
    const state = stateValue ? JSON.parse(stateValue) : null;
    if (!state || !['WAITING', 'SELECTING'].includes(state.status)) {
      return res.status(409).json({ error: 'You cannot leave a game that is already in progress.' });
    }

    const membership = await leaveSession(sessionId, player.telegramId);
    if (!membership.found) {
      return res.status(404).json({ error: 'You are not in this room.' });
    }

    // ── Case 1: unpaid reservation — just clean up, no refund needed ────────
    if (!membership.stakePaid) {
      await redis.hDel(`session:${sessionId}:players`, player.telegramId);
      // removeUnpaidReservation already imported
      const { removeUnpaidReservation: removeUnpaid } = require('../repositories/roomRepository');
      await removeUnpaid(sessionId, player.telegramId);
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
      return res.json({ sessionId, left: true, refunded: false, gameCancelled: false });
    }

    // ── Case 2: paid, NO cartela chosen — refund stake, remove player ───────
    if (!membership.cartelaChosen) {
      const refund = await refundStake({
        telegramId: player.telegramId,
        amount: membership.stakeAmount,
        sessionId,
      });
      await redis.hDel(`session:${sessionId}:players`, player.telegramId);
      const { removeSessionPlayer } = require('../repositories/roomRepository');
      await removeSessionPlayer(sessionId, player.telegramId);
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
      return res.json({
        sessionId,
        left: true,
        refunded: refund.refunded,
        gameCancelled: false,
        balance: refund.balance,
      });
    }

    // ── Case 3: paid, cartela chosen ─────────────────────────────────────────
    // Check how many players remain. If this is the only player (solo case
    // after a timer restart), refund them and cancel cleanly. If multiple
    // players are present, cancelling affects everyone — no refund for the
    // player who chose to leave.
    const remainingPlayers = await redis.hVals(`session:${sessionId}:players`);
    const isSolo = remainingPlayers.length <= 1;

    if (isSolo) {
      // Refund the solo player and cancel the session.
      const refund = await refundStake({
        telegramId: player.telegramId,
        amount: membership.stakeAmount,
        sessionId,
      });
      await redis.hDel(`session:${sessionId}:players`, player.telegramId);
      const { removeSessionPlayer } = require('../repositories/roomRepository');
      await removeSessionPlayer(sessionId, player.telegramId);
      try {
        await cancelSessionInGameService(sessionId);
      } catch (err) {
        if (err.status !== 404 && err.status !== 409) throw err;
      }
      return res.json({
        sessionId,
        left: true,
        refunded: refund.refunded,
        gameCancelled: true,
        balance: refund.balance,
      });
    }

    // Multiple players — cancel affects everyone, no refund for the leaver.
    try {
      await cancelSessionInGameService(sessionId);
    } catch (err) {
      if (err.status !== 404 && err.status !== 409) throw err;
    }
    return res.json({ sessionId, left: true, refunded: false, gameCancelled: true });
  } catch (error) {
    next(error);
  }
});

module.exports = { router, cartelaKeys, releaseRedisCartela };
