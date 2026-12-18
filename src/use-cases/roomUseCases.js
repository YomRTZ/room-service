'use strict';

// roomUseCases.js — room-service business logic; DB via repository, cross-service calls via serviceClients.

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
  removeSessionPlayer,
  leaveSession,
  lockSession,
  reopenSession,
  completeSession,
  persistSessionPhase,
} = require('../repositories/roomRepository');
const {
  resolvePlayer,
  debitStake,
  refundStake,
  notifyGame,
  fetchGameSessionWinners,
  cancelSessionInGameService,
} = require('../services/serviceClients');

const ALLOWED_STAKES = new Set([10, 20, 50, 100]);
const CARTELA_TTL_SECONDS = 60 * 60;
const LIVE_SESSION_STATUSES = ['WAITING', 'SELECTING', 'PLAYING'];

// Redis helpers

function cartelaKeys(sessionId) {
  return {
    cartelas:     `session:${sessionId}:cartelas`,
    reservations: `session:${sessionId}:reservations`,
    players:      `session:${sessionId}:players`,
  };
}

function sessionStateKey(sessionId) {
  return `session:${sessionId}:state`;
}

async function readSessionState(sessionId) {
  const value = await redis.get(sessionStateKey(sessionId));
  return value ? JSON.parse(value) : null;
}

function sessionAcceptsEntries(state) {
  return Boolean(
    state &&
    state.status === 'WAITING' &&
    Number.isFinite(state.entryEndsAt) &&
    Date.now() < state.entryEndsAt
  );
}

// Atomically claim a cartela in Redis; returns false when taken by someone else.
async function reserveRedisCartela(sessionId, telegramId, cartelaNumber) {
  const { cartelas, reservations } = cartelaKeys(sessionId);
  const result = await redis.eval(
    `local owner = redis.call('HGET', KEYS[2], ARGV[1])
     if owner and owner ~= ARGV[2] then return 0 end
     redis.call('SADD', KEYS[1], ARGV[1])
     redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
     redis.call('EXPIRE', KEYS[1], ARGV[3])
     redis.call('EXPIRE', KEYS[2], ARGV[3])
     return 1`,
    {
      keys: [cartelas, reservations],
      arguments: [String(cartelaNumber), telegramId, String(CARTELA_TTL_SECONDS)],
    }
  );
  return Number(result) === 1;
}

// Release a cartela claim only when it is still owned by the same player.
async function releaseRedisCartela(sessionId, telegramId, cartelaNumber) {
  const { cartelas, reservations } = cartelaKeys(sessionId);
  await redis.eval(
    `if redis.call('HGET', KEYS[2], ARGV[1]) == ARGV[2] then
       redis.call('SREM', KEYS[1], ARGV[1])
       redis.call('HDEL', KEYS[2], ARGV[1])
     end
     return 1`,
    {
      keys: [cartelas, reservations],
      arguments: [String(cartelaNumber), telegramId],
    }
  );
}

// Upsert the player hash entry and refresh TTLs on all session keys.
async function addRedisPlayer(sessionId, player, cartelaNumber, stakeAmount, card) {
  const { cartelas, reservations, players } = cartelaKeys(sessionId);
  await redis.hSet(players, player.telegramId, JSON.stringify({
    telegramId:    player.telegramId,
    firstName:     player.firstName,
    username:      player.username,
    stakeAmount,
    cartelaNumber,
    card,
  }));
  await redis.expire(cartelas,     CARTELA_TTL_SECONDS);
  await redis.expire(reservations, CARTELA_TTL_SECONDS);
  await redis.expire(players,      CARTELA_TTL_SECONDS);
}

// Lobby snapshot

// Merge the DB session row with live Redis state into one lobby payload.
async function getLobby(session) {
  const keys     = cartelaKeys(session.id);
  const occupied = (await redis.sMembers(keys.cartelas)).map(Number).sort((a, b) => a - b);
  const players  = await redis.hVals(keys.players);
  const rawState = await redis.get(`session:${session.id}:state`);
  const state    = rawState ? JSON.parse(rawState) : null;

  const derivedStatus = state?.status || (session.status === 'OPEN' ? 'WAITING' : 'FINISHED');

  let winners = state?.winners || null;
  if (!winners && derivedStatus === 'FINISHED') {
    winners = await fetchGameSessionWinners(session.id);
  }

  return {
    sessionId:        session.id,
    roomId:           session.room_id,
    stakeAmount:      Number(session.stake_amount),
    commissionPercent: Number(session.commission_percent),
    status:           derivedStatus,
    countdownEndsAt:  state?.countdownEndsAt || null,
    entryEndsAt:      state?.entryEndsAt || null,
    selectionEndsAt:  state?.selectionEndsAt || null,
    currentBall:      state?.currentBall || null,
    calledNumbers:    state?.calledNumbers || [],
    winners,
    playersCount: players.length,
    occupiedCartelas: occupied,
    cartelas: Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      occupied: occupied.includes(i + 1),
    })),
  };
}

