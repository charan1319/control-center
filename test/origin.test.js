import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';

// ──────────────────────────────────────────────
// Setup: isolated temp database, real listener on an ephemeral port
// (WebSocket upgrades cannot be exercised through app.inject)
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-origin-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer, originAllowed } = await import('../server.js');

let app;
let base; // e.g. 127.0.0.1:43123

before(async () => {
  app = await buildServer({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// Open a WebSocket with the given Origin header; resolves 'open' or the HTTP
// status the upgrade was rejected with.
function tryUpgrade(path, origin) {
  return new Promise((resolve) => {
    const headers = origin === undefined ? {} : { origin };
    const ws = new WebSocket(`ws://${base}${path}`, { headers });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.on('error', () => resolve('error'));
  });
}

describe('originAllowed', () => {
  it('accepts a missing Origin and a matching one, with default ports normalized', () => {
    assert.equal(originAllowed(undefined, 'localhost:7700'), true);
    assert.equal(originAllowed('http://localhost:7700', 'localhost:7700'), true);
    assert.equal(originAllowed('https://cc.example.ts.net', 'cc.example.ts.net'), true);
    assert.equal(originAllowed('https://cc.example.ts.net', 'cc.example.ts.net:443'), true);
    assert.equal(originAllowed('HTTP://LOCALHOST:7700', 'localhost:7700'), true);
  });

  it('accepts the proxied host when a reverse proxy rewrote Host', () => {
    assert.equal(originAllowed('https://cc.example.ts.net', '127.0.0.1:7700', 'cc.example.ts.net'), true);
  });

  it('rejects foreign, malformed and "null" origins', () => {
    assert.equal(originAllowed('http://evil.example', 'localhost:7700'), false);
    assert.equal(originAllowed('http://localhost:7701', 'localhost:7700'), false);
    assert.equal(originAllowed('null', 'localhost:7700'), false);
    assert.equal(originAllowed('not a url', 'localhost:7700'), false);
    assert.equal(originAllowed('http://localhost:7700', undefined), false);
  });
});

describe('Same-origin guard on HTTP routes', () => {
  it('rejects a cross-origin body-less POST before the handler runs', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/cleanup-zombies',
      headers: { origin: 'http://evil.example', host: base },
    });
    assert.equal(res.statusCode, 403);
  });

  it('lets same-origin and origin-less requests through', async () => {
    const same = await app.inject({ method: 'POST', url: '/api/sessions/cleanup-zombies', headers: { origin: `http://${base}`, host: base } });
    assert.equal(same.statusCode, 200);
    const none = await app.inject({ method: 'POST', url: '/api/sessions/cleanup-zombies', headers: { host: base } });
    assert.equal(none.statusCode, 200);
  });
});

describe('Same-origin guard on WebSocket upgrades', () => {
  it('rejects a cross-site upgrade to the event and terminal sockets', async () => {
    assert.equal(await tryUpgrade('/ws/events', 'http://evil.example'), 403);
    assert.equal(await tryUpgrade('/ws/terminal/any-session', 'http://evil.example'), 403);
  });

  it('accepts a same-origin upgrade', async () => {
    assert.equal(await tryUpgrade('/ws/events', `http://${base}`), 'open');
  });
});
