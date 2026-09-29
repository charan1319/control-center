import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

// ──────────────────────────────────────────────
// Setup: isolated temp database and local-model state root
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-auto-resume-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_LOCAL_MODEL_STATE_ROOT = join(tmpDir, 'opencode');
process.env.CC_CLOUD_OPENCODE_STATE_ROOT = join(tmpDir, 'cloud-opencode');
process.env.CC_PORT = '0';
const db = await import('../db.js');
const raw = db.default;
const { buildServer, cleanupZombies, lastAliveMs, INTERRUPTED_EVENT, RESUMED_EVENT } = await import('../server.js');
const { readClaudeStartCwd, claudeResumeDir, hasPendingBackgroundWork } = await import('../transcript.js');

after(() => rmSync(tmpDir, { recursive: true, force: true }));

// Ends on a prompt with no reply: the machine went down mid-turn.
const MID_TURN = {
  claude: '{"type":"user","cwd":"/work/proj","message":{"role":"user","content":"carry on"}}\n',
  codex: '{"type":"event_msg","payload":{"type":"user_message","message":"carry on"}}\n',
};
// Ends on a finished reply: the session was waiting for the user.
const IDLE = {
  claude: MID_TURN.claude + '{"type":"assistant","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"done"}]}}\n',
  codex: MID_TURN.codex + '{"type":"event_msg","payload":{"type":"task_complete"}}\n',
};
function transcript(name, body = name.startsWith('rollout-') ? MID_TURN.codex : MID_TURN.claude) {
  const path = join(tmpDir, name);
  writeFileSync(path, body);
  return path;
}

const eventCount = (id, event) =>
  raw.prepare(`SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event = ?`).get(id, event).n;

// A row as a host restart leaves it: running, its pane gone, and nothing
// written to it since well before this boot. tmux names are synthetic.
function seedKilled(id, { cli = 'claude', path = null, tmux = `cctest-auto-${id.slice(0, 8)}`, localDir = null, cwd = tmpDir } = {}) {
  db.upsertSession({ session_id: id, cwd, model: null, transcript: path, cli_type: cli });
  raw.prepare(`UPDATE sessions SET tmux_target = ?, status = 'active', local_session_dir = ?,
      created_at = datetime('now', '-3650 days'), updated_at = datetime('now', '-3650 days') WHERE session_id = ?`)
    .run(tmux, localDir, id);
}

describe('lastAliveMs', () => {
  it('is the latest of creation, last update and last heartbeat', () => {
    const at = (t) => new Date(t.replace(' ', 'T') + 'Z').getTime();
    assert.equal(lastAliveMs({ created_at: '2026-09-01 00:00:00', updated_at: '2026-09-02 00:00:00' }), at('2026-09-02 00:00:00'));
    assert.equal(lastAliveMs({
      created_at: '2026-09-01 00:00:00', updated_at: '2026-09-02 00:00:00', last_heartbeat: '2026-09-03 12:00:00',
    }), at('2026-09-03 12:00:00'));
  });

  it('is unknown for a row with no times at all', () => {
    assert.ok(Number.isNaN(lastAliveMs({})));
  });
});

describe('readClaudeStartCwd', () => {
  it('is the cwd of the first record that has one', () => {
    const path = transcript('start-cwd.jsonl',
      '{"type":"mode"}\n{"type":"user","cwd":"/work/proj"}\n{"type":"user","cwd":"/work/proj/sub"}\n');
    assert.equal(readClaudeStartCwd(path), '/work/proj');
  });

  it('is null for a missing file or one that never names a directory', () => {
    assert.equal(readClaudeStartCwd(join(tmpDir, 'nope.jsonl')), null);
    assert.equal(readClaudeStartCwd(transcript('no-cwd.jsonl', '{"type":"mode"}\n')), null);
  });
});