// Authentication

// Resolve the caller's Telegram identity via the player-service.
async function authenticatePlayer(initData) {
  if (!initData) {
    const error = new Error('Open the Mini App in Telegram to join a game.');
    error.status = 401;
    throw error;
  }
  return resolvePlayer(initData);
}

// Use-cases

// Lobby for a stake room; rejoins the player's live membership when present.
async function getLobbyForStake({ initData, stakeAmount }) {
  if (!ALLOWED_STAKES.has(stakeAmount)) {
    const error = new Error('Choose a supported stake: 10, 20, 50, or 100 Birr.');
    error.status = 400;
    throw error;
  }

  const player     = await authenticatePlayer(initData);
  const membership = await findActiveMembership(stakeAmount, player.telegramId);

  if (membership) {
    const state = await readSessionState(membership.id);
    if (state && LIVE_SESSION_STATUSES.includes(state.status)) {
      await notifyGame('/internal/sessions/register', {
        sessionId:         membership.id,
        roomId:            membership.room_id,
        stakeAmount,
        commissionPercent: Number(membership.commission_percent),
        createdAt:         membership.created_at,
      });
      await notifyGame(`/internal/sessions/${membership.id}/refresh`, {});
      return {
        ...(await getLobby(membership)),
        joined:        true,
        cartelaNumber: membership.cartela_number,
        card:          membership.card_data,
      };
    }
  }

  const session = await getOrCreateOpenSession(stakeAmount);
  await notifyGame('/internal/sessions/register', {
    sessionId:         session.id,
    roomId:            session.room_id,
    stakeAmount,
    commissionPercent: Number(session.commission_percent),
    createdAt:         session.created_at,
  });

  return getLobby(session);
}

// Enter a room: reserve a seat, debit the stake, and register the player in Redis.
async function enterRoom({ initData, sessionId, stakeAmount }) {
  if (!Number.isInteger(sessionId) || sessionId <= 0 || !ALLOWED_STAKES.has(stakeAmount)) {
    const error = new Error('Choose a valid stake room.');
    error.status = 400;
    throw error;
  }

  const player = await authenticatePlayer(initData);

  let targetSessionId = sessionId;
  let state           = await readSessionState(targetSessionId);

  // Rejoin path: the player is already seated in a live session.
  if (state && LIVE_SESSION_STATUSES.includes(state.status)) {
    const existing = await redis.hGet(cartelaKeys(targetSessionId).players, player.telegramId);
    if (existing) {
      await notifyGame(`/internal/sessions/${targetSessionId}/refresh`, {});
      return {
        sessionId:     targetSessionId,
        cartelaNumber: JSON.parse(existing).cartelaNumber,
        card:          null,
        balance:       player.balance,
        status:        'joined',
      };
    }
  }

  // The requested room is closed: fall back to a live membership or open the next session.
  if (!sessionAcceptsEntries(state)) {
    const membership      = await findActiveMembership(stakeAmount, player.telegramId);
    const membershipState = membership ? await readSessionState(membership.id) : null;

    if (sessionAcceptsEntries(membershipState)) {
      targetSessionId = membership.id;
      state           = membershipState;
    } else {
      const session = await getOrCreateOpenSession(stakeAmount);
      await notifyGame('/internal/sessions/register', {
        sessionId:         session.id,
        roomId:            session.room_id,
        stakeAmount,
        commissionPercent: Number(session.commission_percent),
        createdAt:         session.created_at,
      });
      targetSessionId = session.id;
      state           = await readSessionState(targetSessionId);
    }

    if (!sessionAcceptsEntries(state)) {
      const error = new Error('This room just closed. Please try joining again.');
      error.status = 409;
      throw error;
    }
  }

  const finalSessionId = targetSessionId;
  const keys           = cartelaKeys(finalSessionId);
  const alreadyIn      = await redis.hGet(keys.players, player.telegramId);
  if (alreadyIn) {
    await notifyGame(`/internal/sessions/${finalSessionId}/refresh`, {});
    return {
      sessionId:     finalSessionId,
      cartelaNumber: JSON.parse(alreadyIn).cartelaNumber,
      card:          null,
      balance:       player.balance,
      status:        'joined',
    };
  }

  const reservation = await reserveRoomEntry({
    sessionId:   finalSessionId,
    telegramId:  player.telegramId,
    stakeAmount,
    firstName:   player.firstName,
    username:    player.username,
    entryEndsAt: state.entryEndsAt,
  });

  // Pay the stake on first entry only; retry-safe via idempotency keys.
  if (!reservation.paid) {
    let debit;
    try {
      debit = await debitStake({
        telegramId:     player.telegramId,
        amount:         stakeAmount,
        idempotencyKey: `stake:${finalSessionId}:${player.telegramId}`,
      });
    } catch (error) {
      if (error.status && error.status < 500) {
        await removeUnpaidReservation(finalSessionId, player.telegramId);
      } else {
        error.code    = 'STAKE_RESULT_UNKNOWN';
        error.message = 'Stake status is being confirmed. Retry entering this room.';
      }
      throw error;
    }

    try {
      await markStakePaid(finalSessionId, player.telegramId);
    } catch (markError) {
      if (markError.code === 'SESSION_LOCKED') {
        const refund = await refundStake({
          telegramId: player.telegramId,
          amount:     stakeAmount,
          sessionId:  finalSessionId,
        });
        await removeUnpaidReservation(finalSessionId, player.telegramId);
        const error = new Error(refund.refunded
          ? 'The room closed before entry completed. Your stake was refunded.'
          : 'The room closed before entry completed. No stake was charged.');
        error.status = 409;
        throw error;
      }
      markError.code    = 'STAKE_FINALIZATION_FAILED';
      markError.message = 'Your stake may have been charged. Retry entering this room to safely finish joining.';
      throw markError;
    }

    player.balance = debit.balance;
  }

  await addRedisPlayer(finalSessionId, player, null, stakeAmount, null);
  await notifyGame(`/internal/sessions/${finalSessionId}/refresh`, {});

  return {
    sessionId:     finalSessionId,
    cartelaNumber: null,
    card:          null,
    balance:       player.balance,
    status:        'joined',
    created:       reservation.created,
  };
}

