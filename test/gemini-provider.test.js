import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-gemini-test-'));
const fakeCli = join(tmpDir, "gemini cli's executable");
writeFileSync(fakeCli, '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o700 });
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_GEMINI_BIN = fakeCli;
process.env.CC_PORT = '0';
const db = await import('../db.js');
const { buildServer, INTERRUPTED_EVENT, RESUMED_EVENT } = await import('../server.js');
const { buildCliCommand, findCliExecutable } = await import('../pty-manager.js');

const launchCalls = [];
const panes = new Map();
const launcher = {
  createTmuxSession(options) {
    launchCalls.push(options);
    const name = `cc-gemini-test-${launchCalls.length}`;
    panes.set(name, { name, cwd: options.cwd });
    return name;
  },
  listTmuxSessions: () => [...panes.values()],
  startCapture() {},
  sendPrompt() { assert.fail('Gemini must receive the initial prompt through its CLI'); },
};
let app;

before(async () => {
  app = await buildServer({ logger: false, launcher, geminiEnabled: true, inputSender: async () => {} });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const launch = data => app.inject({ method: 'POST', url: '/api/sessions/launch', payload: { cli_type: 'gemini', cwd: tmpDir, ...data } });
const hook = (id, target, event, data) => app.inject({
  method: 'POST', url: '/api/hooks',
  payload: {
    session_id: id, cli_type: 'gemini', cwd: tmpDir, event,
    hook_event_name: { UserPromptSubmit: 'BeforeAgent', Stop: 'AfterAgent' }[event] || event,
    tmux_session: target, ...data,
  },
});
const session = async id => (await app.inject(`/api/sessions/${id}`)).json();
const resume = id => app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });

test('Gemini launch resolves only an executable and keeps multiline prompts literal', () => {
  assert.equal(findCliExecutable(fakeCli), fakeCli);
  assert.equal(findCliExecutable(tmpDir), null);
  assert.equal(findCliExecutable('missing-gemini-cli', tmpDir), null);
  const initialPrompt = "--test it's literal\n$(printf injected) `printf injected`; &";
  const resumeId = randomUUID();
  const command = buildCliCommand({ cli_type: 'gemini', initialPrompt, resumeId });
  const argv = execFileSync('/bin/sh', ['-c', `exec ${command}`], { encoding: 'utf8' }).split('\0');
  assert.deepEqual(argv, ['--resume', resumeId, `--prompt-interactive=${initialPrompt}`, '']);
});

test('opted-out servers report unavailability and reject Gemini launches', async () => {
  const disabled = await buildServer({ logger: false, launcher, geminiEnabled: false });
  try {
    assert.equal((await disabled.inject('/api/info')).json().geminiEnabled, false);
    const result = await disabled.inject({ method: 'POST', url: '/api/sessions/launch', payload: { cli_type: 'gemini' } });
    assert.equal(result.statusCode, 503);
    assert.match(result.json().error, /CC_GEMINI_ENABLED/);
  } finally {
    await disabled.close();
  }
});

test('Gemini hooks link exact tmux sessions, discover history after startup, and mark turn boundaries', async () => {
  assert.equal((await app.inject('/api/info')).json().geminiEnabled, true);
  const first = (await launch({ label: 'First', initialPrompt: 'example\nsecond line', autoApprove: 'full' })).json();
  const second = (await launch({ label: 'Second' })).json();
  assert.notEqual(first.tmux_target, second.tmux_target);
  assert.equal(launchCalls.at(-2).initialPrompt, 'example\nsecond line');

  const firstId = randomUUID();
  const secondId = randomUUID();
  await hook(secondId, second.tmux_target, 'SessionStart');
  await hook(firstId, first.tmux_target, 'SessionStart');
  assert.equal((await session(firstId)).label, 'First');
  assert.equal((await session(secondId)).label, 'Second');
  assert.equal((await session(firstId)).auto_approve, 0);

  const detached = randomUUID();
  await hook(detached, 'cc-not-a-live-pane', 'SessionStart');
  assert.equal((await app.inject(`/api/sessions/${detached}`)).statusCode, 404);
  await hook(firstId, second.tmux_target, 'SessionEnd');
  assert.equal((await session(firstId)).status, 'active');

  const path = join(tmpDir, 'native.json');
  const timestamp = '2026-12-10T15:00:00.000Z';
  writeFileSync(path, JSON.stringify({ sessionId: firstId, messages: [
    { id: 'p', type: 'user', content: [{ text: 'Hello' }], timestamp },
    { id: 'a', type: 'gemini', content: 'Hello back', model: 'gemini-test', timestamp },
  ] }));
  await hook(firstId, first.tmux_target, 'UserPromptSubmit', { transcript_path: path });
  assert.equal((await session(firstId)).activity_state, 'running');
  const active = (await app.inject(`/api/sessions/${firstId}/transcript?limit=1`)).json();
  assert.equal(active.turnComplete, false);
  assert.equal(active.hasMore, true);
  assert.equal(active.entries[0].content, 'Hello back');
  const older = (await app.inject(`/api/sessions/${firstId}/transcript?limit=1&before=${encodeURIComponent(timestamp)}&skip=1`)).json();
  assert.equal(older.entries[0].content, 'Hello');
  assert.equal((await app.inject(`/api/sessions/${firstId}/preview`)).json().text, 'Hello back');
  await hook(firstId, first.tmux_target, 'Stop');
  assert.equal((await session(firstId)).activity_state, 'idle');
  assert.equal((await session(firstId)).model, 'gemini-test');
  assert.equal((await app.inject(`/api/sessions/${firstId}/transcript`)).json().turnComplete, true);
  await hook(firstId, first.tmux_target, 'SessionEnd');
  assert.equal((await session(firstId)).status, 'stopped');
});

test('Gemini reboot recovery waits for the same UUID and can retry if the pending pane exits', async () => {
  const id = randomUUID();
  const transcript = join(tmpDir, 'resume.json');
  writeFileSync(transcript, JSON.stringify({ sessionId: id, messages: [] }));
  db.upsertSession({ session_id: id, cwd: tmpDir, transcript, cli_type: 'gemini' });
  db.updateSession(id, { label: 'Recover Gemini', project: 'Recovery project' });
  db.updateStatus(id, 'stopped');
  db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });

  const started = await resume(id);
  assert.equal(started.statusCode, 200);
  assert.equal(launchCalls.at(-1).resumeId, id);
  assert.match(launchCalls.at(-1).initialPrompt, /host rebooted/);
  assert.equal((await resume(id)).statusCode, 409);
  assert.equal(db.getLastEventTime(id, RESUMED_EVENT), null);
  panes.delete(started.json().tmux_target);

  const retried = await resume(id);
  assert.equal(retried.statusCode, 200);
  const target = retried.json().tmux_target;
  const resumedTranscript = join(tmpDir, 'resumed.jsonl');
  await hook(id, target, 'SessionStart', { source: 'resume', transcript_path: resumedTranscript });
  assert.equal((await session(id)).transcript, transcript, 'a prospective path must not hide existing history');
  writeFileSync(resumedTranscript, JSON.stringify({ sessionId: id, projectHash: 'recovery-project' }) + '\n');
  await hook(id, target, 'UserPromptSubmit', { transcript_path: resumedTranscript });
  const recovered = await session(id);
  assert.equal(recovered.session_id, id);
  assert.equal(recovered.label, 'Recover Gemini');
  assert.equal(recovered.project, 'Recovery project');
  assert.equal(recovered.tmux_target, target);
  assert.equal(recovered.transcript, resumedTranscript);
  assert.equal(recovered.status, 'active');
  assert.ok(db.getLastEventTime(id, RESUMED_EVENT));
});