describe('claudeResumeDir', () => {
  // Laid out as Claude lays it out: the project folder is the start directory
  // with every non-alphanumeric character turned into '-'.
  const start = join(tmpDir, 'lab_3', 'stim.analysis');
  const sub = join(start, 'exploration', 'regrade_2026');
  const folder = join(tmpDir, 'projects', start.replace(/[^a-zA-Z0-9]/g, '-'));
  before(() => { mkdirSync(sub, { recursive: true }); mkdirSync(folder, { recursive: true }); });

  it('is the start directory, not the subdirectory the row drifted into', () => {
    const path = join(folder, 'a.jsonl');
    writeFileSync(path, `{"type":"user","cwd":${JSON.stringify(start)}}\n{"type":"user","cwd":${JSON.stringify(sub)}}\n`);
    assert.equal(claudeResumeDir(path, sub), start);
  });

  // After a /clear the new file's first cwd may already be a subdirectory.
  it('walks up from the row cwd when the first cwd is not the project directory', () => {
    const path = join(folder, 'b.jsonl');
    writeFileSync(path, `{"type":"user","cwd":${JSON.stringify(sub)}}\n`);
    assert.equal(claudeResumeDir(path, sub), start);
  });

  it('falls back to the first cwd when nothing maps to the folder, else to nothing', () => {
    const path = transcript('c.jsonl', `{"type":"user","cwd":${JSON.stringify(sub)}}\n`);
    assert.equal(claudeResumeDir(path, '/nowhere/at/all'), sub);
    assert.equal(claudeResumeDir(join(tmpDir, 'gone.jsonl'), '/nowhere/at/all'), null);
  });
});

