import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ──────────────────────────────────────────────
// Setup: isolated temp database and a fake $HOME holding Codex rollouts
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-codex-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.HOME = join(tmpDir, 'home'); // rollouts are discovered under $HOME/.codex/sessions
const db = await import('../db.js');
const { buildServer } = await import('../server.js');

const cwd = '/tmp/cc-codex-project';
const today = new Date();
const dateDir = join(process.env.HOME, '.codex', 'sessions',
  String(today.getFullYear()),
  String(today.getMonth() + 1).padStart(2, '0'),
  String(today.getDate()).padStart(2, '0'));

function writeRollout(name, payload) {
  const path = join(dateDir, name);
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload }) + '\n');
  return path;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const getSession = async (id) => (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json();

let app;

before(async () => {
  mkdirSync(dateDir, { recursive: true });
  app = await buildServer({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('Codex discovery and watcher re-arming', () => {
  const sid = 'codex-rearm-1';
  let correct;

  it('re-armed discovery binds the rollout started right after the session, not a sibling', async () => {
    // A surviving Codex session whose rollout had not been found before the restart
    db.upsertSession({ session_id: sid, cwd, model: null, transcript: null, cli_type: 'codex' });

    const now = Date.now();
    // Same cwd but started long before this session: a sibling, must be skipped
    writeRollout('rollout-sibling.jsonl', { cwd, timestamp: new Date(now - 600_000).toISOString() });
    // Same cwd, started after this session, but already bound to another live session
    const bound = writeRollout('rollout-bound.jsonl', { cwd, timestamp: new Date(now).toISOString() });
    db.upsertSession({ session_id: 'codex-other', cwd, model: null, transcript: bound, cli_type: 'codex' });
    // Native children share the cwd. They must not be attached as the root
    // rollout merely because they appeared first.
    writeRollout('rollout-subagent.jsonl', {
      cwd,
      timestamp: new Date(now + 250).toISOString(),
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent-thread' } } },
    });
    // Different cwd
    writeRollout('rollout-elsewhere.jsonl', { cwd: '/tmp/elsewhere', timestamp: new Date(now + 500).toISOString() });
    // The one written for this session
    correct = writeRollout('rollout-correct.jsonl', { cwd, timestamp: new Date(now + 1000).toISOString() });

    const { armed, searching } = app.rearmCodexSessions();
    assert.equal(armed, 1);     // codex-other already knows its rollout
    assert.equal(searching, 1); // codex-rearm-1 resumes discovery

    await sleep(2500); // first discovery tick fires after 2s
    assert.equal((await getSession(sid)).transcript, correct);
  });

  it('the re-armed watcher turns rollout tool calls into heartbeats', async () => {
    appendFileSync(correct, JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec', call_id: 'c1', arguments: JSON.stringify({ cmd: 'ls' }) },
    }) + '\n');
    let lastTool = null;
    for (let i = 0; i < 24 && lastTool !== 'exec'; i++) {
      await sleep(250);
      lastTool = (await getSession(sid)).last_tool;
    }
    assert.equal(lastTool, 'exec');
  });

  it('discovery stops once the session is stopped', async () => {
    const sid2 = 'codex-rearm-stopped';
    db.upsertSession({ session_id: sid2, cwd: '/tmp/never-written', model: null, transcript: null, cli_type: 'codex' });
    assert.equal(app.rearmCodexSessions().searching, 1);
    await app.inject({ method: 'POST', url: `/api/sessions/${sid2}/kill` });
    await sleep(2500);
    assert.equal((await getSession(sid2)).transcript, null);
    assert.equal((await getSession(sid2)).status, 'stopped');
  });
});
