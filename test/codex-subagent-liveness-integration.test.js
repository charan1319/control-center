import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'cc-codex-owner-integration-'));
process.env.CC_DB_PATH = join(dir, 'control-center.sqlite');
process.env.CC_PORT = '0';
process.env.CC_PRICING_REFRESH = 'false';
process.env.CC_TELEMETRY = 'false';
process.env.CC_CLAUDE_LIMITS_API = 'false';
process.env.CC_LOCAL_MODEL_STATE_ROOT = join(dir, 'local-state');
process.env.CC_CLOUD_OPENCODE_STATE_ROOT = join(dir, 'cloud-state');
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

const CACHE_TTL_MS = 250;
const epochMs = Math.floor(Date.now() / 1000) * 1000;
const oldStartedMs = epochMs - 47 * 60 * 60_000;
const statePath = join(dir, 'state_5.sqlite');
const historyPath = join(dir, 'thread_history_1.sqlite');
const logsPath = join(dir, 'logs_2.sqlite');
const sessionsDir = join(dir, 'sessions', '2026', '10', '09');
const processStates = new Map();
const processReads = [];
const sockets = new Set();
let trackerNow = epochMs;
let trackerBoot = { startedAtMs: oldStartedMs - 60_000, precisionMs: 1000 };
let app;
let base;
let state;
let history;
let logs;

function jsonl(...records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

// Native task_started records carry a timestamp and turn_id, with no need for
// an invented payload.started_at field. This also exercises epoch reconciliation.
function boundary(type, turnId, atMs) {
  return {
    timestamp: new Date(atMs).toISOString(),
    type: 'event_msg', payload: { type, turn_id: turnId },
  };
}

function addRoot(id) {
  const threadId = `${id}-native-thread`;
  const transcript = join(sessionsDir, `rollout-${threadId}.jsonl`);
  writeFileSync(transcript, jsonl(
    { type: 'session_meta', payload: { id: threadId, source: 'vscode', cwd: join(dir, 'project') } },
    boundary('task_started', `${id}-root-turn`, oldStartedMs),
    boundary('task_complete', `${id}-root-turn`, oldStartedMs + 1000),
  ));
  db.upsertSession({ session_id: id, cwd: join(dir, 'project'), transcript, cli_type: 'codex' });
  return { id, threadId, transcript };
}

function addChild(root, id, { pid, completed = false, reportedModel = 'gpt-6.1-sol' } = {}) {
  const turnId = `${id}-turn-1`;
  const transcript = join(sessionsDir, `rollout-${id}.jsonl`);
  const prefix = jsonl(
    { type: 'session_meta', payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: root.threadId } } } } },
    { type: 'turn_context', payload: { model: reportedModel } },
  );
  const records = jsonl(
    boundary('task_started', turnId, oldStartedMs),
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: `${id}-old-call`, arguments: '{}' } },
  )
    + (completed ? jsonl(boundary('task_complete', turnId, oldStartedMs + 1000)) : '');
  writeFileSync(transcript, prefix + records);
  // Quiet for 47h is intentional: a live owner may be thinking or in a long
  // tool call, and native turn ownership must not be replaced by a silence gate.
  utimesSync(transcript, new Date(oldStartedMs), new Date(oldStartedMs));
  state.prepare('INSERT INTO thread_spawn_edges VALUES (?,?,?)').run(root.threadId, id, 'open');
  state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(
    id, transcript, `/root/${id}-task`, `nick-${id}`, 'implementation', 'requested-model', oldStartedMs, oldStartedMs,
  );
  history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?,?,?,?)').run(
    id, turnId, 3, completed ? 'completed' : 'inProgress', oldStartedMs / 1000,
    completed ? (oldStartedMs + 1000) / 1000 : null,
    Buffer.byteLength(prefix), completed ? Buffer.byteLength(prefix + records) : null, completed ? 5 : null,
  );
  if (pid) ownerReceipt(id, turnId, pid, oldStartedMs + 2000);
  return { id, turnId, transcript };
}

