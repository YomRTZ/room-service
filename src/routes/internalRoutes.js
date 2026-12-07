const express = require('express');
const requireInternalKey = require('../middleware/requireInternalKey');
const { lockSession } = require('../repositories/roomRepository');

const router = express.Router();
router.use(requireInternalKey);

router.post('/sessions/:sessionId/lock', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }
    const updated = await lockSession(sessionId);
    res.json({ sessionId, status: 'LOCKED', updated });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
