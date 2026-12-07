const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;
const PLAYER_SERVICE_URL = process.env.PLAYER_SERVICE_URL;
const GAME_SERVICE_URL = process.env.GAME_SERVICE_URL;

async function postJson(url, body, internal = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (internal) headers['X-Internal-Api-Key'] = INTERNAL_API_KEY;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch (cause) {
    const error = new Error('A required internal service is unavailable.');
    error.status = 503;
    error.cause = cause;
    throw error;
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

async function resolvePlayer(initData) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/players/resolve`, { initData });
}

async function debitStake({ telegramId, amount, idempotencyKey }) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/wallet/stakes/debit`, {
    telegramId,
    amount,
    idempotencyKey,
  });
}

async function refundStake({ telegramId, amount, sessionId }) {
  return postJson(`${PLAYER_SERVICE_URL}/internal/wallet/stakes/refund`, {
    telegramId,
    amount,
    originalIdempotencyKey: `stake:${sessionId}:${telegramId}`,
    idempotencyKey: `refund:unselected:${sessionId}:${telegramId}`,
  });
}

async function notifyGame(path, body) {
  return postJson(`${GAME_SERVICE_URL}${path}`, body);
}

module.exports = { resolvePlayer, debitStake, refundStake, notifyGame };
