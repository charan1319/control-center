import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-local-model-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_LOCAL_MODEL_STATE_ROOT = join(tmpDir, 'opencode');
process.env.CC_PORT = '0';

const { buildServer } = await import('../server.js');
const { LocalModelManager, isWithinDirectory, localPauseDecision, localResumeDecision } = await import('../local-model.js');

describe('managed local model primitives', () => {
  it('does not permit state paths outside the managed root', () => {
    assert.equal(isWithinDirectory('/tmp/local/a', '/tmp/local'), true);
    assert.equal(isWithinDirectory('/tmp/other/a', '/tmp/local'), false);
  });

  it('fails closed unless the local session is idle and owns the GPU', () => {
    const session = { session_id: 'local-1', cli_type: 'opencode', status: 'active' };
    assert.equal(localPauseDecision({ session, turnState: 'busy', activeOwnerId: 'local-1' }).ok, false);
    assert.equal(localPauseDecision({ session, turnState: 'idle', activeOwnerId: 'someone-else' }).ok, false);
    assert.equal(localPauseDecision({ session, turnState: 'idle', activeOwnerId: 'local-1' }).ok, true);
    assert.equal(localResumeDecision({ session: { ...session, status: 'paused' }, activeOwnerId: undefined }).ok, true);
  });

  it('compensates by stopping a service it started when health never arrives', async () => {
    const calls = [];
    const manager = new LocalModelManager({
      service: 'fake.service', healthUrl: 'http://fake/health', startupTimeoutMs: 10, pollMs: 1,
      exec: async (_cmd, args) => { calls.push(args[1]); if (args[1] === 'is-active') throw new Error('inactive'); },
      fetchFn: async () => ({ ok: false }),
    });
    await assert.rejects(() => manager.ensureReady(), /did not become healthy/);
    assert.deepEqual(calls, ['is-active', 'start', 'stop']);
  });

  it('requires both OpenCode idle status and idle llama slots before pausing', async () => {
    const manager = new LocalModelManager({
      healthUrl: 'http://model/health', openCodeUrl: 'http://opencode',
      fetchFn: async url => ({ ok: true, json: async () => {
        if (url.includes('/global/health')) return { healthy: true };
        if (url.includes('/session/status')) return [{ type: 'idle' }];
        return { slots: [{ is_processing: false }] };
      } }),
    });
    assert.deepEqual(await manager.pauseReadiness('/work'), { idle: true });
  });
});

describe('managed local session lifecycle routes', () => {
  let app;
  let created = 0;
  const calls = [];
  const manager = {
    async serviceIsActive() { return false; },
    async ensureReady() { calls.push('start'); return { started: true }; },
    async waitForOpenCode() { calls.push('opencode-ready'); },
    async pauseReadiness() { calls.push('idle-check'); return { idle: true }; },
    async waitForOpenCodeExit() { calls.push('opencode-exit'); },
    async stop() { calls.push('stop'); },
  };
  const launcher = {
    createTmuxSession() { created += 1; return `local-test-${created}`; },
    startCapture() {},
    listTmuxSessions() { return []; },
  };

  before(async () => {
    app = await buildServer({
      logger: false, launcher, localModelManager: manager, reconcileLocal: false,
      exitLocalTerminal: async () => {}, killLocalTerminal: () => {},
    });
    await app.ready();
  });
  after(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('claims one owner, pauses it, clears its tmux target, then resumes it', async () => {
    const launched = await app.inject({
      method: 'POST', url: '/api/sessions/launch',
      payload: { label: 'Local test', cwd: '/tmp/project', initialPrompt: 'hello', cli_type: 'opencode' },
    });
    assert.equal(launched.statusCode, 200, launched.body);
    const id = launched.json().session_id;

    const second = await app.inject({
      method: 'POST', url: '/api/sessions/launch',
      payload: { label: 'Second', cwd: '/tmp/project', cli_type: 'opencode' },
    });
    assert.equal(second.statusCode, 409);

    const paused = await app.inject({ method: 'POST', url: `/api/sessions/${id}/pause-local-model` });
    assert.equal(paused.statusCode, 200, paused.body);
    assert.equal(paused.json().session.status, 'paused');
    assert.equal(paused.json().session.tmux_target, null);

    const blocked = await app.inject({ method: 'POST', url: `/api/sessions/${id}/input`, payload: { text: 'nope' } });
    assert.equal(blocked.statusCode, 409);

    const resumed = await app.inject({ method: 'POST', url: `/api/sessions/${id}/resume-local-model` });
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal(resumed.json().session.status, 'active');
    assert.ok(calls.includes('stop'));
    // Recorded, so a host-restart interruption it answers cannot be offered again.
    const events = await app.inject({ method: 'GET', url: `/api/sessions/${id}/events` });
    assert.ok(JSON.stringify(events.json()).includes('ResumeRequested'), events.body);
  });
});
