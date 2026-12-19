import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'cc-antigravity-provider-'));
const agy = join(directory, 'fake agy');
writeFileSync(agy, '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o700 });
process.env.CC_DB_PATH = join(directory, 'test.sqlite');
process.env.CC_ANTIGRAVITY_BIN = agy;
process.env.CC_PORT = '0';
const db = await import('../db.js');
const { buildServer, INTERRUPTED_EVENT, RESUMED_EVENT } = await import('../server.js');
const { buildCliCommand } = await import('../pty-manager.js');

const launchCalls = [];
const panes = new Map();
const launcher = {
  createTmuxSession(options) {
    launchCalls.push(options);
    const name = `cc-agy-test-${launchCalls.length}`;
    panes.set(name, { name, cwd: options.cwd });
    return name;
  },
  listTmuxSessions: () => [...panes.values()],
  startCapture() {},
  sendPrompt() { assert.fail('Antigravity receives the prompt through its native CLI'); },
};
let app;

before(async () => {
  app = await buildServer({ logger: false, launcher, antigravityEnabled: true });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(directory, { recursive: true, force: true });
});

const hook = (session_id, tmux_session, hook_event_name, data) => app.inject({
  method: 'POST', url: '/api/hooks',
  payload: {
    session_id, tmux_session, hook_event_name, cli_type: 'antigravity', cwd: directory,
    event: { PreInvocation: 'UserPromptSubmit', PostToolUse: 'Heartbeat' }[hook_event_name] ?? hook_event_name,
    ...data,
  },
});
const session = async id => (await app.inject(`/api/sessions/${id}`)).json();
const resume = id => app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });

test('Antigravity CLI gets the full conversation ID and a literal interactive prompt', () => {
  const id = randomUUID();
  const initialPrompt = "--leading-option isn't a flag\n$(printf unexpected) `printf unexpected`";
  const command = buildCliCommand({ cli_type: 'antigravity', resumeId: id, initialPrompt });
  const argv = execFileSync('/bin/sh', ['-c', `exec ${command}`], { encoding: 'utf8' }).split('\0');
  assert.deepEqual(argv, ['--conversation', id, `--prompt-interactive=${initialPrompt}`, '']);
});

test('Antigravity launches require server opt-in', async () => {
  const disabled = await buildServer({ logger: false, launcher, antigravityEnabled: false });
  try {
    assert.equal((await disabled.inject('/api/info')).json().antigravityEnabled, false);
    const response = await disabled.inject({ method: 'POST', url: '/api/sessions/launch', payload: { cli_type: 'antigravity' } });
    assert.equal(response.statusCode, 503);
    assert.match(response.json().error, /CC_ANTIGRAVITY_ENABLED/);
  } finally {
    await disabled.close();
  }
});

test('Antigravity can launch without an initial prompt and bind on the first invocation', async () => {
  assert.equal((await app.inject('/api/info')).json().antigravityEnabled, true);
  const result = await app.inject({ method: 'POST', url: '/api/sessions/launch', payload: {
    cli_type: 'antigravity', cwd: directory, label: 'Personal Google', autoApprove: 'full',
  } });
  assert.equal(result.statusCode, 200);
  const target = result.json().tmux_target;
  assert.equal(launchCalls.at(-1).antigravityBin, agy);
  assert.equal(launchCalls.at(-1).initialPrompt, undefined);
  const id = randomUUID();
  const transcript = join(directory, 'transcript_full.jsonl');
  assert.equal((await hook(id, 'cc-unknown', 'PreInvocation')).statusCode, 204);
  assert.equal((await app.inject(`/api/sessions/${id}`)).statusCode, 404);
  await hook(id, target, 'PreInvocation', { transcript_path: transcript, model: 'gemini-3.6-flash-medium' });
  const active = await session(id);
  assert.equal(active.label, 'Personal Google');
  assert.equal(active.tmux_target, target);
  assert.equal(active.auto_approve, 0);
  assert.equal(active.model, 'gemini-3.6-flash-medium');
  assert.equal(active.transcript, transcript);
  assert.equal(active.activity_state, 'running');
  const timestamp = '2026-12-10T18:00:00.000Z';
  writeFileSync(transcript, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: timestamp, content: 'Hello' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp, content: 'Hello from Antigravity' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const running = (await app.inject(`/api/sessions/${id}/transcript`)).json();
  assert.deepEqual(running.entries.map(entry => entry.content), ['Hello', 'Hello from Antigravity']);
  assert.equal(running.turnComplete, false);
  assert.equal((await app.inject(`/api/sessions/${id}/preview`)).json().text, 'Hello from Antigravity');
  await hook(id, target, 'Stop');
  assert.equal((await session(id)).activity_state, 'idle');
  assert.equal((await app.inject(`/api/sessions/${id}/transcript`)).json().turnComplete, true);

  const replacement = randomUUID();
  await hook(replacement, target, 'PreInvocation');
  assert.equal((await session(replacement)).activity_state, 'running');
  assert.equal((await session(id)).status, 'stopped');
});

test('recovery binds the requested Antigravity conversation without a SessionStart hook', async () => {
  const id = randomUUID();
  const transcript = join(directory, 'interrupted.jsonl');
  writeFileSync(transcript, '');
  db.upsertSession({ session_id: id, cwd: directory, transcript, cli_type: 'antigravity' });
  db.updateSession(id, { label: 'Recover Antigravity' });
  db.updateStatus(id, 'stopped');
  db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });
  const launched = await resume(id);
  assert.equal(launched.statusCode, 200);
  assert.equal(launchCalls.at(-1).resumeId, id);
  assert.equal((await resume(id)).statusCode, 409);
  const target = launched.json().tmux_target;
  assert.equal((await hook(randomUUID(), target, 'PreInvocation')).statusCode, 409);
  assert.equal(db.getLastEventTime(id, RESUMED_EVENT), null);
  assert.equal((await hook(id, target, 'PreInvocation', { transcript_path: transcript })).statusCode, 204);
  assert.equal((await session(id)).label, 'Recover Antigravity');
  assert.equal((await session(id)).tmux_target, target);
  assert.equal((await session(id)).activity_state, 'running');
  assert.ok(db.getLastEventTime(id, RESUMED_EVENT));
});
