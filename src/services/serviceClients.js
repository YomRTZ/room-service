'use strict';

// serviceClients.js — every outbound HTTP call made by the room-service.

const INTERNAL_API_KEY   = process.env.INTERNAL_API_KEY;
const PLAYER_SERVICE_URL = process.env.PLAYER_SERVICE_URL;
const GAME_SERVICE_URL   = process.env.GAME_SERVICE_URL;
const SERVICE_REQUEST_TIMEOUT_MS = 15_000;
const SERVICE_REQUEST_ATTEMPTS   = 3;
const SERVICE_RETRY_DELAY_MS    = 1_000;

function waitForRetry() {
  return new Promise((resolve) => setTimeout(resolve, SERVICE_RETRY_DELAY_MS));
}

// POST JSON with retry on 5xx; throws a status-tagged error on failure.
async function postJson(url, body, internal = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (internal) headers['X-Internal-Api-Key'] = INTERNAL_API_KEY;

  let response = null;
  for (let attempt = 0; attempt < SERVICE_REQUEST_ATTEMPTS; attempt += 1) {
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SERVICE_REQUEST_TIMEOUT_MS),
      });
      if (response.status < 500 || attempt === SERVICE_REQUEST_ATTEMPTS - 1) break;
      await response.body?.cancel();
    } catch (cause) {
      if (attempt === SERVICE_REQUEST_ATTEMPTS - 1) {
        const error = new Error('A required internal service is unavailable.');
        error.status = 503;
        error.cause = cause;
        throw error;
      }
    }
    await waitForRetry();
  }

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `Service request failed with status ${response.status}.`);
    error.status = response.status;
    error.code = result.code;
    error.balance = result.balance;
    throw error;
  }
  return result;
}

// Player-service calls

// Resolve a Telegram identity from initData.
async function resolvePlayer(initData) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/players/resolve`, { initData });
}

// Debit a room stake in the player's wallet.
async function debitStake({ telegramId, amount, idempotencyKey }) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/wallet/stakes/debit`, {
    telegramId,
    amount,
    idempotencyKey,
  });
}

// Refund an unselected-room stake in the player's wallet.
async function refundStake({ telegramId, amount, sessionId }) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/wallet/stakes/refund`, {
    telegramId,
    amount,
    originalIdempotencyKey: `stake:${sessionId}:${telegramId}`,
    idempotencyKey: `refund:unselected:${sessionId}:${telegramId}`,
  });
}

// Game-service calls

// Notify the game-service (session register/refresh, etc.).
async function notifyGame(path, body) {
  return postJson(`${GAME_SERVICE_URL}${path}`, body);
}

// Best-effort winners lookup; returns null on any failure.
async function fetchGameSessionWinners(sessionId) {
  try {
    const response = await fetch(`${GAME_SERVICE_URL}/internal/sessions/${sessionId}/winners`, {
      headers: { 'X-Internal-Api-Key': INTERNAL_API_KEY },
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => ({}));
    return Array.isArray(body.winners) ? body.winners : null;
  } catch {
    return null;
  }
}

// Cancel a session in the game-service.
async function cancelSessionInGameService(sessionId) {
  return postJson(`${GAME_SERVICE_URL}/internal/sessions/${sessionId}/cancel`, {});
}

module.exports = {
  resolvePlayer,
  debitStake,
  refundStake,
  notifyGame,
  fetchGameSessionWinners,
  cancelSessionInGameService,
};
