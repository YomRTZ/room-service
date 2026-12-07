const express = require('express');
const redis = require('../config/redis');
const requireInternalKey = require('../middleware/requireInternalKey');
const { lockSession, removeSessionPlayer } = require('../repositories/roomRepository');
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

module.exports = router;
