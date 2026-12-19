import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';
import {
  ACTIVITY_IDLE,
  ACTIVITY_RUNNING,
  ACTIVITY_UNKNOWN,
  SessionActivityTracker,
  activityFromCodexPane,
  readJsonlActivity,
} from '../session-activity.js';

function jsonl(...objects) {
  return objects.map(object => JSON.stringify(object)).join('\n') + '\n';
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

describe('session activity semantics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-session-activity-unit-'));
  const transcript = join(dir, 'session.jsonl');

  after(() => rmSync(dir, { recursive: true, force: true }));

  it('fails closed to unknown for unavailable or ambiguous transcripts', () => {
    assert.equal(readJsonlActivity(join(dir, 'missing.jsonl')), ACTIVITY_UNKNOWN);
    writeFileSync(transcript, jsonl({ type: 'last-prompt', payload: { text: 'draft only' } }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_UNKNOWN);
  });

  it('tracks Claude starts, streaming work, explicit finishes, and new input', () => {
    writeFileSync(transcript, jsonl(claudeUser('do the work')));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);

    appendFileSync(transcript, jsonl(claudeAssistant('working')));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);

    appendFileSync(transcript, jsonl(claudeAssistant('done', 'end_turn')));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_IDLE);

    // Terminal draft/metadata writes after end_turn are not model activity.
    appendFileSync(transcript, jsonl({ type: 'last-prompt', payload: { text: 'unsent draft' } }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_IDLE);
    appendFileSync(transcript, jsonl({ type: 'queue-operation', operation: 'enqueue', content: 'queued transport' }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_IDLE);

    appendFileSync(transcript, jsonl(claudeUser('one more thing')));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);
    appendFileSync(transcript, jsonl({
      ...claudeUser('[Request interrupted by user]'),
      isSidechain: true,
    }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);
  });

  it('recognizes Codex task boundaries without using silence age', () => {
    writeFileSync(transcript, jsonl(
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    ));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);

    appendFileSync(transcript, jsonl({ type: 'event_msg', payload: { type: 'task_complete' } }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_IDLE);

    appendFileSync(transcript, jsonl({ type: 'event_msg', payload: { type: 'user_message', message: 'continue' } }));
    assert.equal(readJsonlActivity(transcript), ACTIVITY_RUNNING);
  });

  it('reads presentation activity from the wider native Codex pane structure', () => {
    const busy = [
      'Earlier response line 1',
      'Earlier response line 2',
      'Earlier response line 3',
      'Earlier response line 4',
      'Earlier response line 5',
      'Earlier response line 6',
      'Earlier response line 7',
      'Earlier response line 8',
      '• Working (12m 26s • esc to interrupt)',
      '  ↳ In progress',
      '  scope: workspace-write',
      '  context: 54% left',
      '  another status row',
      '────────────',
      '› Ask Codex to do anything',
      '',
      '  gpt-6-astra xhigh · /tmp/project',
      '',
    ].join('\n');
    assert.equal(activityFromCodexPane(busy), ACTIVITY_RUNNING);

    const idle = [
      '• Completed work',
      '────────────',
      '› Ask Codex to do anything',
      '',
      '  gpt-6-astra xhigh · /tmp/project',
    ].join('\n');
    assert.equal(activityFromCodexPane(idle), ACTIVITY_IDLE);

    const dialog = [
      'Press enter to confirm or esc to cancel',
      '────────────',
      '› Ask Codex to do anything',
      '',
      '  gpt-6-astra xhigh · /tmp/project',
    ].join('\n');
    assert.equal(activityFromCodexPane(dialog), ACTIVITY_UNKNOWN);

    const quoted = [
      'The documentation quoted these markers:',
      '  "• Working (12m 26s • esc to interrupt)"',
      '  "› Ask Codex to do anything"',
      '  "gpt-6-astra xhigh · /tmp/project"',
    ].join('\n');
    assert.equal(activityFromCodexPane(quoted), ACTIVITY_UNKNOWN);
    assert.equal(activityFromCodexPane([
      'The documentation shows this example:',
      '  • Working (12m 26s • esc to interrupt)',
      '  › Ask Codex to do anything',
      '  gpt-6-astra xhigh · /tmp/project',
    ].join('\n')), ACTIVITY_UNKNOWN);
  });

  it('caches source reads and gives lifecycle and fresh pane observations priority', () => {
    let identity = 'one';
    let reads = 0;
    let now = 1_000;
    const tracker = new SessionActivityTracker({
      transcriptIdentity: () => identity,
      readTranscript: () => { reads++; return ACTIVITY_RUNNING; },
      now: () => now,
      paneTtlMs: 100,
      turnObservationTtlMs: 100,
    });
    const session = { session_id: 'root', cli_type: 'claude', transcript: '/isolated', status: 'active' };

    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);
    assert.equal(reads, 1, 'unchanged identity should not reread the transcript');

    identity = 'two';
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);
    assert.equal(reads, 2);

    tracker.observePane(session.session_id, ACTIVITY_IDLE);
    assert.equal(tracker.stateFor(session), ACTIVITY_IDLE);
    now += 101;
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);

    tracker.observeTurnBoundary(session, ACTIVITY_IDLE);
    assert.equal(tracker.stateFor(session), ACTIVITY_IDLE);
    now += 101;
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING, 'a rejected send or stale Stop observation expires');

    tracker.observeTurnBoundary(session, ACTIVITY_IDLE);
    identity = 'three';
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING, 'a newer transcript identity wins immediately');

    assert.equal(tracker.stateFor({ ...session, status: 'waiting_permission' }), ACTIVITY_IDLE);
    assert.equal(tracker.stateFor({ ...session, status: 'stopped' }), ACTIVITY_IDLE);
    assert.equal(tracker.stateFor({ ...session, parent_session_id: 'parent' }), ACTIVITY_UNKNOWN);
  });

  it('caches bounded OpenCode snapshots by the existing fingerprint', () => {
    let fingerprint = 'db:1';
    let complete = false;
    let reads = 0;
    const tracker = new SessionActivityTracker({
      openCodeIdentity: () => fingerprint,
      readOpenCode: () => { reads++; return complete ? ACTIVITY_IDLE : ACTIVITY_RUNNING; },
    });
    const session = {
      session_id: 'open', cli_type: 'opencode-cloud', local_session_dir: '/isolated/open', status: 'active',
    };
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);
    assert.equal(tracker.stateFor(session), ACTIVITY_RUNNING);
    assert.equal(reads, 1);
    fingerprint = 'db:2';
    complete = true;
    assert.equal(tracker.stateFor(session), ACTIVITY_IDLE);
    assert.equal(reads, 2);
  });
});

