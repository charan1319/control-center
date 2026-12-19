import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  SubagentTracker,
  readClaudeReportedModel,
  readClaudeSubagentTurnState,
  readCodexReportedModel,
  readCodexHostBoot,
  readCodexTurnState,
} from '../subagent-tracker.js';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonl(...records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

function claudeUser(text) {
  return { type: 'user', isSidechain: true, message: { role: 'user', content: text } };
}

function claudeAssistant(text, stopReason = null, model = null) {
  return {
    type: 'assistant',
    isSidechain: true,
    message: { role: 'assistant', stop_reason: stopReason, model, content: [{ type: 'text', text }] },
  };
}

function codexEvent(type, { timestamp, ordinal, ...payload } = {}) {
  return { type: 'event_msg', timestamp, ordinal, payload: { type, ...payload } };
}

describe('Codex host boot evidence', () => {
  it('trusts Linux boot time only when the host PID namespace is visible', () => {
    const observer = (comm, stat = 'btime 200\n') => path => {
      if (path === '/proc/1/comm') return `${comm}\n`;
      if (path === '/proc/stat') return stat;
      throw new Error(`unexpected read ${path}`);
    };
    for (const comm of ['init', 'systemd']) {
      assert.deepEqual(readCodexHostBoot({ platform: 'linux', readFile: observer(comm) }), {
        startedAtMs: 200_000, precisionMs: 1000,
      });
    }
    assert.equal(readCodexHostBoot({ platform: 'linux', readFile: observer('node') }), null);
    assert.equal(readCodexHostBoot({ platform: 'linux', readFile: observer('systemd', 'unavailable\n') }), null);
    assert.equal(readCodexHostBoot({ platform: 'linux', readFile: () => { throw new Error('hidden proc'); } }), null);
    assert.equal(readCodexHostBoot({
      platform: 'darwin', readFile: () => { assert.fail('unsupported platforms must not read proc'); },
    }), null);
  });
});

describe('child transcript turn boundaries', () => {
  it('treats an explicit Claude final as complete and later work as resumed', () => {
    const dir = tempDir('cc-child-turn-');
    const file = join(dir, 'agent-child.jsonl');
    writeFileSync(file, jsonl(claudeUser('work'), claudeAssistant('done', 'end_turn')));
    assert.equal(readClaudeSubagentTurnState(file), 'completed');
    appendFileSync(file, jsonl(claudeUser('continue'), claudeAssistant('working')));
    assert.equal(readClaudeSubagentTurnState(file), 'inProgress');
  });

  it('uses the newest explicit Codex task boundary', () => {
    const dir = tempDir('cc-codex-turn-');
    const file = join(dir, 'child.jsonl');
    writeFileSync(file, jsonl(codexEvent('task_started'), codexEvent('task_complete')));
    assert.equal(readCodexTurnState(file), 'completed');
    appendFileSync(file, jsonl(codexEvent('task_started')));
    assert.equal(readCodexTurnState(file), 'inProgress');
    appendFileSync(file, jsonl(codexEvent('turn_aborted')));
    assert.equal(readCodexTurnState(file), 'interrupted');
  });

  it('reads the latest model reported by each child transcript', () => {
    const dir = tempDir('cc-child-model-');
    const claude = join(dir, 'agent-child.jsonl');
    const codex = join(dir, 'rollout-child.jsonl');
    writeFileSync(claude, jsonl(
      claudeAssistant('first', null, 'claude-intended'),
      claudeAssistant('second', null, '<synthetic>'),
      claudeAssistant('latest', null, 'claude-actual'),
    ));
    writeFileSync(codex, jsonl(
      { type: 'turn_context', payload: { model: 'gpt-older' } },
      { type: 'turn_context', payload: { model: 'gpt-actual' } },
    ));
    assert.equal(readClaudeReportedModel(claude), 'claude-actual');
    assert.equal(readCodexReportedModel(codex), 'gpt-actual');
  });
});

describe('Claude subagent aggregation', () => {
  it('uses each child transcript, filters finals and stale rows, and includes descendants', () => {
    const dir = tempDir('cc-claude-children-');
    const rootTranscript = join(dir, 'root.jsonl');
    const subDir = join(dir, 'root', 'subagents');
    mkdirSync(join(subDir, 'nested'), { recursive: true });
    writeFileSync(rootTranscript, jsonl(claudeUser('root')));

    const active = join(subDir, 'agent-active.jsonl');
    const completed = join(subDir, 'agent-completed.jsonl');
    const stale = join(subDir, 'agent-stale.jsonl');
    const nested = join(subDir, 'nested', 'agent-grandchild.jsonl');
    writeFileSync(active, jsonl(claudeUser('active task'), claudeAssistant('working')));
    writeFileSync(completed, jsonl(claudeUser('completed task'), claudeAssistant('done', 'end_turn')));
    writeFileSync(stale, jsonl(claudeUser('stale task'), claudeAssistant('still waiting')));
    writeFileSync(nested, jsonl(claudeUser('nested task'), claudeAssistant('working')));
    utimesSync(stale, new Date(1_000), new Date(1_000));

    const rows = [
      { session_id: 'active', parent_session_id: 'root', status: 'active', created_at: '1970-01-01 00:01:39' },
      { session_id: 'completed', parent_session_id: 'root', status: 'active', created_at: '1970-01-01 00:01:39' },
      { session_id: 'stale', parent_session_id: 'root', status: 'active', created_at: '1970-01-01 00:00:01' },
      { session_id: 'grandchild', parent_session_id: 'active', status: 'active', created_at: '1970-01-01 00:01:39' },
    ];
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 100_000,
      staleAfterMs: 30_000,
      cacheTtlMs: 0,
      getSessions: () => rows,
    });
    cleanups.push(() => tracker.close());
    const snapshot = tracker.snapshot({
      session_id: 'root', cli_type: 'claude', transcript: rootTranscript, status: 'active',
    });
    assert.deepEqual(snapshot.subagents.map(agent => agent.session_id), ['active', 'grandchild']);
    assert.equal(snapshot.count, 2);
    assert.equal(snapshot.stalled, 1);
  });

  it('prefers the child transcript model over spawn metadata and registration intent', () => {
    const dir = tempDir('cc-claude-model-');
    const rootTranscript = join(dir, 'root.jsonl');
    const subDir = join(dir, 'root', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(rootTranscript, jsonl(claudeUser('root')));
    const child = join(subDir, 'agent-child.jsonl');
    writeFileSync(child, jsonl(
      claudeUser('work'),
      claudeAssistant('working', null, 'claude-actual'),
    ));
    writeFileSync(child.slice(0, -6) + '.meta.json', JSON.stringify({ model: 'claude-metadata' }));
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 100_000,
      cacheTtlMs: 0,
      getSessions: () => [{
        session_id: 'child', parent_session_id: 'root', status: 'active',
        created_at: '1970-01-01 00:01:39', model: 'claude-registration',
      }],
    });
    cleanups.push(() => tracker.close());
    const [agent] = tracker.snapshot({ session_id: 'root', cli_type: 'claude', transcript: rootTranscript }).subagents;
    assert.equal(agent.model, 'claude-actual');
    assert.equal(agent.model_source, 'transcript');
  });
});

