import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'cc-claude-questions-'));
process.env.CC_DB_PATH = join(dir, 'test.sqlite');
process.env.CC_PORT = '0';
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;
const { buildServer } = await import('../server.js');
const db = await import('../db.js');
let app;
const notifications = [];
const questionInput = { questions: [{ question: 'Which fixture should we use?', options: [{ label: 'A' }, { label: 'B' }] }] };
let sequence = 0;
function session(mode = 1, extra = {}) {
  const id = `question-fixture-${++sequence}`;
  db.upsertSession({ session_id: id, cwd: dir, cli_type: 'claude', transcript: extra.transcript });
  db.updateSession(id, { auto_approve: mode, label: 'Question fixture', ...extra });
  return id;
}
const hook = (id, event, extra = {}) => app.inject({ method: 'POST', url: '/api/hooks',
  payload: { hook_event_name: event, session_id: id, ...extra } });

before(async () => {
  app = await buildServer({ logger: false, sendAttentionNotification: async (...args) => { notifications.push(args); } });
  await app.ready();
});
after(async () => { await app.close(); db.default.close(); rmSync(dir, { recursive: true, force: true }); });

describe('Claude questions always need the human, independently of tool permission', () => {
  for (const mode of [0, 1, 2]) {
    it(`notifies and waits for AskUserQuestion in approval mode ${mode}`, async () => {
      const id = session(mode);
      const before = notifications.length;
      const res = await hook(id, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
      assert.equal(res.json().auto_approve, mode !== 0);
      assert.equal(db.getSession(id).status, 'waiting_permission');
      assert.equal(db.getSession(id).pending_tool, 'AskUserQuestion');
      assert.equal(notifications.length, before + 1);
      const [title, body, tag, url, options] = notifications.at(-1);
      assert.equal(title, 'Answer needed — Question fixture');
      assert.equal(body, questionInput.questions[0].question);
      assert.equal(tag, `input-${id}`);
      assert.equal(url, `/?session=${id}`);
      assert.deepEqual(options, { TTL: 300, urgency: 'high' });
      const stored = JSON.parse(db.getSession(id).pending_tool_input);
      assert.deepEqual(stored.questions, questionInput.questions);
      assert.equal('answers' in stored, false);
    });
  }
  it('deduplicates PreToolUse, PermissionRequest, and delayed native Notification', async () => {
    const id = session();
    const before = notifications.length;
    await hook(id, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: questionInput, tool_use_id: 'q-dedupe' });
    await hook(id, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
    await hook(id, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs input' });
    assert.equal(notifications.length, before + 1);
    await hook(id, 'Stop');
    await hook(id, 'Heartbeat', { tool_name: 'Bash' });
    assert.equal(db.getSession(id).status, 'waiting_permission');
  });
  it('refuses generic Grant for an answer or choice without a tmux keystroke', async () => {
    const id = session();
    await hook(id, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${id}/grant-permission` });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /answer or choice/);
    assert.equal(db.getSession(id).status, 'waiting_permission');
  });
  it('clears only the matching answered question and alerts again for the next question', async () => {
    const id = session();
    const before = notifications.length;
    await hook(id, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: questionInput, tool_use_id: 'q-new' });
    await hook(id, 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q-older' });
    assert.equal(db.getSession(id).status, 'waiting_permission');
    await hook(id, 'PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q-new' });
    assert.equal(db.getSession(id).status, 'active');
    assert.equal(db.getSession(id).pending_tool, null);
    await hook(id, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: questionInput, tool_use_id: 'q-next' });
    assert.equal(notifications.length, before + 2);
    await hook(id, 'UserPromptSubmit');
    assert.equal(db.getSession(id).status, 'active');
  });
  it('clears a question tool that fails or is cancelled', async () => {
    const id = session();
    await hook(id, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: questionInput, tool_use_id: 'q-fail' });
    await hook(id, 'PostToolUseFailure', { tool_name: 'AskUserQuestion', tool_use_id: 'q-fail' });
    assert.equal(db.getSession(id).status, 'active');
  });
  it('accepts missing question details without dropping the alert', async () => {
    const id = session();
    const before = notifications.length;
    const res = await hook(id, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: null });
    assert.equal(res.statusCode, 200);
    assert.equal(notifications.length, before + 1);
    assert.match(notifications.at(-1)[1], /Open the terminal/);
  });
  it('handles MCP elicitation and native input notifications without answering them', async () => {
    for (const kind of ['elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'permission_prompt']) {
      const id = session();
      const before = notifications.length;
      await hook(id, 'Notification', { notification_type: kind, message: 'Choose an option' });
      assert.equal(notifications.length, before + 1);
      assert.equal(db.getSession(id).status, 'waiting_permission');
      assert.equal((await app.inject({ method: 'POST', url: `/api/sessions/${id}/grant-permission` })).statusCode, 409);
    }
    const id = session();
    const before = notifications.length;
    await hook(id, 'Elicitation', { message: 'Provide a value', request_id: 'mcp-q' });
    await hook(id, 'Notification', { notification_type: 'elicitation_dialog', message: 'Provide a value' });
    assert.equal(notifications.length, before + 1);
    await hook(id, 'ElicitationResult', { request_id: 'mcp-q' });
    assert.equal(db.getSession(id).status, 'active');
  });
  it('does not notify ordinary idle, auth, unregistered or stopped sessions', async () => {
    const id = session();
    const stopped = session();
    db.updateStatus(stopped, 'stopped');
    const before = notifications.length;
    await hook(id, 'Notification', { notification_type: 'idle_prompt' });
    await hook(id, 'Notification', { notification_type: 'auth_success' });
    await hook('unregistered', 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
    await hook(stopped, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
    await hook(stopped, 'Notification', { notification_type: 'agent_needs_input' });
    assert.equal(notifications.length, before);
    assert.equal(db.getSession(stopped).status, 'stopped');
  });
  it('keeps ordinary full-auto tools silent and manual permissions actionable', async () => {
    const auto = session();
    const manual = session(0);
    const before = notifications.length;
    const res = await hook(auto, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'fixture' } });
    assert.equal(res.json().auto_approve, true);
    assert.equal(db.getSession(auto).status, 'active');
    assert.equal(notifications.length, before);
    await hook(manual, 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: '/tmp/fixture' } });
    await hook(manual, 'Notification', { notification_type: 'permission_prompt' });
    assert.equal(notifications.length, before + 1);
    assert.match(notifications.at(-1)[0], /^Permission needed/);
    assert.equal(db.getSession(manual).pending_tool, 'Write');
  });
});

describe('existing Claude sessions use exact transcript calls/results as a fallback', () => {
  it('holds a scheduled message when a preallowed question has not reached the polling timer yet', async () => {
    const transcript = join(dir, 'scheduled-question.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q-scheduled', input: questionInput }] } }) + '\n');
    const id = session(1, { transcript, tmux_target: 'synthetic-question-pane' });
    const sendAt = Date.now() + 60_000;
    const created = await app.inject({ method: 'POST', url: `/api/sessions/${id}/scheduled-messages`,
      payload: { text: 'Scheduled fixture prompt', sendAt: new Date(sendAt).toISOString() } });
    assert.equal(created.statusCode, 201);
    assert.equal(db.getSession(id).status, 'active');
    await app.runMessageScheduler(sendAt + 1000);
    const row = (await app.inject({ method: 'GET', url: `/api/sessions/${id}/scheduled-messages` })).json().messages[0];
    assert.equal(db.getSession(id).pending_tool, 'AskUserQuestion');
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 0);
    db.updateStatus(id, 'stopped');
  });
  it('keeps a fresh hook question pending when the transcript still holds an older human prompt', async () => {
    const transcript = join(dir, 'before-question-write.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { content: 'Old fixture prompt' } }) + '\n');
    const id = session(1, { transcript });
    await hook(id, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'q-before-write', tool_input: questionInput });
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(db.getSession(id).pending_tool, 'AskUserQuestion');
    assert.equal(db.getSession(id).status, 'waiting_permission');
    db.updateStatus(id, 'stopped');
  });
  it('adds a transcript question ID to a PermissionRequest without notifying twice', async () => {
    const transcript = join(dir, 'question-id-upgrade.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q-upgrade', input: questionInput }] } }) + '\n');
    const id = session(1, { transcript });
    const before = notifications.length;
    await hook(id, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: questionInput });
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(JSON.parse(db.getSession(id).pending_tool_input)._cc_attention_id, 'q-upgrade');
    assert.equal(notifications.length, before + 1);
    appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'q-upgrade', content: 'Answered fixture' }] } }) + '\n');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(db.getSession(id).status, 'active');
    assert.equal(db.getSession(id).pending_tool, null);
  });
  it('detects a pending question on restart, preserves it during metadata growth, and clears its result', async () => {
    const transcript = join(dir, 'question.jsonl');
    const call = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q-transcript', input: questionInput }] } };
    writeFileSync(transcript, JSON.stringify(call) + '\n');
    const id = session(1, { transcript });
    const before = notifications.length;
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(db.getSession(id).pending_tool, 'AskUserQuestion');
    assert.equal(notifications.length, before + 1);
    appendFileSync(transcript, JSON.stringify({ type: 'progress', data: 'still waiting' }) + '\n');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(db.getSession(id).status, 'waiting_permission');
    assert.equal(notifications.length, before + 1);
    appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'q-transcript', content: 'A' }] } }) + '\n');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(db.getSession(id).status, 'active');
    assert.equal(db.getSession(id).pending_tool, null);
  });
});
