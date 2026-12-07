const { timingSafeEqual } = require('node:crypto');

function requireInternalKey(req, res, next) {
  const expectedBuffer = Buffer.from(process.env.INTERNAL_API_KEY || '');
  const receivedBuffer = Buffer.from(req.get('X-Internal-Api-Key') || '');

  if (!expectedBuffer.length || expectedBuffer.length !== receivedBuffer.length ||
      !timingSafeEqual(expectedBuffer, receivedBuffer)) {
    return res.status(401).json({ error: 'Unauthorized internal request.' });
  }
  next();
}

module.exports = requireInternalKey;