function insertLog(threadId, pid, atMs, target, body) {
  logs.prepare('INSERT INTO logs (ts,ts_nanos,target,thread_id,process_uuid,feedback_log_body) VALUES (?,?,?,?,?,?)').run(
    Math.floor(atMs / 1000), (atMs % 1000) * 1_000_000, target, threadId,
    pid ? `pid:${pid}:owner-${pid}` : null, body,
  );
}

function ownerReceipt(threadId, turnId, pid, atMs) {
  insertLog(threadId, pid, atMs, 'codex_core::session::turn',
    `turn{otel.name="session_task.turn" thread.id=${threadId} turn.id=${turnId}}:run_turn: sampling`);
}

function shutdownReceipt(threadId, pid, atMs) {
  insertLog(threadId, pid, atMs, 'codex_core::session::handlers',
    `session_loop{thread_id=${threadId}}: Agent loop exited`);
}

async function readPresentation(root, expectedIds, expectedActivity) {
  const ids = [...expectedIds].sort();
  const [listRes, detailRes, childrenRes] = await Promise.all([
    app.inject({ url: '/api/sessions' }),
    app.inject({ url: `/api/sessions/${root.id}` }),
    app.inject({ url: `/api/sessions/${root.id}/subagents` }),
  ]);
  for (const response of [listRes, detailRes, childrenRes]) assert.equal(response.statusCode, 200, response.body);
  const listRow = listRes.json().find(session => session.session_id === root.id);
  const detail = detailRes.json();
  for (const session of [listRow, detail]) {
    assert.equal(session.running_subagents, ids.length, root.id);
    assert.equal(session.activity_state, expectedActivity, root.id);
    assert.equal(session.status, 'active', 'presentation must not alter root lifecycle');
  }
  const children = childrenRes.json();
  assert.deepEqual(children.subagents.map(child => child.session_id).sort(), ids);
  return children;
}

async function openEvents() {
  const ws = new WebSocket(`ws://${base}/ws/events`, { headers: { origin: `http://${base}` } });
  sockets.add(ws);
  ws.once('close', () => sockets.delete(ws));
  const messages = [];
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const waitFor = async (predicate, timeoutMs = 3500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = messages.find(predicate);
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`No matching websocket event: ${JSON.stringify(messages)}`);
  };
  const init = await waitFor(message => message.type === 'init');
  return { ws, messages, waitFor, init };
}

function presentedInInit(viewer, root, count, activity) {
  const session = viewer.init.sessions.find(row => row.session_id === root.id);
  assert.equal(session.running_subagents, count);
  assert.equal(session.activity_state, activity);
}

async function closeEvents(viewer) {
  if (viewer.ws.readyState === WebSocket.CLOSED) return;
  await new Promise(resolve => {
    viewer.ws.once('close', resolve);
    viewer.ws.close();
  });
}

