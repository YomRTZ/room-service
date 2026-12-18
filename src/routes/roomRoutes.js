'use strict';

// roomRoutes.js — public HTTP glue for the room-service; logic lives in use-cases.

const express = require('express');
const {
  getLobbyForStake,
  enterRoom,
  selectCartela,
  leaveRoom,
  cartelaKeys,
  releaseRedisCartela,
} = require('../use-cases/roomUseCases');

const router = express.Router();

// Lobby snapshot for a stake room (rejoins a live membership when present).
router.get('/lobby', async (req, res, next) => {
  try {
    res.json(await getLobbyForStake({
      initData: req.get('X-Telegram-Init-Data'),
      stakeAmount: Number(req.query.stake),
    }));
  } catch (error) {
    next(error);
  }
});

// Enter a room: reserve a seat, debit the stake, register in Redis.
router.post('/enter', async (req, res, next) => {
  try {
    const { sessionId, stakeAmount } = req.body || {};
    const result = await enterRoom({
      initData: req.get('X-Telegram-Init-Data'),
      sessionId,
      stakeAmount,
    });
    res.status(result.created ? 201 : 200).json(result);
  } catch (error) {
    next(error);
  }
});

// Choose a cartela during the selection window.
router.post('/cartela', async (req, res, next) => {
  try {
    const { sessionId, cartelaNumber } = req.body || {};
    res.json(await selectCartela({
      initData: req.get('X-Telegram-Init-Data'),
      sessionId,
      cartelaNumber,
    }));
  } catch (error) {
    next(error);
  }
});

// Leave a room before the game starts (refunds when applicable).
router.post('/leave', async (req, res, next) => {
  try {
    const { sessionId } = req.body || {};
    res.json(await leaveRoom({
      initData: req.get('X-Telegram-Init-Data'),
      sessionId,
    }));
  } catch (error) {
    next(error);
  }
});

module.exports = { router, cartelaKeys, releaseRedisCartela };
