'use strict';

// internalRoutes.js — internal HTTP glue for the room-service; logic lives in use-cases.

const express = require('express');
const requireInternalKey = require('../middleware/requireInternalKey');
const {
  lockSessionAndRefundUnselected,
  reopenSessionUseCase,
  completeSessionUseCase,
  persistPhase,
} = require('../use-cases/roomUseCases');

const router = express.Router();
router.use(requireInternalKey);

// Lock a session and refund players who never selected a cartela.
router.post('/sessions/:sessionId/lock', async (req, res, next) => {
  try {
    res.json(await lockSessionAndRefundUnselected(Number(req.params.sessionId)));
  } catch (error) {
    next(error);
  }
});

// Reopen a prematurely locked session.
router.post('/sessions/:sessionId/reopen', async (req, res, next) => {
  try {
    res.json(await reopenSessionUseCase(Number(req.params.sessionId)));
  } catch (error) {
    next(error);
  }
});

// Mark a session completed after the game ends.
router.post('/sessions/:sessionId/complete', async (req, res, next) => {
  try {
    res.json(await completeSessionUseCase(Number(req.params.sessionId)));
  } catch (error) {
    next(error);
  }
});

// Persist a phase-boundary update pushed by the game-service.
router.post('/sessions/:sessionId/phase', async (req, res, next) => {
  try {
    const { entryEndsAt, selectionEndsAt, lockedAt, cancelledAt, playerCount } = req.body || {};
    res.json(await persistPhase(Number(req.params.sessionId), {
      entryEndsAt, selectionEndsAt, lockedAt, cancelledAt, playerCount,
    }));
  } catch (error) {
    next(error);
  }
});

module.exports = router;