describe('Codex native worker ownership presentation', () => {
  before(async () => {
    mkdirSync(sessionsDir, { recursive: true });
    state = new Database(statePath);
    history = new Database(historyPath);
    logs = new Database(logsPath);
    state.exec(`
      CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, agent_path TEXT, agent_nickname TEXT,
        agent_role TEXT, model TEXT, created_at_ms INTEGER, updated_at_ms INTEGER
      );
    `);
    history.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT PRIMARY KEY, rollout_ordinal INTEGER, status TEXT,
        started_at INTEGER, completed_at INTEGER, rollout_byte_offset INTEGER,
        rollout_end_byte_offset INTEGER, rollout_end_ordinal INTEGER
      );
      CREATE INDEX idx_thread_turns_page ON thread_turns(thread_id, rollout_ordinal);
    `);
    logs.exec(`
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, target TEXT,
        thread_id TEXT, process_uuid TEXT, feedback_log_body TEXT
      );
      CREATE INDEX idx_logs_thread_id_ts ON logs(thread_id, ts DESC, ts_nanos DESC, id DESC);
    `);
    app = await buildServer({
      logger: false,
      reconcileLocal: false,
      launcher: { listTmuxSessions: () => [] },
      inputSender: async () => { throw new Error('This read-only integration must not deliver prompts'); },
      subagentTrackerOptions: {
        now: () => trackerNow, cacheTtlMs: CACHE_TTL_MS,
        readCodexBoot: () => trackerBoot,
        codexStatePath: statePath, codexHistoryPath: historyPath, codexLogsPath: logsPath,
        readCodexProcess: pid => {
          processReads.push(pid);
          return processStates.get(pid) ?? { state: 'unknown' };
        },
      },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `127.0.0.1:${app.server.address().port}`;
  });

  after(async () => {
    for (const socket of sockets) socket.terminate();
    await app?.close();
    state?.close();
    history?.close();
    logs?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('excludes 47h stale open turns owned by a dead process despite another live Codex owner', async () => {
    const root = addRoot('stale-root');
    processStates.set(11111, { state: 'dead' });
    processStates.set(22222, { state: 'alive', startedAtMs: epochMs - 60_000 });
    addChild(root, 'stale-f23', { pid: 11111 });
    addChild(root, 'stale-f29', { pid: 11111 });
    ownerReceipt(root.threadId, `${root.id}-root-turn`, 22222, epochMs);
    const children = await readPresentation(root, [], 'idle');
    assert.equal(children.stalled, 2);
    const viewer = await openEvents();
    presentedInInit(viewer, root, 0, 'idle');
    assert.ok(processReads.includes(11111));
    await closeEvents(viewer);
  });

  it('keeps quiet live children green, then clears all REST and websocket views after owner death within the cache bound', async () => {
    const root = addRoot('owner-transition-root');
    const pid = 33333;
    processStates.set(pid, { state: 'alive', startedAtMs: oldStartedMs - 1000 });
    const firstChild = addChild(root, 'live-f23', { pid });
    const secondChild = addChild(root, 'live-f29', { pid });
    const children = await readPresentation(root, [firstChild.id, secondChild.id], 'running');
    assert.ok(children.subagents.every(child => child.model === 'gpt-6.1-sol' && child.model_source === 'transcript'));
    assert.ok(children.subagents.every(child => child.activity?.tool === 'exec_command'));
    const firstViewer = await openEvents();
    const secondViewer = await openEvents();
    presentedInInit(firstViewer, root, 2, 'running');
    presentedInInit(secondViewer, root, 2, 'running');
    firstViewer.messages.length = 0;
    secondViewer.messages.length = 0;

    const beforeRollouts = [root.transcript, firstChild.transcript, secondChild.transcript]
      .map(path => ({ path, contents: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs }));
    const beforeTurns = history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all();
    const beforeEdges = state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all();
    const beforeLogs = logs.prepare('SELECT * FROM logs ORDER BY id').all();
    const readsBeforeDeath = processReads.length;
    processStates.set(pid, { state: 'dead' });
    trackerNow += CACHE_TTL_MS - 1;
    await readPresentation(root, [firstChild.id, secondChild.id], 'running');
    assert.equal(processReads.length, readsBeforeDeath, 'the positive cache must have a deterministic bounded lifetime');

    // No hook, rollout append, index update, or HTTP invalidation triggers this.
    // The server observer must recheck the native process once the TTL expires.
    trackerNow += 1;
    const idleUpdate = message => message.type === 'session_update'
      && message.session.session_id === root.id
      && message.session.running_subagents === 0
      && message.session.activity_state === 'idle';
    await firstViewer.waitFor(idleUpdate);
    await secondViewer.waitFor(idleUpdate);
    await readPresentation(root, [], 'idle');
    const reconnect = await openEvents();
    presentedInInit(reconnect, root, 0, 'idle');
    assert.ok(processReads.length > readsBeforeDeath, 'a cache miss must recheck the unchanged owner receipt');
    for (const rollout of beforeRollouts) {
      assert.equal(readFileSync(rollout.path, 'utf8'), rollout.contents);
      assert.equal(statSync(rollout.path).mtimeMs, rollout.mtimeMs);
    }
    assert.deepEqual(history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all(), beforeTurns);
    assert.deepEqual(state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all(), beforeEdges);
    assert.deepEqual(logs.prepare('SELECT * FROM logs ORDER BY id').all(), beforeLogs);
    for (const viewer of [firstViewer, secondViewer, reconnect]) await closeEvents(viewer);
  });

  it('recognizes a new rollout turn after an old completion and ignores its old shutdown, then honors current native shutdown', async () => {
    const root = addRoot('resume-root');
    const oldPid = 44444;
    const newPid = 55555;
    processStates.set(oldPid, { state: 'dead' });
    processStates.set(newPid, { state: 'alive', startedAtMs: epochMs - 1000 });
    const child = addChild(root, 'resumed-worker', { pid: oldPid, completed: true });
    shutdownReceipt(child.id, oldPid, oldStartedMs + 3000);
    await readPresentation(root, [], 'idle');
    const viewer = await openEvents();
    presentedInInit(viewer, root, 0, 'idle');
    viewer.messages.length = 0;

    const newTurn = `${child.id}-turn-2`;
    appendFileSync(child.transcript, jsonl(boundary('task_started', newTurn, epochMs)));
    ownerReceipt(child.id, newTurn, newPid, epochMs + 500);
    trackerNow += CACHE_TTL_MS;
    await viewer.waitFor(message => message.type === 'session_update'
      && message.session.session_id === root.id
      && message.session.running_subagents === 1
      && message.session.activity_state === 'running');
    const resumed = await readPresentation(root, [child.id], 'running');
    assert.equal(resumed.subagents[0].activity, null, 'an earlier turn tool call must not become resumed activity');
    assert.equal(history.prepare('SELECT status FROM thread_turns WHERE thread_id=?').get(child.id).status, 'completed',
      'the lagged index must not suppress the newer rollout epoch');

    viewer.messages.length = 0;
    // A native handler shutdown stops the current loop even when its process
    // is still visible during shutdown and the turn index remains stale.
    shutdownReceipt(child.id, newPid, epochMs + 1000);
    trackerNow += CACHE_TTL_MS;
    await viewer.waitFor(message => message.type === 'session_update'
      && message.session.session_id === root.id
      && message.session.running_subagents === 0
      && message.session.activity_state === 'idle');
    await readPresentation(root, [], 'idle');
    await closeEvents(viewer);
  });

  it('clears preboot phantoms with no child owner receipts in every presentation while a resumed root owner remains alive', async () => {
    const root = addRoot('reboot-phantom-root');
    const children = ['reboot-old-1', 'reboot-old-2', 'reboot-old-3'].map(id => addChild(root, id));
    const rootPid = 66666;
    processStates.set(rootPid, { state: 'alive', startedAtMs: epochMs - 50_000 });
    appendFileSync(root.transcript, jsonl(
      boundary('task_started', `${root.id}-resumed-turn`, epochMs - 2000),
      boundary('task_complete', `${root.id}-resumed-turn`, epochMs - 1000),
    ));
    ownerReceipt(root.threadId, `${root.id}-resumed-turn`, rootPid, epochMs - 1500);
    const childIds = children.map(child => child.id);
    const placeholders = childIds.map(() => '?').join(',');
    assert.equal(logs.prepare(`SELECT COUNT(*) AS count FROM logs WHERE thread_id IN (${placeholders})`).get(...childIds).count, 0);
    await readPresentation(root, childIds, 'running');
    const viewer = await openEvents();
    presentedInInit(viewer, root, 3, 'running');
    viewer.messages.length = 0;

    const beforeRollouts = [root.transcript, ...children.map(child => child.transcript)]
      .map(path => ({ path, contents: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs }));
    const beforeTurns = history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all();
    const beforeEdges = state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all();
    const beforeThreads = state.prepare('SELECT * FROM threads ORDER BY id').all();
    const beforeLogs = logs.prepare('SELECT * FROM logs ORDER BY id').all();
    trackerBoot = { startedAtMs: epochMs - 60_000, precisionMs: 1000 };
    trackerNow += CACHE_TTL_MS;
    await viewer.waitFor(message => message.type === 'session_update'
      && message.session.session_id === root.id
      && message.session.running_subagents === 0
      && message.session.activity_state === 'idle');
    const phantomSnapshot = await readPresentation(root, [], 'idle');
    assert.equal(phantomSnapshot.stalled, 3);
    const reconnect = await openEvents();
    presentedInInit(reconnect, root, 0, 'idle');
    assert.ok(!processReads.includes(rootPid), 'a resumed root PID must not imply execution by its abandoned children');
    for (const rollout of beforeRollouts) {
      assert.equal(readFileSync(rollout.path, 'utf8'), rollout.contents);
      assert.equal(statSync(rollout.path).mtimeMs, rollout.mtimeMs);
    }
    assert.deepEqual(history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all(), beforeTurns);
    assert.deepEqual(state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all(), beforeEdges);
    assert.deepEqual(state.prepare('SELECT * FROM threads ORDER BY id').all(), beforeThreads);
    assert.deepEqual(logs.prepare('SELECT * FROM logs ORDER BY id').all(), beforeLogs);
    await closeEvents(viewer);
    await closeEvents(reconnect);
  });

  it('recognizes a postboot child resume from its exact rollout epoch despite old creation and missing owner receipts', async () => {
    const root = addRoot('postboot-child-resume-root');
    const child = addChild(root, 'postboot-resumed-child', { completed: true });
    await readPresentation(root, [], 'idle');
    const viewer = await openEvents();
    presentedInInit(viewer, root, 0, 'idle');
    viewer.messages.length = 0;
    appendFileSync(child.transcript, jsonl(boundary('task_started', `${child.id}-postboot-turn`, epochMs)));
    const beforeTranscript = readFileSync(child.transcript, 'utf8');
    const beforeMtime = statSync(child.transcript).mtimeMs;
    const beforeTurns = history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all();
    const beforeEdges = state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all();
    const beforeLogs = logs.prepare('SELECT * FROM logs ORDER BY id').all();
    trackerNow += CACHE_TTL_MS;
    await viewer.waitFor(message => message.type === 'session_update'
      && message.session.session_id === root.id
      && message.session.running_subagents === 1
      && message.session.activity_state === 'running');
    await readPresentation(root, [child.id], 'running');
    const reconnect = await openEvents();
    presentedInInit(reconnect, root, 1, 'running');
    assert.ok(state.prepare('SELECT created_at_ms FROM threads WHERE id=?').get(child.id).created_at_ms < trackerBoot.startedAtMs);
    assert.equal(logs.prepare('SELECT COUNT(*) AS count FROM logs WHERE thread_id=?').get(child.id).count, 0);
    assert.equal(readFileSync(child.transcript, 'utf8'), beforeTranscript);
    assert.equal(statSync(child.transcript).mtimeMs, beforeMtime);
    assert.deepEqual(history.prepare('SELECT * FROM thread_turns ORDER BY turn_id').all(), beforeTurns);
    assert.deepEqual(state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all(), beforeEdges);
    assert.deepEqual(logs.prepare('SELECT * FROM logs ORDER BY id').all(), beforeLogs);
    await closeEvents(viewer);
    await closeEvents(reconnect);
  });
});
