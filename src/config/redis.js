const { createClient } = require('redis');

if (!process.env.REDIS_URL) {
  throw new Error('REDIS_URL is required.');
}

const redis = createClient({ url: process.env.REDIS_URL });
redis.on('error', (error) => console.error('[room-service] Redis error:', error));

module.exports = redis;