describe('hasPendingBackgroundWork', () => {
  const line = (o) => JSON.stringify(o) + '\n';
  const launch = (id, name = 'Agent') => line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id, name, input: { run_in_background: true } }] } });
  const result = (id, text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const reply = line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });
  const notice = (id) => line({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n</task-notification>` });
  const started = (id) => result(id, 'Async agent launched successfully. agentId: a1b2c3');

  it('is a launched agent that has not reported back, though the turn ended', () => {
    assert.equal(hasPendingBackgroundWork(transcript('bg1.jsonl', launch('toolu_A') + started('toolu_A') + reply)), true);
  });

  it('is nothing once its completion arrived and was answered', () => {
    assert.equal(hasPendingBackgroundWork(transcript('bg2.jsonl', launch('toolu_A') + started('toolu_A') + reply + notice('toolu_A') + reply)), false);
  });

  it('is a completion that arrived and was not answered yet', () => {
    assert.equal(hasPendingBackgroundWork(transcript('bg3.jsonl', launch('toolu_A') + started('toolu_A') + reply + notice('toolu_A'))), true);
  });

  it('is nothing for a launch that was denied, and so never ran', () => {
    const denied = result('toolu_A', 'Permission for this action was denied by the Claude Code auto mode classifier.');
    assert.equal(hasPendingBackgroundWork(transcript('bg4.jsonl', launch('toolu_A', 'Bash') + denied + reply)), false);
  });

  it('is nothing for a background shell the agent stopped itself', () => {
    const shell = result('toolu_B', 'Command running in background with ID: b9x7. Output is being written to: /tmp/x');
    const stop = line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_C', name: 'TaskStop', input: { task_id: 'b9x7' } }] } });
    assert.equal(hasPendingBackgroundWork(transcript('bg5.jsonl', launch('toolu_B', 'Bash') + shell + stop + reply)), false);
    assert.equal(hasPendingBackgroundWork(transcript('bg6.jsonl', launch('toolu_B', 'Bash') + shell + reply)), true);
  });

  // Text that mentions a notification is not one: a system-prompt snapshot
  // describes them, and a user asks about them.
  it('is nothing for a finished session whose later records only mention a notification', () => {
    const ask = line({ type: 'user', message: { role: 'user', content: 'why does <task-notification> show up as a bubble?' } });
    const snapshot = line({ type: 'attachment', attachment: { type: 'prompt_snapshot', text: 'a <task-notification> arrives when the workflow completes' } });
    const lastPrompt = line({ type: 'last-prompt', lastPrompt: '<task-notification> in a prompt' });
    assert.equal(hasPendingBackgroundWork(transcript('bg7.jsonl', ask + reply + snapshot + lastPrompt)), false);
  });

  // An agent grepping a transcript quotes a tag; that does not finish its own launch.
  it('is still pending when the tag only appears in quoted output', () => {
    const shell = result('toolu_R', 'Command running in background with ID: bx1.');
    const grep = result('toolu_G', 'match: <tool-use-id>toolu_R</tool-use-id>');
    assert.equal(hasPendingBackgroundWork(transcript('bg8.jsonl', launch('toolu_R', 'Bash') + shell + grep + reply)), true);
  });

  // Delivered as a queued command once the agent is free.
  it('takes a completion delivered as a queued command', () => {
    const delivered = line({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>\n<tool-use-id>toolu_A</tool-use-id>\n</task-notification>' } });
    assert.equal(hasPendingBackgroundWork(transcript('bg9.jsonl', launch('toolu_A') + started('toolu_A') + reply + delivered + reply)), false);
  });
});

// ──────────────────────────────────────────────
// The startup path, end to end, without launching anything
// ──────────────────────────────────────────────

describe('resuming what a host restart killed, at startup', () => {
  let app;
  const calls = [];
  const gpu = [];
  const prompts = [];

  // Stands in for pty-manager: records what would have been launched.
  const launcher = {
    createTmuxSession(opts) {
      const name = `cctest-auto-new-${calls.length}`;
      calls.push({ ...opts, name });
      return name;
    },
    listTmuxSessions() { return calls.map(c => ({ name: c.name, cwd: c.cwd || '' })); },
    startCapture() {},
    sendPrompt(target, text) { prompts.push({ target, text }); },
  };
  // Stands in for the local model service.
  const localModelManager = {
    async serviceIsActive() { return false; },
    async ensureReady() { gpu.push('start'); return { started: true }; },
    async waitForOpenCode() {},
    async stop() { gpu.push('stop'); },
  };

  const claudeId = randomUUID();
  const codexId = 'codex-1789000000000-autotst';
  const idleClaudeId = randomUUID();
  const bgClaudeId = randomUUID();
  const idleCodexId = 'codex-1789000000001-autoidl';
  const goneId = randomUUID();
  const localId = 'opencode-auto-test';
  const startDir = join(tmpDir, 'project');
  const driftedDir = join(startDir, 'deep', 'subdir');

  before(async () => {
    mkdirSync(driftedDir, { recursive: true });
    seedKilled(claudeId, {
      cwd: driftedDir,
      path: transcript(`${claudeId}.jsonl`,
        `{"type":"user","cwd":${JSON.stringify(startDir)},"message":{"role":"user","content":"go"}}\n`
        + `{"type":"user","cwd":${JSON.stringify(driftedDir)},"message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}\n`),
    });
    seedKilled(codexId, {
      cli: 'codex',
      path: transcript('rollout-2026-09-20T10-00-00-01a07f89-eaca-7f90-b344-4a29fae86957.jsonl'),
    });
    seedKilled(idleClaudeId, { path: transcript(`${idleClaudeId}.jsonl`, IDLE.claude) });
    // Its turn ended, but a background agent it launched was still running.
    seedKilled(bgClaudeId, { path: transcript(`${bgClaudeId}.jsonl`,
      '{"type":"assistant","message":{"role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","id":"toolu_bg1","name":"Agent","input":{"run_in_background":true}}]}}\n'
      + '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_bg1","content":"Async agent launched successfully. agentId: a9"}]}}\n'
      + IDLE.claude) });
    seedKilled(idleCodexId, {
      cli: 'codex',
      path: transcript('rollout-2026-09-20T11-00-00-01a07f89-eaca-7f90-b344-4a29fae86958.jsonl', IDLE.codex),
    });
    seedKilled(goneId, { path: join(tmpDir, 'cleaned-away.jsonl') });
    const localDir = join(process.env.CC_LOCAL_MODEL_STATE_ROOT, localId);
    mkdirSync(localDir, { recursive: true });
    seedKilled(localId, { cli: 'opencode', localDir });

    // Building the server reconciles the local GPU session, as startup does.
    app = await buildServer({ logger: false, launcher, localModelManager });
    await app.ready();
  });
  after(async () => { await app.close(); });

  let interrupted;

  it('pauses the local GPU session and records why', () => {
    const row = db.getSession(localId);
    assert.equal(row.status, 'paused');
    assert.equal(eventCount(localId, INTERRUPTED_EVENT), 1);
  });

  it('marks every session whose pane the restart took', () => {
    interrupted = [];
    cleanupZombies({ startup: true, interrupted });
    assert.deepEqual([...interrupted].sort(), [claudeId, codexId, idleClaudeId, bgClaudeId, idleCodexId, goneId].sort());
  });

  it('resumes each one it can, and leaves the rest for the user', async () => {
    const resumed = await app.resumeAfterHostRestart(interrupted);
    assert.deepEqual([...resumed].sort(), [claudeId, codexId, idleClaudeId, bgClaudeId, idleCodexId, localId].sort());

    const claude = calls.find(c => c.resumeId === claudeId);
    assert.equal(claude.cli_type, 'claude');
    const codex = calls.find(c => c.resumeId === '01a07f89-eaca-7f90-b344-4a29fae86957');
    assert.equal(codex.cli_type, 'codex');
    assert.match(codex.initialPrompt, /rebooted at .* and this session was killed/);
    assert.equal(db.getSession(codexId).status, 'active');

    const local = db.getSession(localId);
    assert.equal(local.status, 'active');
    assert.ok(local.tmux_target, 'the local session has a pane again');
    assert.deepEqual(gpu, ['start']);
    assert.equal(eventCount(localId, RESUMED_EVENT), 1);

    // No transcript, nothing to resume: it stays stopped with its reason on
    // record, and does not stop the others from coming back.
    assert.equal(db.getSession(goneId).status, 'stopped');
    assert.equal(calls.length, 6);
  });

  // Resumed from the subdirectory its row last reported, Claude writes to the
  // original transcript but reports a path that never exists: a blank chat.
  it('resumes Claude from the directory the conversation started in', () => {
    const claude = calls.find(c => c.resumeId === claudeId);
    assert.equal(claude.cwd, startDir);
  });

  // An agent that had finished and was waiting for the user comes back
  // waiting, not nudged to continue work that may be days old.
  it('tells only a session that was mid-turn what happened', () => {
    const idleCodex = calls.find(c => c.resumeId === '01a07f89-eaca-7f90-b344-4a29fae86958');
    assert.equal(idleCodex.initialPrompt, undefined);
  });

  // Claude is told from SessionStart, once it has provably started — so report
  // in for both and see which one is typed to. The notice is sent ~2s out.
  it('types the notice to a Claude session that was mid-turn or waiting on background work, and nothing to an idle one', async () => {
    for (const id of [claudeId, idleClaudeId, bgClaudeId]) {
      const target = calls.find(c => c.resumeId === id).name;
      const res = await app.inject({
        method: 'POST', url: '/api/hooks',
        payload: { event: 'SessionStart', session_id: id, cwd: tmpDir, transcript_path: db.getSession(id).transcript, tmux_session: target },
      });
      assert.equal(res.statusCode, 204);
    }
    await new Promise(r => setTimeout(r, 4_000));
    const midTarget = calls.find(c => c.resumeId === claudeId).name;
    const idleTarget = calls.find(c => c.resumeId === idleClaudeId).name;
    assert.equal(prompts.filter(p => p.target === midTarget).length, 1);
    assert.match(prompts.find(p => p.target === midTarget).text, /rebooted at/);
    assert.equal(prompts.filter(p => p.target === idleTarget).length, 0);
    const bgTarget = calls.find(c => c.resumeId === bgClaudeId).name;
    assert.equal(prompts.filter(p => p.target === bgTarget).length, 1);
  });

  // A second startup must not launch the same conversation again.
  it('does nothing the second time', async () => {
    db.updateStatus(claudeId, 'stopped');
    const again = await app.resumeAfterHostRestart([claudeId]);
    assert.deepEqual(again, []);
    assert.equal(calls.length, 6);
  });
});