// Choose a cartela during the selection window; rolls back on any failure.
async function selectCartela({ initData, sessionId, cartelaNumber }) {
  if (!Number.isInteger(sessionId) || sessionId <= 0 ||
      !Number.isInteger(cartelaNumber) || cartelaNumber < 1 || cartelaNumber > 100) {
    const error = new Error('Select an available cartela from 1 to 100.');
    error.status = 400;
    throw error;
  }

  const player   = await authenticatePlayer(initData);
  const rawState = await redis.get(`session:${sessionId}:state`);
  const state    = rawState ? JSON.parse(rawState) : null;

  if (!state || state.status !== 'SELECTING' ||
      !Number.isFinite(state.selectionEndsAt) || Date.now() >= state.selectionEndsAt) {
    const error = new Error('The cartela selection window has ended.');
    error.status = 409;
    throw error;
  }

  const existing = await redis.hGet(cartelaKeys(sessionId).players, player.telegramId);
  if (!existing) {
    const error = new Error('Enter the room before choosing a cartela.');
    error.status = 409;
    throw error;
  }

  const existingData = JSON.parse(existing);
  if (existingData.cartelaNumber !== null && existingData.cartelaNumber !== cartelaNumber) {
    const error = new Error(`You already selected cartela ${existingData.cartelaNumber}.`);
    error.status = 409;
    throw error;
  }

  const assignment = await assignCartela({
    sessionId,
    telegramId: player.telegramId,
    cartelaNumber,
    card:            existingData.card || generateCard(),
    selectionEndsAt: state.selectionEndsAt,
  });

  if (!await reserveRedisCartela(sessionId, player.telegramId, cartelaNumber)) {
    if (assignment.created) await clearCartelaSelection(sessionId, player.telegramId);
    const error = new Error('That cartela has already been selected.');
    error.status = 409;
    throw error;
  }

  const card = assignment.card;
  try {
    await addRedisPlayer(sessionId, player, cartelaNumber, existingData.stakeAmount, card);
    await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
  } catch (error) {
    if (assignment.created) {
      await releaseRedisCartela(sessionId, player.telegramId, cartelaNumber);
      await clearCartelaSelection(sessionId, player.telegramId);
      await addRedisPlayer(sessionId, player, null, existingData.stakeAmount, null);
    }
    throw error;
  }

  return { sessionId, cartelaNumber, card, status: 'selected' };
}

