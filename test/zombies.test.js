import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ──────────────────────────────────────────────
// Setup: isolated temp database
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-zombie-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const db = await import('../db.js');
const raw = db.default;
const { buildServer } = await import('../server.js');

let app;

before(async () => {
  app = await buildServer({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const status = async (id) => (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().status;

// Seed a session row directly so creation time and heartbeat age can be controlled.
// tmux names use a synthetic prefix that never matches a real session.
function seed(id, { tmux = null, createdAgo = '0 minutes', heartbeatAgo = null, status = 'active' } = {}) {
  db.upsertSession({ session_id: id, cwd: '/tmp/zombies', model: null, transcript: null, cli_type: 'claude' });
  raw.prepare(`UPDATE sessions SET tmux_target = ?, status = ?, created_at = datetime('now', ?) WHERE session_id = ?`)
    .run(tmux, status, `-${createdAgo}`, id);
  if (heartbeatAgo !== null) {
    db.upsertHeartbeat({ session_id: id, tool_name: 'Bash' });
    raw.prepare(`UPDATE heartbeats SET last_seen = datetime('now', ?) WHERE session_id = ?`).run(`-${heartbeatAgo}`, id);
  }
}

describe('Zombie cleanup', () => {
  before(() => {
    seed('z-tmux-old', { tmux: 'cctest-zombie-a', createdAgo: '10 minutes', heartbeatAgo: '1 minutes' });
    seed('z-tmux-new', { tmux: 'cctest-zombie-b', createdAgo: '0 minutes' });
    seed('z-notmux-quiet', { heartbeatAgo: '5 hours' });
    seed('z-notmux-fresh', { heartbeatAgo: '1 minutes' });
    seed('z-notmux-waiting', { heartbeatAgo: '5 hours', status: 'waiting_permission' });
    seed('z-notmux-young', { createdAgo: '1 minutes' });          // no heartbeat yet (e.g. a subagent row)
    seed('z-notmux-old-silent', { createdAgo: '5 hours' });       // never heard from at all
  });

  it('stops a tmux-linked session whose pane is gone, even with a recent heartbeat', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/sessions/cleanup-zombies' });
    assert.equal(res.statusCode, 200);
    assert.equal(await status('z-tmux-old'), 'stopped');
  });

  it('gives a just-created tmux-linked session a grace period', async () => {
    assert.equal(await status('z-tmux-new'), 'active');
  });

  it('applies the long-silence rule to sessions registered from outside tmux', async () => {
    assert.equal(await status('z-notmux-quiet'), 'stopped');
    assert.equal(await status('z-notmux-fresh'), 'active');
    assert.equal(await status('z-notmux-waiting'), 'waiting_permission');
  });

  it('counts silence from creation for rows that never had a heartbeat', async () => {
    assert.equal(await status('z-notmux-young'), 'active');
    assert.equal(await status('z-notmux-old-silent'), 'stopped');
  });

  it('is idempotent', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/sessions/cleanup-zombies' });
    assert.equal(res.json().cleaned, 0);
  });
});