function makeCodexFixture() {
  const dir = tempDir('cc-native-children-');
  const sessionsDir = join(dir, 'sessions', '2026', '09', '30');
  mkdirSync(sessionsDir, { recursive: true });
  const rootId = '00000000-0000-0000-0000-000000000001';
  const rootTranscript = join(sessionsDir, `rollout-${rootId}.jsonl`);
  writeFileSync(rootTranscript, jsonl({
    type: 'session_meta', payload: { id: rootId, source: 'vscode', cwd: '/tmp/project' },
  }));

  const statePath = join(dir, 'state_5.sqlite');
  const historyPath = join(dir, 'thread_history_1.sqlite');
  const logsPath = join(dir, 'logs_2.sqlite');
  const state = new Database(statePath);
  const history = new Database(historyPath);
  const logs = new Database(logsPath);
  state.exec(`
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      agent_path TEXT,
      agent_nickname TEXT,
      agent_role TEXT,
      model TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER
    );
  `);
  history.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      rollout_byte_offset INTEGER,
      rollout_end_byte_offset INTEGER,
      rollout_end_ordinal INTEGER,
      PRIMARY KEY (thread_id, turn_id)
    );
    CREATE INDEX idx_thread_turns_page ON thread_turns(thread_id, rollout_ordinal);
  `);
  logs.exec(`
    CREATE TABLE logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      ts_nanos INTEGER NOT NULL,
      target TEXT NOT NULL,
      thread_id TEXT,
      process_uuid TEXT,
      feedback_log_body TEXT
    );
    CREATE INDEX idx_logs_thread_id_ts ON logs(thread_id, ts DESC, ts_nanos DESC, id DESC);
  `);

  const addTurn = (id, turn, index = 0) => {
    const row = typeof turn === 'string' ? { status: turn } : turn;
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?,?,?,?)').run(
      id, row.turnId || `${id}-${index}`, row.ordinal ?? index + 1, row.status,
      row.startedAt ?? null, row.completedAt ?? null, row.offset ?? null,
      row.endOffset ?? null, row.endOrdinal ?? null,
    );
  };
  const addLog = ({ id, turnId, pid = 1234, timeMs = 100_000, body = null, target = 'codex_core::session::turn' }) => {
    logs.prepare('INSERT INTO logs (ts,ts_nanos,target,thread_id,process_uuid,feedback_log_body) VALUES (?,?,?,?,?,?)').run(
      Math.floor(timeMs / 1000), Math.round((timeMs % 1000) * 1_000_000), target, id,
      `pid:${pid}:test-process-uuid`, body || `turn{otel.name="session_task.turn" thread.id=${id} turn.id=${turnId}}:run_turn: sampling`,
    );
  };

  const addChild = ({ id, parent = rootId, edge = 'open', turns = [], fallback = null, events = [], path = id, model = 'gpt-test', reportedModel = null }) => {
    const rollout = join(sessionsDir, `rollout-${id}.jsonl`);
    writeFileSync(rollout, jsonl(
      { type: 'session_meta', payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } },
      ...(reportedModel ? [{ type: 'turn_context', payload: { model: reportedModel } }] : []),
      ...(fallback ? [codexEvent(fallback)] : []),
      ...events,
    ));
    state.prepare('INSERT INTO thread_spawn_edges VALUES (?,?,?)').run(parent, id, edge);
    state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(
      id, rollout, `/root/${path}`, `nick-${id}`, null, model, 90_000, 95_000,
    );
    turns.forEach((turn, index) => addTurn(id, turn, index));
    return rollout;
  };

  cleanups.push(() => { try { state.close(); } catch {}; try { history.close(); } catch {}; try { logs.close(); } catch {} });
  return { rootId, rootTranscript, statePath, historyPath, logsPath, state, history, logs, addChild, addTurn, addLog };
}

function bootTracker(fixture, options = {}) {
  const tracker = new SubagentTracker({
    now: () => 300_000, cacheTtlMs: 0,
    codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
    readCodexBoot: () => ({ startedAtMs: 200_000, precisionMs: 1000 }),
    ...options,
  });
  cleanups.push(() => tracker.close());
  return tracker;
}

function codexRoot(fixture) {
  return { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'idle' };
}

describe('Codex workers across a verified host reboot', () => {
  it('excludes preboot open epochs with empty, missing, or incompatible logs and preserves currentboot compatibility', () => {
    for (const logState of ['empty', 'missing', 'unindexed']) {
      const fixture = makeCodexFixture();
      fixture.addChild({ id: 'preboot', turns: [{ status: 'inProgress', startedAt: 100 }] });
      fixture.addChild({ id: 'currentboot', turns: [{ status: 'inProgress', startedAt: 201 }] });
      fixture.addChild({ id: 'unknown-start', turns: ['inProgress'] });
      if (logState === 'unindexed') fixture.logs.exec('DROP INDEX idx_logs_thread_id_ts');
      const tracker = bootTracker(fixture, {
        codexLogsPath: logState === 'missing' ? join(tempDir('cc-no-owner-'), 'absent.sqlite') : fixture.logsPath,
        readCodexProcess: () => { assert.fail('absent child receipts must not query a root or owner PID'); },
      });
      const beforeTurns = fixture.history.prepare('SELECT * FROM thread_turns ORDER BY thread_id').all();
      const beforeEdges = fixture.state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all();
      const snapshot = tracker.snapshot(codexRoot(fixture));
      assert.deepEqual(snapshot.subagents.map(agent => agent.session_id).sort(), ['currentboot', 'unknown-start'], logState);
      assert.equal(snapshot.stalled, 1, logState);
      assert.deepEqual(fixture.history.prepare('SELECT * FROM thread_turns ORDER BY thread_id').all(), beforeTurns);
      assert.deepEqual(fixture.state.prepare('SELECT * FROM thread_spawn_edges ORDER BY child_thread_id').all(), beforeEdges);
      assert.equal(fixture.logs.prepare('SELECT COUNT(*) AS count FROM logs').get().count, 0);
    }
  });

  it('compares epoch start intervals to boot without using old creation, new mtime, or a resumed root owner', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'coarse-preboot', turns: [{ status: 'inProgress', startedAt: 199 }] });
    fixture.addChild({ id: 'coarse-overlap', turns: [{ status: 'inProgress', startedAt: 200 }] });
    for (const [id, atMs] of [['precise-preboot', 200_499], ['precise-overlap', 200_500]]) {
      fixture.addChild({
        id, turns: [{ status: 'inProgress', turnId: `${id}-turn`, startedAt: 200 }],
        events: [codexEvent('task_started', { turn_id: `${id}-turn`, timestamp: new Date(atMs).toISOString() })],
      });
    }
    fixture.addLog({ id: fixture.rootId, turnId: 'resumed-root-turn', timeMs: 201_500, pid: 9999 });
    const tracker = bootTracker(fixture, {
      readCodexBoot: () => ({ startedAtMs: 200_500, precisionMs: 1000 }),
      readCodexProcess: () => { assert.fail('a root receipt is not child execution evidence'); },
    });
    const snapshot = tracker.snapshot(codexRoot(fixture));
    assert.deepEqual(snapshot.subagents.map(agent => agent.session_id).sort(), ['coarse-overlap', 'precise-overlap']);
    assert.equal(snapshot.stalled, 2);
  });

  it('retains a postboot resumed exact child and live nested descendants of completed ancestors with old creation times', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'ancestor', turns: ['completed'] });
    fixture.addChild({ id: 'nested', parent: 'ancestor', turns: [{ status: 'inProgress', startedAt: 201 }] });
    fixture.addChild({
      id: 'resumed', turns: [{ status: 'completed', turnId: 'old-turn', startedAt: 100, completedAt: 101, endOffset: 1 }],
      events: [codexEvent('task_started', { turn_id: 'resumed-turn', timestamp: new Date(201_500).toISOString() })],
    });
    const snapshot = bootTracker(fixture).snapshot(codexRoot(fixture));
    assert.deepEqual(snapshot.subagents.map(agent => agent.session_id).sort(), ['nested', 'resumed']);
    assert.equal(snapshot.stalled, 0);
    assert.equal(fixture.state.prepare('SELECT created_at_ms FROM threads WHERE id=?').get('resumed').created_at_ms, 90_000);
    assert.equal(fixture.history.prepare('SELECT status FROM thread_turns WHERE thread_id=?').get('resumed').status, 'completed');
  });

  it('allows a preboot epoch only with a current exact-turn receipt and a verified live postboot owner', () => {
    const fixture = makeCodexFixture();
    const cases = [
      ['resumed', 1, 'resumed-turn', 201_500, { state: 'alive', startedAtMs: 200_100 }],
      ['wrong-turn', 2, 'earlier-turn', 201_500, { state: 'alive', startedAtMs: 200_100 }],
      ['unknown-birth', 3, 'unknown-birth-turn', 201_500, { state: 'alive' }],
      ['dead', 4, 'dead-turn', 201_500, { state: 'dead' }],
      ['reused', 5, 'reused-turn', 201_500, { state: 'alive', startedAtMs: 201_500.5 }],
      ['old-receipt', 6, 'old-receipt-turn', 101_500, { state: 'alive', startedAtMs: 50_000 }],
      ['boot-overlap', 7, 'boot-overlap-turn', 200_500, { state: 'alive', startedAtMs: 200_100 }],
      ['unknown-owner', 8, 'unknown-owner-turn', 201_500, { state: 'unknown' }],
    ];
    const owners = new Map();
    for (const [id, pid, loggedTurn, timeMs, owner] of cases) {
      fixture.addChild({ id, turns: [{ status: 'inProgress', turnId: `${id}-turn`, startedAt: 100 }] });
      fixture.addLog({ id, turnId: loggedTurn, pid, timeMs });
      owners.set(pid, owner);
    }
    const snapshot = bootTracker(fixture, { readCodexProcess: pid => owners.get(pid) }).snapshot(codexRoot(fixture));
    assert.deepEqual(snapshot.subagents.map(agent => agent.session_id), ['resumed']);
    assert.equal(snapshot.stalled, cases.length - 1);
  });

  it('preserves unknown-owner compatibility when boot is unavailable, invalid, unsupported, hidden, or in the future', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'child', turns: [{ status: 'inProgress', startedAt: 100 }] });
    const bootObservers = [
      () => null,
      () => { throw new Error('unavailable boot'); },
      () => ({ startedAtMs: NaN, precisionMs: 1000 }),
      () => ({ startedAtMs: 0, precisionMs: 1000 }),
      () => ({ startedAtMs: -200_000, precisionMs: 1000 }),
      () => ({ startedAtMs: 400_000, precisionMs: 1000 }),
      () => ({ startedAtMs: 200_000, precisionMs: 0 }),
      () => readCodexHostBoot({ platform: 'win32' }),
      () => readCodexHostBoot({ platform: 'linux', readFile: () => 'node\n' }),
    ];
    for (const readCodexBoot of bootObservers) {
      assert.equal(bootTracker(fixture, { readCodexBoot }).snapshot(codexRoot(fixture)).count, 1);
    }
  });

  it('requires a preboot rescue receipt after process birth uncertainty without changing currentboot compatibility', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'preboot', turns: [{ status: 'inProgress', turnId: 'preboot-turn', startedAt: 100 }] });
    fixture.addChild({ id: 'currentboot', turns: [{ status: 'inProgress', turnId: 'currentboot-turn', startedAt: 201 }] });
    for (const id of ['preboot', 'currentboot']) fixture.addLog({ id, turnId: `${id}-turn`, timeMs: 201_500 });
    const tracker = bootTracker(fixture, {
      readCodexProcess: () => ({ state: 'alive', startedAtMs: 201_000, startedAtPrecisionMs: 1000 }),
    });
    const root = codexRoot(fixture);
    const uncertain = tracker.snapshot(root);
    assert.deepEqual(uncertain.subagents.map(agent => agent.session_id), ['currentboot']);
    assert.equal(uncertain.stalled, 1);
    fixture.addLog({ id: 'preboot', turnId: 'preboot-turn', timeMs: 202_000 });
    const verified = tracker.snapshot(root);
    assert.deepEqual(verified.subagents.map(agent => agent.session_id).sort(), ['currentboot', 'preboot']);
    assert.equal(verified.stalled, 0);
  });
});

describe('native Codex subagent aggregation', () => {
  it('uses indexed linkage, latest turns, closed edges, fallback, and descendants', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'active', turns: ['inProgress'] });
    fixture.addChild({ id: 'complete', turns: ['completed'] });
    fixture.addChild({ id: 'resumed', turns: ['completed', 'inProgress'] });
    fixture.addChild({ id: 'closed', edge: 'closed', turns: ['inProgress'] });
    fixture.addChild({ id: 'interrupted', turns: ['interrupted'] });
    fixture.addChild({ id: 'ancestor', turns: ['completed'] });
    fixture.addChild({ id: 'descendant', parent: 'ancestor', turns: ['inProgress'] });
    fixture.addChild({ id: 'closed-ancestor', edge: 'closed', turns: ['completed'] });
    fixture.addChild({ id: 'live-nested', parent: 'closed-ancestor', turns: ['inProgress'] });
    fixture.addChild({ id: 'fallback-active', fallback: 'task_started' });
    fixture.addChild({ id: 'fallback-complete', fallback: 'task_complete' });

    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 100_000,
      cacheTtlMs: 0,
      codexStatePath: fixture.statePath,
      codexHistoryPath: fixture.historyPath,
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'cc-root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'active' };
    assert.deepEqual(
      tracker.snapshot(root).subagents.map(agent => agent.session_id).sort(),
      ['active', 'descendant', 'fallback-active', 'live-nested', 'resumed'],
    );

    fixture.state.prepare("UPDATE thread_spawn_edges SET status='closed' WHERE child_thread_id='active'").run();
    fixture.addTurn('complete', { turnId: 'complete-resume', ordinal: 2, status: 'inProgress' });
    tracker.invalidate(root.session_id);
    assert.deepEqual(
      tracker.snapshot(root).subagents.map(agent => agent.session_id).sort(),
      ['complete', 'descendant', 'fallback-active', 'live-nested', 'resumed'],
    );
  });

  it('fails closed for missing or incompatible read-only indexes', () => {
    const dir = tempDir('cc-native-missing-');
    const root = join(dir, 'root.jsonl');
    writeFileSync(root, jsonl({ type: 'session_meta', payload: { id: 'root', source: 'vscode' } }));
    const incompatible = join(dir, 'state_9.sqlite');
    const db = new Database(incompatible);
    db.exec('CREATE TABLE unrelated (id TEXT)');
    db.close();
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0,
      codexStatePath: incompatible,
      codexHistoryPath: join(dir, 'absent.sqlite'),
    });
    cleanups.push(() => tracker.close());
    assert.deepEqual(tracker.snapshot({ session_id: 'root', cli_type: 'codex', transcript: root }), {
      subagents: [], stalled: 0, count: 0,
    });
  });

  it('prefers a Codex child turn context over the indexed spawn model', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'actual-model', turns: ['inProgress'], model: 'gpt-intended', reportedModel: 'gpt-actual' });
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 100_000,
      cacheTtlMs: 0,
      codexStatePath: fixture.statePath,
      codexHistoryPath: fixture.historyPath,
    });
    cleanups.push(() => tracker.close());
    const [agent] = tracker.snapshot({
      session_id: 'cc-root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'active',
    }).subagents;
    assert.equal(agent.model, 'gpt-actual');
    assert.equal(agent.model_source, 'transcript');
  });

  it('lets matching rollout completion and interruption defeat lagged running history', () => {
    const fixture = makeCodexFixture();
    for (const [id, terminal] of [['complete', 'task_complete'], ['aborted', 'turn_aborted']]) {
      fixture.addChild({
        id,
        turns: [{ status: 'inProgress', turnId: `${id}-turn`, startedAt: 100 }],
        events: [
          codexEvent('task_started', { turn_id: `${id}-turn`, timestamp: new Date(100_000).toISOString() }),
          codexEvent(terminal, { turn_id: `${id}-turn`, timestamp: new Date(105_000).toISOString() }),
        ],
      });
    }
    const tracker = new SubagentTracker({
      readCodexBoot: () => null, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath });
    cleanups.push(() => tracker.close());
    assert.deepEqual(tracker.snapshot({ session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript }), {
      subagents: [], stalled: 0, count: 0,
    });
  });

  it('orders resumed epochs by native byte positions and retains newer indexed terminal turns', () => {
    const fixture = makeCodexFixture();
    const resumed = fixture.addChild({
      id: 'resumed',
      turns: [{ status: 'completed', turnId: 'old-turn', startedAt: 100, completedAt: 101, endOffset: 1 }],
      events: [codexEvent('task_started', { turn_id: 'new-turn', timestamp: new Date(200_000).toISOString() })],
    });
    fixture.addChild({
      id: 'indexed-complete',
      turns: [{ status: 'completed', turnId: 'new-turn', startedAt: 200, completedAt: 201, endOffset: 1_000_000 }],
      events: [codexEvent('task_started', { turn_id: 'old-turn', timestamp: new Date(100_000).toISOString() })],
    });
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 300_000, cacheTtlMs: 0,
      codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath,
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'idle' };
    assert.deepEqual(tracker.snapshot(root).subagents.map(agent => agent.session_id), ['resumed']);
    assert.equal(tracker.snapshot(root).subagents[0].running_seconds, 100);
    appendFileSync(resumed, jsonl(codexEvent('task_complete', {
      turn_id: 'new-turn', timestamp: new Date(250_000).toISOString(),
    })));
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 0, count: 0 });
  });

  it('preserves long running indexed workers when their start is outside the bounded rollout tail', () => {
    const fixture = makeCodexFixture();
    const child = fixture.addChild({
      id: 'thinking', turns: [{ status: 'inProgress', turnId: 'thinking-turn', startedAt: 100 }],
      events: [codexEvent('task_started', { turn_id: 'thinking-turn', timestamp: new Date(100_000).toISOString() })],
    });
    appendFileSync(child, jsonl({ type: 'response_item', payload: { type: 'reasoning', text: 'x'.repeat(600 * 1024) } }));
    utimesSync(child, new Date(100_000), new Date(100_000));
    fixture.addLog({ id: 'thinking', turnId: 'thinking-turn', timeMs: 100_050 });
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => 200_000_000, staleAfterMs: 1000, cacheTtlMs: 0,
      codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath,
      codexLogsPath: fixture.logsPath,
      readCodexProcess: () => ({ state: 'alive', startedAtMs: 50_000 }),
    });
    cleanups.push(() => tracker.close());
    assert.equal(readCodexTurnState(child), null);
    const snapshot = tracker.snapshot({ session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'idle' });
    assert.equal(snapshot.count, 1);
    assert.equal(snapshot.subagents[0].quiet_seconds, 199_900);
  });

  it('rechecks known owners after cache expiry when a crash changes neither rollout nor log', () => {
    const fixture = makeCodexFixture();
    for (const id of ['one', 'two']) {
      fixture.addChild({ id, turns: [{ status: 'inProgress', turnId: `${id}-turn`, startedAt: 100 }] });
      fixture.addLog({ id, turnId: `${id}-turn`, timeMs: 101_000 });
    }
    let now = 200_000;
    let ownerState = 'alive';
    let reads = 0;
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      now: () => now, cacheTtlMs: 500,
      codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => { reads++; return { state: ownerState, startedAtMs: 50_000 }; },
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript, status: 'idle' };
    assert.equal(tracker.snapshot(root).count, 2);
    assert.equal(reads, 1);
    ownerState = 'dead';
    now += 499;
    assert.equal(tracker.snapshot(root).count, 2);
    assert.equal(reads, 1);
    now++;
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 2, count: 0 });
    assert.equal(reads, 2);
  });

  it('uses nanosecond owner receipts to reject reused PIDs without losing an original live owner', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'child', turns: [{ status: 'inProgress', turnId: 'child-turn', startedAt: 100 }] });
    fixture.addLog({ id: 'child', turnId: 'child-turn', timeMs: 100_000.5 });
    let startedAtMs = 100_000.4;
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => ({ state: 'alive', startedAtMs }),
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript };
    assert.equal(tracker.snapshot(root).count, 1);
    startedAtMs = 100_000.6;
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 1, count: 0 });
  });

  it('uses current thread shutdown with a timestamp-only start and leaves older shutdowns behind a resume', () => {
    const fixture = makeCodexFixture();
    const child = fixture.addChild({
      id: 'child', turns: [{ status: 'inProgress', turnId: 'old-turn', startedAt: 100 }],
      events: [codexEvent('task_started', { turn_id: 'old-turn', ordinal: 1, timestamp: new Date(100_100).toISOString() })],
    });
    fixture.addLog({ id: 'child', turnId: 'old-turn', timeMs: 100_200 });
    fixture.addLog({ id: 'child', timeMs: 100_500, target: 'codex_core::session::handlers', body: 'session_loop{thread_id=child}: Agent loop exited' });
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => ({ state: 'alive', startedAtMs: 50_000 }),
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript };
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 0, count: 0 });
    appendFileSync(child, jsonl(codexEvent('task_started', {
      turn_id: 'new-turn', ordinal: 2, timestamp: new Date(100_900).toISOString(),
    })));
    fixture.addLog({ id: 'child', turnId: 'new-turn', timeMs: 100_950 });
    assert.equal(tracker.snapshot(root).count, 1);
    fixture.addLog({ id: 'child', timeMs: 101_000, target: 'codex_core::session::handlers', body: 'session_loop{thread_id=child}: Shutting down Codex instance' });
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 0, count: 0 });
  });

  it('does not apply an older turn owner to a resumed child and keeps unavailable ownership distinct from unknown turns', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'resumed', turns: [
      { status: 'completed', turnId: 'old-turn', startedAt: 100, completedAt: 101 },
      { status: 'inProgress', turnId: 'new-turn', startedAt: 200 },
    ] });
    fixture.addLog({ id: 'resumed', turnId: 'old-turn', timeMs: 100_500 });
    fixture.addChild({ id: 'unknown' });
    const tracker = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => ({ state: 'dead' }),
    });
    cleanups.push(() => tracker.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript };
    assert.deepEqual(tracker.snapshot(root).subagents.map(agent => agent.session_id), ['resumed']);
    assert.equal(tracker.snapshot(root).stalled, 1);
    fixture.addLog({ id: 'resumed', turnId: 'new-turn', timeMs: 200_500 });
    assert.deepEqual(tracker.snapshot(root), { subagents: [], stalled: 2, count: 0 });
  });

  it('keeps positive turn receipts when the optional owner index or process namespace is unavailable', () => {
    const fixture = makeCodexFixture();
    fixture.addChild({ id: 'child', turns: [{ status: 'inProgress', turnId: 'child-turn', startedAt: 100 }] });
    fixture.addLog({ id: 'child', turnId: 'child-turn', timeMs: 100_500 });
    const unknownProcess = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => ({ state: 'unknown' }),
    });
    cleanups.push(() => unknownProcess.close());
    const root = { session_id: 'root', cli_type: 'codex', transcript: fixture.rootTranscript };
    assert.equal(unknownProcess.snapshot(root).count, 1);
    fixture.logs.exec('DROP INDEX idx_logs_thread_id_ts');
    const unavailableLogs = new SubagentTracker({
      readCodexBoot: () => null,
      cacheTtlMs: 0, codexStatePath: fixture.statePath, codexHistoryPath: fixture.historyPath, codexLogsPath: fixture.logsPath,
      readCodexProcess: () => { throw new Error('an incompatible log index should not query owners'); },
    });
    cleanups.push(() => unavailableLogs.close());
    assert.equal(unavailableLogs.snapshot(root).count, 1);
  });
});