// Leave a room before the game starts; refunds unless leaving harms other players.
async function leaveRoom({ initData, sessionId }) {
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    const error = new Error('Invalid session ID.');
    error.status = 400;
    throw error;
  }

  const player   = await authenticatePlayer(initData);
  const rawState = await redis.get(`session:${sessionId}:state`);
  const state    = rawState ? JSON.parse(rawState) : null;

  if (!state || !['WAITING', 'SELECTING'].includes(state.status)) {
    const error = new Error('You cannot leave a game that is already in progress.');
    error.status = 409;
    throw error;
  }

  const membership = await leaveSession(sessionId, player.telegramId);
  if (!membership.found) {
    const error = new Error('You are not in this room.');
    error.status = 404;
    throw error;
  }

  // Unpaid reservation: clean up only.
  if (!membership.stakePaid) {
    await redis.hDel(`session:${sessionId}:players`, player.telegramId);
    await removeUnpaidReservation(sessionId, player.telegramId);
    await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
    return { sessionId, left: true, refunded: false, gameCancelled: false };
  }

  // Paid without a cartela: refund and remove.
  if (!membership.cartelaChosen) {
    const refund = await refundStake({
      telegramId: player.telegramId,
      amount:     membership.stakeAmount,
      sessionId,
    });
    await redis.hDel(`session:${sessionId}:players`, player.telegramId);
    await removeSessionPlayer(sessionId, player.telegramId);
    await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
    return {
      sessionId,
      left:          true,
      refunded:      refund.refunded,
      gameCancelled: false,
      balance:       refund.balance,
    };
  }

  // Paid with a cartela: solo leaver gets refunded and the session is cancelled.
  const remaining = await redis.hVals(`session:${sessionId}:players`);
  const isSolo    = remaining.length <= 1;

  if (isSolo) {
    const refund = await refundStake({
      telegramId: player.telegramId,
      amount:     membership.stakeAmount,
      sessionId,
    });
    await redis.hDel(`session:${sessionId}:players`, player.telegramId);
    await removeSessionPlayer(sessionId, player.telegramId);
    try { await cancelSessionInGameService(sessionId); } catch (err) {
      if (err.status !== 404 && err.status !== 409) throw err;
    }
    return {
      sessionId,
      left:          true,
      refunded:      refund.refunded,
      gameCancelled: true,
      balance:       refund.balance,
    };
  }

  // Multiple players remain: cancelling affects everyone, so no refund.
  try { await cancelSessionInGameService(sessionId); } catch (err) {
    if (err.status !== 404 && err.status !== 409) throw err;
  }
  return { sessionId, left: true, refunded: false, gameCancelled: true };
}

// Internal use-cases (game-service)

// Lock a session and refund every player who never selected a cartela.
async function lockSessionAndRefundUnselected(sessionId) {
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    const error = new Error('Invalid session ID.');
    error.status = 400;
    throw error;
  }
  const unselectedPlayers = await lockSession(sessionId);
  const expiredPlayers    = [];

  for (const player of unselectedPlayers) {
    const refund = await refundStake({
      telegramId: player.telegramId,
      amount:     player.stakeAmount,
      sessionId,
    });
    await redis.hDel(`session:${sessionId}:players`, player.telegramId);
    await removeSessionPlayer(sessionId, player.telegramId);
    expiredPlayers.push({ telegramId: player.telegramId, refunded: refund.refunded });
  }

  return { sessionId, status: 'LOCKED', expiredPlayers };
}

// Reopen a prematurely locked session (solo-player timer restart).
async function reopenSessionUseCase(sessionId) {
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    const error = new Error('Invalid session ID.');
    error.status = 400;
    throw error;
  }
  const updated = await reopenSession(sessionId);
  return { sessionId, status: 'OPEN', updated };
}

// Mark a session completed once its game has ended.
async function completeSessionUseCase(sessionId) {
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    const error = new Error('Invalid session ID.');
    error.status = 400;
    throw error;
  }
  const updated = await completeSession(sessionId);
  return { sessionId, status: 'COMPLETED', updated };
}

// Persist a phase-boundary update pushed by the game-service.
async function persistPhase(sessionId, phase) {
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    const error = new Error('Invalid session ID.');
    error.status = 400;
    throw error;
  }
  await persistSessionPhase(sessionId, phase);
  return { sessionId, updated: true };
}

module.exports = {
  getLobbyForStake,
  enterRoom,
  selectCartela,
  leaveRoom,
  lockSessionAndRefundUnselected,
  reopenSessionUseCase,
  completeSessionUseCase,
  persistPhase,
  cartelaKeys,
  releaseRedisCartela,
};
