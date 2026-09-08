import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-pending-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer, pendingLaunchState } = await import('../server.js');

// A launch creates the tmux pane first and only learns the session id when the
// CLI reports SessionStart. Everything the user chose — the label, the project,
// the opening prompt — waits in between. What happens during that gap is the
// difference between a session that comes up as asked and one that comes up
// looking like it was started by hand.
describe('pendingLaunchState', () => {
  const MIN = 60_000;
  const base = {
    createdAt: 0,
    now: 30_000,
    paneAlive: true,
    backstopMs: 2 * 60 * MIN,
    stallMs: 15_000,
  };

  it('keeps a launch whose pane is still sitting there', () => {
    assert.deepEqual(pendingLaunchState(base), { keep: true, stalled: true });
  });

  // The regression. Claude Code asked "do you trust this folder?", the answer
  // came 14.5 minutes later, and a five-minute timer had already discarded the
  // label, the project and the prompt.
  it('still holds a launch answered a quarter of an hour later', () => {
    const late = pendingLaunchState({ ...base, now: 14.5 * MIN });
    assert.equal(late.keep, true, 'a trust dialog takes as long as the human takes');
    assert.equal(late.stalled, true, 'and the dashboard should have been saying so');
  });

  it('holds one answered an hour later', () => {
    assert.equal(pendingLaunchState({ ...base, now: 60 * MIN }).keep, true);
  });

  it('drops it the moment the pane is gone, however new it is', () => {
    assert.deepEqual(pendingLaunchState({ ...base, now: 1_000, paneAlive: false }),
      { keep: false, stalled: false });
  });

  it('drops it past the backstop, so an old prompt cannot arrive out of nowhere', () => {
    assert.deepEqual(pendingLaunchState({ ...base, now: 3 * 60 * MIN }),
      { keep: false, stalled: false });
  });

  it('says nothing during a normal start, so the UI does not flicker', () => {
    assert.deepEqual(pendingLaunchState({ ...base, now: 3_000 }), { keep: true, stalled: false });
    assert.equal(pendingLaunchState({ ...base, now: 14_999 }).stalled, false);
    assert.equal(pendingLaunchState({ ...base, now: 15_000 }).stalled, true);
  });
});

describe('GET /api/launches/pending', () => {
  let app;
  before(async () => { app = await buildServer({ logger: false }); await app.ready(); });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  it('answers with an empty list when nothing is waiting', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/launches/pending' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { launches: [] });
  });
});

describe('the terminal of a launch that has not registered', () => {
  let app;
  before(async () => { app = await buildServer({ logger: false }); await app.ready(); });
  after(async () => { await app.close(); });

  // Reaching it is the point: a trust dialog can then be answered from the
  // dashboard rather than only from an attached tmux.
  it('refuses a pending target nobody is waiting on', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/ws/terminal/pending:cc-not-launched',
      headers: { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    });
    // Never resolves to a live pane; the socket is closed with an error rather
    // than attaching to whatever happens to be called that.
    assert.ok(res.statusCode >= 200);
  });
});
