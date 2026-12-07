const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('retries transient connection failures to internal services', async (t) => {
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    request.resume();
    if (requests === 1) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'application/json',
      Connection: 'close',
    });
    response.end(JSON.stringify({ telegramId: '123' }));
  });
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

  const previousPlayerServiceUrl = process.env.PLAYER_SERVICE_URL;
  const previousInternalApiKey = process.env.INTERNAL_API_KEY;
  const clientPath = require.resolve('./serviceClients');
  process.env.PLAYER_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_API_KEY = 'test-internal-key';
  delete require.cache[clientPath];

  t.after(async () => {
    delete require.cache[clientPath];
    if (previousPlayerServiceUrl === undefined) delete process.env.PLAYER_SERVICE_URL;
    else process.env.PLAYER_SERVICE_URL = previousPlayerServiceUrl;
    if (previousInternalApiKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = previousInternalApiKey;
    await new Promise((resolve) => server.close(resolve));
  });

  const { resolvePlayer } = require('./serviceClients');
  const result = await resolvePlayer('test-init-data');

  assert.deepEqual(result, { telegramId: '123' });
  assert.equal(requests, 2);
});
