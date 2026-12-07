const express = require('express');
const redis = require('../config/redis');
const generateCard = require('../domain/generateCard');
const {
  findActiveMembership,
  getOrCreateOpenSession,
  reservePlayer,
  markStakePaid,
  removeUnpaidReservation,
} = require('../repositories/roomRepository');
const {
  resolvePlayer,
  debitStake,
  notifyGame,
} = require('../services/serviceClients');

const router = express.Router();
const ALLOWED_STAKES = new Set([10, 20, 50, 100]);
const CARTELA_TTL_SECONDS = 60 * 60;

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
       redis.call('HDEL', KEYS[3], ARGV[2])
     end
     return 1`,
    {
      keys: [keys.cartelas, keys.reservations, keys.players],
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
  const state = stateValue ? JSON.parse(stateValue) : { status: 'WAITING' };

  return {
    sessionId: session.id,
    roomId: session.room_id,
    stakeAmount: Number(session.stake_amount),
    commissionPercent: Number(session.commission_percent),
    status: state.status || 'WAITING',
    countdownEndsAt: state.countdownEndsAt || null,
    currentBall: state.currentBall || null,
    calledNumbers: state.calledNumbers || [],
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
      const stateValue = await redis.get(`session:${membership.id}:state`);
      const state = stateValue ? JSON.parse(stateValue) : null;
      if (state && ['WAITING', 'COUNTDOWN', 'PLAYING'].includes(state.status)) {
        await notifyGame('/internal/sessions/register', {
          sessionId: membership.id,
          roomId: membership.room_id,
          stakeAmount,
          commissionPercent: Number(membership.commission_percent),
          createdAt: membership.created_at,
        });
        await notifyGame(`/internal/sessions/${membership.id}/refresh`, {});
        await notifyGame(`/internal/sessions/${membership.id}/start`, {});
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

router.post('/join', async (req, res, next) => {
  let reservation;
  const { sessionId, stakeAmount, cartelaNumber } = req.body || {};

  try {
    if (!Number.isInteger(sessionId) || sessionId <= 0 ||
        !ALLOWED_STAKES.has(stakeAmount) ||
        !Number.isInteger(cartelaNumber) || cartelaNumber < 1 || cartelaNumber > 100) {
      return res.status(400).json({ error: 'Select a valid stake and an available cartela from 1 to 100.' });
    }

    const player = await authenticatePlayer(req);
    const keys = cartelaKeys(sessionId);
    const existingPlayer = await redis.hGet(keys.players, player.telegramId);
    const existingReservation = await redis.hGet(keys.reservations, String(cartelaNumber));
    if (existingPlayer) {
      const membership = JSON.parse(existingPlayer);
      if (membership.cartelaNumber !== cartelaNumber) {
        return res.status(409).json({ error: `You already joined with cartela ${membership.cartelaNumber}.` });
      }
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
      await notifyGame(`/internal/sessions/${sessionId}/start`, {});
      return res.json({
        sessionId,
        cartelaNumber,
        card: membership.card,
        balance: player.balance,
        status: 'joined',
      });
    }

    const stateValue = await redis.get(`session:${sessionId}:state`);
    if (stateValue) {
      const state = JSON.parse(stateValue);
      if (state.status === 'LOCKED' || state.status === 'PLAYING' ||
          (state.countdownEndsAt && Date.now() >= state.countdownEndsAt)) {
        return res.status(409).json({ error: 'The countdown has ended. Refresh to join the next game.' });
      }
    }
    if (existingReservation && existingReservation !== player.telegramId) {
      return res.status(409).json({ error: 'That cartela has already been selected.' });
    }

    reservation = await reservePlayer({
      sessionId,
      telegramId: player.telegramId,
      cartelaNumber,
      stakeAmount,
      firstName: player.firstName,
      username: player.username,
      card: generateCard(),
    });

    if (!await reserveRedisCartela(sessionId, player.telegramId, cartelaNumber)) {
      if (reservation.created) await removeUnpaidReservation(sessionId, player.telegramId);
      return res.status(409).json({ error: 'That cartela has already been selected.' });
    }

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
          await releaseRedisCartela(sessionId, player.telegramId, cartelaNumber);
        } else {
          error.code = 'STAKE_RESULT_UNKNOWN';
          error.message = 'Stake status is being confirmed. Retry with the same cartela before choosing another.';
        }
        throw error;
      }
      try {
        await markStakePaid(sessionId, player.telegramId);
      } catch {
        const error = new Error('Your stake may have been charged. Retry with the same cartela to safely finish joining.');
        error.code = 'STAKE_FINALIZATION_FAILED';
        throw error;
      }
      player.balance = debit.balance;
    }

    const card = reservation.card;
    await addRedisPlayer(sessionId, player, cartelaNumber, stakeAmount, card);

    try {
      await notifyGame(`/internal/sessions/${sessionId}/refresh`, {});
      await notifyGame(`/internal/sessions/${sessionId}/start`, {});
    } catch (error) {
      error.code = 'GAME_SERVICE_UNAVAILABLE';
      error.message = 'Your seat and stake are saved, but the game timer could not start. Retry this same cartela.';
      throw error;
    }

    res.status(reservation.created ? 201 : 200).json({
      sessionId,
      cartelaNumber,
      card,
      balance: player.balance,
      status: 'joined',
    });
  } catch (error) {
    next(error);
  }
});

module.exports = { router, cartelaKeys, releaseRedisCartela };