// ──────────────────────────────────────────────
// A click during the startup pass
// ──────────────────────────────────────────────

describe('resuming the same session twice at once', () => {
  let app;
  let releasePort;
  const portGiven = new Promise(r => { releasePort = r; });
  const calls = [];
  const launcher = {
    createTmuxSession(opts) { calls.push(opts); return `cctest-auto-cloud-${calls.length}`; },
    listTmuxSessions() { return []; },
    startCapture() {},
    sendPrompt() {},
  };
  const id = 'opencode-cloud-auto-test';

  before(async () => {
    // An OpenCode cloud session is resumable once its own state holds a conversation.
    const stateDir = join(process.env.CC_CLOUD_OPENCODE_STATE_ROOT, id);
    mkdirSync(join(stateDir, 'data', 'opencode'), { recursive: true });
    const history = new Database(join(stateDir, 'data', 'opencode', 'opencode.db'));
    history.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    history.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m1', 's1', '{}');
    history.close();
    db.upsertSession({ session_id: id, cwd: tmpDir, model: null, transcript: null, cli_type: 'opencode-cloud' });
    raw.prepare(`UPDATE sessions SET status = 'stopped', local_session_dir = ? WHERE session_id = ?`).run(stateDir, id);
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });

    app = await buildServer({
      logger: false, launcher, reconcileLocal: false,
      // Holds the first resume inside its await until the second has been tried.
      cloudPortAllocator: async () => { await portGiven; return 45123; },
    });
    await app.ready();
  });
  after(async () => { await app.close(); });

  it('launches it once and refuses the other', async () => {
    const first = app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });
    await new Promise(r => setTimeout(r, 50));
    const second = await app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });
    assert.equal(second.statusCode, 409);
    assert.match(second.json().error, /already being resumed/);
    releasePort();
    assert.equal((await first).statusCode, 200);
    assert.equal(calls.length, 1);
  });
});
