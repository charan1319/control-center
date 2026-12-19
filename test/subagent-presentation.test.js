import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';
import { ACTIVITY_IDLE, ACTIVITY_RUNNING, ACTIVITY_UNKNOWN } from '../session-activity.js';

function jsonl(...records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

function claudeUser(text) {
  return { type: 'user', message: { role: 'user', content: text } };
}

function claudeAssistant(text, stopReason = null) {
  return {
    type: 'assistant',
    message: { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] },
  };
}

const dir = mkdtempSync(join(tmpdir(), 'cc-subagent-presentation-'));
process.env.CC_DB_PATH = join(dir, 'control-center.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

describe('parent subagent presentation', () => {
  let app;
  let base;
  let state;
  let history;
  const claudeId = 'claude-parent';
  const claudeTranscript = join(dir, 'claude-parent.jsonl');
  const childTranscript = join(dir, 'claude-parent', 'subagents', 'agent-child.jsonl');
  const codexDbId = 'codex-parent-row';
  const codexThreadId = '10000000-0000-0000-0000-000000000001';
  const codexChildId = '10000000-0000-0000-0000-000000000002';
  const codexTranscript = join(dir, 'sessions', '2026', '09', '30', `rollout-${codexThreadId}.jsonl`);
  const codexChildTranscript = join(dirname(codexTranscript), `rollout-${codexChildId}.jsonl`);
  const statePath = join(dir, 'state_5.sqlite');
  const historyPath = join(dir, 'thread_history_1.sqlite');

  before(async () => {
    mkdirSync(dirname(childTranscript), { recursive: true });
    mkdirSync(dirname(codexTranscript), { recursive: true });
    writeFileSync(claudeTranscript, jsonl(
      claudeUser('root turn'),
      claudeAssistant('root idle', 'end_turn'),
    ));
    writeFileSync(childTranscript, jsonl(
      claudeUser('child task'),
      claudeAssistant('working'),
    ));
    writeFileSync(codexTranscript, jsonl({
      type: 'session_meta', payload: { id: codexThreadId, source: 'vscode', cwd: '/tmp/native' },
    }));
    writeFileSync(codexChildTranscript, jsonl(
      { type: 'session_meta', payload: { id: codexChildId, source: { subagent: {} } } },
      { type: 'event_msg', payload: { type: 'task_started' } },
    ));

    state = new Database(statePath);
    history = new Database(historyPath);
    state.exec(`
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, agent_path TEXT, agent_nickname TEXT,
        agent_role TEXT, model TEXT, created_at_ms INTEGER, updated_at_ms INTEGER
      );
    `);
    history.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT PRIMARY KEY, rollout_ordinal INTEGER, status TEXT
      );
      CREATE INDEX idx_thread_turns_page ON thread_turns(thread_id, rollout_ordinal);
    `);
    state.prepare('INSERT INTO thread_spawn_edges VALUES (?,?,?)')
      .run(codexThreadId, codexChildId, 'open');
    state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)')
      .run(codexChildId, codexChildTranscript, '/root/native-task', 'Curie', null, 'gpt-test', Date.now(), Date.now());
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)')
      .run(codexChildId, 'turn-1', 1, 'inProgress');

    db.upsertSession({ session_id: claudeId, cwd: '/tmp/claude', transcript: claudeTranscript, cli_type: 'claude' });
    db.upsertSession({ session_id: codexDbId, cwd: '/tmp/native', transcript: codexTranscript, cli_type: 'codex' });
    app = await buildServer({
      logger: false,
      reconcileLocal: false,
      launcher: { listTmuxSessions: () => [] },
      subagentTrackerOptions: { cacheTtlMs: 0, codexStatePath: statePath, codexHistoryPath: historyPath },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `127.0.0.1:${app.server.address().port}`;
  });

  after(async () => {
    await app.close();
    state.close();
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function openEvents() {
    const ws = new WebSocket(`ws://${base}/ws/events`, { headers: { origin: `http://${base}` } });
    const messages = [];
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    const waitFor = async (predicate, timeoutMs = 3_500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = messages.find(predicate);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return null;
    };
    return { ws, messages, waitFor };
  }

  it('keeps REST, websocket init, detail, and native subagent list coherent', async () => {
    const list = (await app.inject({ method: 'GET', url: '/api/sessions' })).json();
    const claude = list.find(session => session.session_id === claudeId);
    const codex = list.find(session => session.session_id === codexDbId);
    assert.equal(claude.running_subagents, 0);
    assert.equal(claude.activity_state, ACTIVITY_IDLE);
    assert.equal(codex.running_subagents, 1);
    assert.equal(codex.activity_state, ACTIVITY_RUNNING);

    const detail = (await app.inject({ method: 'GET', url: `/api/sessions/${codexDbId}` })).json();
    assert.equal(detail.running_subagents, 1);
    const children = (await app.inject({ method: 'GET', url: `/api/sessions/${codexDbId}/subagents` })).json();
    assert.equal(children.subagents.length, 1);
    assert.equal(children.subagents[0].session_id, codexChildId);
    assert.equal(children.subagents[0].task, 'native-task');

    const events = await openEvents();
    const init = await events.waitFor(message => message.type === 'init');
    assert.equal(init.sessions.find(session => session.session_id === claudeId).running_subagents, 0);
    assert.equal(init.sessions.find(session => session.session_id === codexDbId).running_subagents, 1);
    events.ws.close();
  });

  it('broadcasts first/last Claude child changes, including when aggregate activity stays running', async () => {
    const events = await openEvents();
    assert.ok(await events.waitFor(message => message.type === 'init'));
    events.messages.length = 0;

    await app.inject({
      method: 'POST', url: '/api/hooks',
      payload: {
        event: 'SubagentStart', session_id: claudeId, parent_session_id: claudeId,
        agent_id: 'child', cwd: '/tmp/claude', transcript_path: claudeTranscript,
      },
    });
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.running_subagents === 1
      && message.session.activity_state === ACTIVITY_RUNNING));
    const detail = (await app.inject({ method: 'GET', url: `/api/sessions/${claudeId}` })).json();
    assert.equal(detail.running_subagents, 1);

    events.messages.length = 0;
    appendFileSync(childTranscript, jsonl(claudeAssistant('done', 'end_turn')));
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.running_subagents === 0
      && message.session.activity_state === ACTIVITY_IDLE));
    const idleCount = events.messages.filter(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.running_subagents === 0).length;
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(events.messages.filter(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.running_subagents === 0).length, idleCount);

    // The root starts its own turn. Resuming/stopping the child must still emit
    // count changes even though aggregate activity remains running throughout.
    appendFileSync(claudeTranscript, jsonl(claudeUser('root continues')));
    events.messages.length = 0;
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.activity_state === ACTIVITY_RUNNING
      && message.session.running_subagents === 0));

    events.messages.length = 0;
    appendFileSync(childTranscript, jsonl(claudeUser('child resumes'), claudeAssistant('working again')));
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.activity_state === ACTIVITY_RUNNING
      && message.session.running_subagents === 1));

    for (const [status, expected] of [
      ['waiting_permission', ACTIVITY_IDLE],
      ['starting', ACTIVITY_UNKNOWN],
      ['pausing', ACTIVITY_UNKNOWN],
      ['paused', ACTIVITY_IDLE],
      ['stopped', ACTIVITY_IDLE],
    ]) {
      db.updateStatus(claudeId, status);
      const session = (await app.inject({ method: 'GET', url: `/api/sessions/${claudeId}` })).json();
      assert.equal(session.activity_state, expected, status);
      assert.equal(session.running_subagents, 1, status);
    }
    db.updateStatus(claudeId, 'active');

    events.messages.length = 0;
    await app.inject({
      method: 'POST', url: '/api/hooks',
      payload: { event: 'SubagentStop', session_id: claudeId, parent_session_id: claudeId, agent_id: 'child' },
    });
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === claudeId
      && message.session.activity_state === ACTIVITY_RUNNING
      && message.session.running_subagents === 0));
    events.ws.close();
  });

  it('broadcasts native completion and resume from indexed turn receipts', async () => {
    const events = await openEvents();
    assert.ok(await events.waitFor(message => message.type === 'init'));
    events.messages.length = 0;
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)')
      .run(codexChildId, 'turn-2', 2, 'completed');
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === codexDbId
      && message.session.running_subagents === 0
      && message.session.activity_state === ACTIVITY_UNKNOWN));

    events.messages.length = 0;
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)')
      .run(codexChildId, 'turn-3', 3, 'inProgress');
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === codexDbId
      && message.session.running_subagents === 1
      && message.session.activity_state === ACTIVITY_RUNNING));

    events.messages.length = 0;
    state.prepare("UPDATE thread_spawn_edges SET status='closed' WHERE child_thread_id=?").run(codexChildId);
    assert.ok(await events.waitFor(message => message.type === 'session_update'
      && message.session.session_id === codexDbId
      && message.session.running_subagents === 0));
    events.ws.close();
  });
});
