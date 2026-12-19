import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Temp database for test isolation, and the header's own Claude reader switched
// off: this file is about what the server does with the kept readings, and must
// never reach for a sign-in or the network on whatever machine runs it.
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-limits-route-test-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.CC_CLAUDE_LIMITS_API = 'false';
const { buildServer } = await import('../server.js');
const { LimitReadingStore, LimitsCollector } = await import('../limits-collector.js');

const NOW = Date.now();
const iso = ms => new Date(ms).toISOString();

let app;
let database;
let ran;

before(async () => {
  database = new Database(':memory:');
  ran = { codex: 0, claude: 0 };
  const collector = new LimitsCollector({
    store: new LimitReadingStore(database),
    readCodexAppServerImpl: async () => { ran.codex += 1; return { ok: false, error: 'stand-in' }; },
    runClaudeProbeImpl: async () => { ran.claude += 1; return { ok: false, readings: [], error: 'stand-in' }; },
  });
  app = await buildServer({ logger: false, limitsCollector: collector });
  await app.ready();
});

after(async () => {
  await app.close();
  database.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('plan limits through the server', () => {
  it('builds without starting the timer or running either CLI', () => {
    assert.equal(app.limitsCollector.timer, null);
    assert.deepEqual(ran, { codex: 0, claude: 0 });
  });

  it('takes a status line report and serves it in the snapshot', async () => {
    const posted = await app.inject({
      method: 'POST',
      url: '/api/hooks/statusline',
      payload: {
        session_id: 'route-1',
        version: '2.1.340',
        rate_limits: {
          five_hour: { used_percentage: 23.5, resets_at: Math.round((NOW + 3 * 3_600_000) / 1000) },
          seven_day: { used_percentage: 41.2, resets_at: Math.round((NOW + 4 * 86_400_000) / 1000) },
        },
        fingerprint: { api_ms: 2300, requests: 14, input: 15500, output: 1200 },
      },
    });
    assert.equal(posted.statusCode, 204);

    const snapshot = (await app.inject({ method: 'GET', url: '/api/limits/snapshot' })).json();
    assert.deepEqual(snapshot.providers.claude.windows.map(window => [window.label, window.percent, window.source]), [
      ['5-hour', 23.5, 'statusline'],
      ['Weekly', 41.2, 'statusline'],
    ]);
    assert.equal(snapshot.providers.claude.statusline.reporting, true);
  });

  it('fills the header\'s Claude gauge from the kept reading when its own reader is off', async () => {
    const body = (await app.inject({ method: 'GET', url: '/api/limits' })).json();
    assert.equal(body.claude.source, 'kept');
    assert.equal(body.claude.error, null);
    assert.deepEqual(body.claude.limits.map(limit => [limit.label, limit.percent]), [['session', 24], ['weekly', 41]]);
    assert.ok(Date.parse(body.claude.measuredAt) >= NOW - 60_000);
    assert.ok(Array.isArray(body.codex.limits));
    assert.deepEqual(ran, { codex: 0, claude: 0 }, 'reading the header never runs a check');
  });

  it('rejects a cross-site request to run a check', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/limits/check',
      headers: { origin: 'https://elsewhere.example', host: 'localhost:7700' },
      payload: { provider: 'codex' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(ran.codex, 0);
  });

  it('serves the readings as chart points', async () => {
    const body = (await app.inject({ method: 'GET', url: '/api/limits/history?hours=1' })).json();
    assert.equal(body.providers.claude.five_hour[0].percent, 23.5);
    assert.ok(body.providers.claude.five_hour[0].t >= iso(NOW - 60_000));
  });
});
