const express = require('express');
const redis = require('./config/redis');
const roomRoutes = require('./routes/roomRoutes');
const internalRoutes = require('./routes/internalRoutes');
const runMigrations = require('./config/runMigrations');

const app = express();
const PORT = Number(process.env.PORT || 3002);
const allowedOrigins = [...new Set([
  ...(process.env.WEB_APP_ORIGIN || '').split(','),
  'http://localhost:5173',
].map((value) => {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return '';
  }
}).filter(Boolean))];

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  const origin = req.get('Origin');

  if (origin && allowedOrigins.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Telegram-Init-Data');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(origin && !allowedOrigins.includes(origin) ? 403 : 204);
  }
  next();
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api/rooms', roomRoutes.router);
app.use('/internal', internalRoutes);
app.use((error, _req, res, _next) => {
  const statusByCode = {
    ROOM_NOT_FOUND: 404,
    SESSION_LOCKED: 409,
    STAKE_MISMATCH: 409,
    CARTELA_TAKEN: 409,
    ALREADY_JOINED: 409,
    NOT_JOINED: 409,
    INSUFFICIENT_BALANCE: 402,
    PLAYER_NOT_FOUND: 404,
    PLAYER_BANNED: 403,
    IDEMPOTENCY_CONFLICT: 409,
    GAME_SERVICE_UNAVAILABLE: 503,
    STAKE_FINALIZATION_FAILED: 503,
    STAKE_RESULT_UNKNOWN: 503,
  };
  const status = error.status || statusByCode[error.code] || 500;
  if (status === 500) console.error('[room-service] Request error:', error);
  res.status(status).json({
    error: status === 500 ? 'Internal room-service error.' : error.message,
    ...(error.balance === undefined ? {} : { balance: error.balance }),
    ...(['GAME_SERVICE_UNAVAILABLE', 'STAKE_FINALIZATION_FAILED', 'STAKE_RESULT_UNKNOWN'].includes(error.code)
      ? { retryable: true }
      : {}),
  });
});

function startKeepAlive(port) {
  const interval = 4 * 60 * 1000;
  setInterval(() => {
    fetch(`http://127.0.0.1:${port}/health`).catch(() => {});
  }, interval);
}

async function start() {
  for (const name of ['INTERNAL_API_KEY', 'PLAYER_SERVICE_URL', 'GAME_SERVICE_URL']) {
    if (!process.env[name]) throw new Error(`${name} is required.`);
  }
  await redis.connect();
  await runMigrations();
  app.listen(PORT, () => {
    console.log(`room-service running on port ${PORT}`);
    startKeepAlive(PORT);
  });
}

start().catch((error) => {
  console.error('[room-service] Startup error:', error);
  process.exit(1);
});