// Server integration uses its own database and transcript. No real tmux pane,
// agent process, external API, or production database is touched.
const serverDir = mkdtempSync(join(tmpdir(), 'cc-session-activity-server-'));
process.env.CC_DB_PATH = join(serverDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

describe('session activity presentation', () => {
  let app;
  let base;
  const transcript = join(serverDir, 'root.jsonl');
  const sessionId = 'activity-root';

  before(async () => {
    writeFileSync(transcript, jsonl(claudeUser('start')));
    db.upsertSession({
      session_id: sessionId,
      cwd: '/tmp/activity-project',
      transcript,
      cli_type: 'claude',
    });
    app = await buildServer({
      logger: false,
      reconcileLocal: false,
      launcher: { listTmuxSessions: () => [] },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `127.0.0.1:${app.server.address().port}`;
  });

  after(async () => {
    await app.close();
    rmSync(serverDir, { recursive: true, force: true });
  });

  async function openEvents() {
    const ws = new WebSocket(`ws://${base}/ws/events`, { headers: { origin: `http://${base}` } });
    const messages = [];
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    const waitFor = async (predicate, timeoutMs = 3_000) => {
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

  it('enriches REST list/detail and broadcasts only activity transitions to every viewer', async () => {
    const list = (await app.inject({ method: 'GET', url: '/api/sessions' })).json();
    const detail = (await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json();
    assert.equal(list.find(session => session.session_id === sessionId).activity_state, ACTIVITY_RUNNING);
    assert.equal(detail.activity_state, ACTIVITY_RUNNING);

    const first = await openEvents();
    const second = await openEvents();
    const firstInit = await first.waitFor(message => message.type === 'init');
    const secondInit = await second.waitFor(message => message.type === 'init');
    assert.equal(firstInit.sessions.find(session => session.session_id === sessionId).activity_state, ACTIVITY_RUNNING);
    assert.equal(secondInit.sessions.find(session => session.session_id === sessionId).activity_state, ACTIVITY_RUNNING);

    appendFileSync(transcript, jsonl(claudeAssistant('done', 'end_turn')));
    const firstIdle = await first.waitFor(message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_IDLE);
    const secondIdle = await second.waitFor(message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_IDLE);
    assert.ok(firstIdle);
    assert.ok(secondIdle);

    // An unchanged polling tick must not rebroadcast the same state.
    const firstIdleCount = first.messages.filter(
      message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_IDLE,
    ).length;
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(first.messages.filter(
      message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_IDLE,
    ).length, firstIdleCount);

    appendFileSync(transcript, jsonl(claudeUser('continue')));
    assert.ok(await first.waitFor(message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_RUNNING));
    assert.ok(await second.waitFor(message => message.type === 'session_update' && message.session.activity_state === ACTIVITY_RUNNING));

    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'Stop', session_id: sessionId } });
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json().activity_state, ACTIVITY_IDLE);
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'Heartbeat', session_id: sessionId, tool_name: 'Read' } });
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` })).json().activity_state, ACTIVITY_IDLE);

    const reconnect = await openEvents();
    const reconnectInit = await reconnect.waitFor(message => message.type === 'init');
    assert.equal(reconnectInit.sessions.find(session => session.session_id === sessionId).activity_state, ACTIVITY_IDLE);

    reconnect.ws.close();
    second.ws.close();
    first.ws.close();
  });
});
