const express = require('express');
const redis = require('../config/redis');
const requireInternalKey = require('../middleware/requireInternalKey');
const { lockSession, reopenSession, completeSession, removeSessionPlayer, persistSessionPhase } = require('../repositories/roomRepository');
const { refundStake } = require('../services/serviceClients');

const router = express.Router();
router.use(requireInternalKey);

router.post('/sessions/:sessionId/lock', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }
    const unselectedPlayers = await lockSession(sessionId);
    const expiredPlayers = [];
    for (const player of unselectedPlayers) {
      const refund = await refundStake({
        telegramId: player.telegramId,
        amount: player.stakeAmount,
        sessionId,
      });
      await redis.hDel(`session:${sessionId}:players`, player.telegramId);
      await removeSessionPlayer(sessionId, player.telegramId);
      expiredPlayers.push({
        telegramId: player.telegramId,
        refunded: refund.refunded,
      });
    }
    res.json({
      sessionId,
      status: 'LOCKED',
      expiredPlayers,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/sessions/:sessionId/reopen', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }
    const updated = await reopenSession(sessionId);
    res.json({ sessionId, status: 'OPEN', updated });
  } catch (error) {
    next(error);
  }
});

router.post('/sessions/:sessionId/complete', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }
    const updated = await completeSession(sessionId);
    res.json({ sessionId, status: 'COMPLETED', updated });
  } catch (error) {
    next(error);
  }
});

// Called by game-service whenever a phase boundary is crossed so the
// room_sessions row always reflects the durable lifecycle timestamps.
router.post('/sessions/:sessionId/phase', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }
    const { entryEndsAt, selectionEndsAt, lockedAt, cancelledAt, playerCount } = req.body || {};
    await persistSessionPhase(sessionId, { entryEndsAt, selectionEndsAt, lockedAt, cancelledAt, playerCount });
    res.json({ sessionId, updated: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
