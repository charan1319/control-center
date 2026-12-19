import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-voice-input-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.CC_PRICING_REFRESH = 'false';

const { buildServer } = await import('../server.js');
const db = await import('../db.js');
const {
  VoiceInputError,
  findForegroundAgent,
  sameVoiceBinding,
  validateVoiceRequest,
  voiceComposerDecision,
} = await import('../voice-input.js');

const CODEX_EMPTY = [
  '• Completed work',
  '────────────',
  '› Ask Codex to do anything',
  '',
  '  gpt-6-astra xhigh · /tmp/project',
].join('\n');

const CLAUDE_EMPTY = [
  'Done.',
  '────────────────────────',
  '❯',
  '────────────────────────',
  '  ? for shortcuts',
].join('\n');

// Captured Claude builds use NBSP immediately after the unindented prompt
// marker. Trailing cells are viewport padding, not composer contents.
const CLAUDE_NBSP_EMPTY = [
  'Done.',
  '────────────────────────',
  '❯\u00a0      ',
  '────────────────────────',
  '  ? for shortcuts',
].join('\n');

function codexFilled(text) {
  return [
    '• Completed work',
    '────────────',
    `› ${text}`,
    '',
    '  gpt-6-astra xhigh · /tmp/project',
  ].join('\n');
}

function claudeFilled(text) {
  return [
    'Done.',
    '────────────────────────',
    `❯ ${text}`,
    '────────────────────────',
    '  ? for shortcuts',
  ].join('\n');
}

function claudeNbspFilled(text) {
  return [
    'Done.',
    '────────────────────────',
    `❯\u00a0${text}      `,
    '────────────────────────',
    '  ? for shortcuts',
  ].join('\n');
}

function snapshot({ cliType = 'claude', screen = CLAUDE_EMPTY, paneId = '%41', agentPid = 900, agentStartTime = '12345' } = {}) {
  return { cliType, screen, paneId, agentPid, agentStartTime };
}

describe('voice foreground process selection', () => {
  it('finds Codex through its foreground bash -> node -> codex process subtree', () => {
    const processes = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 20, command: 'bash' },
      { pid: 20, ppid: 10, pgid: 20, tpgid: 20, command: 'node' },
      { pid: 21, ppid: 20, pgid: 20, tpgid: 20, command: 'codex' },
      { pid: 30, ppid: 1, pgid: 30, tpgid: 30, command: 'codex' },
    ];
    assert.deepEqual(findForegroundAgent({ panePid: 10, cliType: 'codex', processes }), processes[2]);
  });

  it('binds the topmost Codex root when it has a same-name foreground worker', () => {
    const processes = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 20, command: 'bash' },
      { pid: 20, ppid: 10, pgid: 20, tpgid: 20, command: 'node' },
      { pid: 21, ppid: 20, pgid: 20, tpgid: 20, command: 'codex' },
      { pid: 22, ppid: 21, pgid: 20, tpgid: 20, command: 'codex' },
    ];
    assert.deepEqual(findForegroundAgent({ panePid: 10, cliType: 'codex', processes }), processes[2]);
  });

  it('rejects a shell foreground, a background agent, and an ambiguous agent process', () => {
    const shellOnly = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: 'bash' },
      { pid: 21, ppid: 10, pgid: 21, tpgid: 21, command: 'codex' },
    ];
    assert.equal(findForegroundAgent({ panePid: 10, cliType: 'codex', processes: shellOnly }), null);

    const ambiguous = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 20, command: 'bash' },
      { pid: 20, ppid: 10, pgid: 20, tpgid: 20, command: 'node' },
      { pid: 21, ppid: 20, pgid: 20, tpgid: 20, command: 'claude' },
      { pid: 22, ppid: 20, pgid: 20, tpgid: 20, command: 'claude' },
    ];
    assert.equal(findForegroundAgent({ panePid: 10, cliType: 'claude', processes: ambiguous }), null);
  });

  it('binds pane, process id, process start time, and CLI', () => {
    const first = snapshot();
    assert.equal(sameVoiceBinding(first, { ...first }), true);
    assert.equal(sameVoiceBinding(first, { ...first, paneId: '%42' }), false);
    assert.equal(sameVoiceBinding(first, { ...first, agentStartTime: '12346' }), false);
  });
});

describe('voice composer decisions', () => {
  it('accepts only trusted empty Claude and Codex composers', () => {
    assert.deepEqual(voiceComposerDecision({ cliType: 'claude', screen: CLAUDE_EMPTY }), { ok: true });
    assert.deepEqual(voiceComposerDecision({ cliType: 'claude', screen: CLAUDE_NBSP_EMPTY }), { ok: true });
    assert.deepEqual(voiceComposerDecision({ cliType: 'codex', screen: CODEX_EMPTY }), { ok: true });
    assert.equal(voiceComposerDecision({ cliType: 'codex', screen: codexFilled('existing draft') }).ok, false);
    assert.equal(voiceComposerDecision({ cliType: 'claude', screen: claudeFilled('existing draft') }).ok, false);
    assert.equal(voiceComposerDecision({ cliType: 'claude', screen: claudeNbspFilled('existing draft') }).ok, false);
  });

  it('does not accept quoted prompt markers, approval menus, dialogs, or busy output', () => {
    const quoted = [
      '• The docs show this example:',
      '  ────────────',
      '  › Ask Codex to do anything',
      '  gpt-6-astra xhigh · /tmp/project',
    ].join('\n');
    assert.equal(voiceComposerDecision({ cliType: 'codex', screen: quoted }).ok, false);

    const approval = [
      'Would you like to run the following command?',
      '› 1. Yes (y)',
      '  2. No',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.match(voiceComposerDecision({ cliType: 'codex', screen: approval }).error, /dialog|approval/i);

    const busy = `${CODEX_EMPTY}\n• Working (12s · esc to interrupt)`;
    assert.match(voiceComposerDecision({ cliType: 'codex', screen: busy }).error, /busy/i);
    assert.equal(voiceComposerDecision({ cliType: 'claude', screen: 'plain shell$' }).ok, false);
  });

  it('requires the post-paste composer to contain exactly the intended draft', () => {
    assert.deepEqual(voiceComposerDecision({ cliType: 'codex', screen: codexFilled('hello'), expectedText: 'hello' }), { ok: true });
    assert.equal(voiceComposerDecision({ cliType: 'codex', screen: codexFilled('hello!'), expectedText: 'hello' }).ok, false);
    assert.deepEqual(voiceComposerDecision({ cliType: 'claude', screen: claudeFilled('hello'), expectedText: 'hello' }), { ok: true });
    assert.deepEqual(voiceComposerDecision({ cliType: 'claude', screen: claudeNbspFilled('hello'), expectedText: 'hello' }), { ok: true });
    const long = 'a long dictated line '.repeat(20).trim();
    assert.deepEqual(voiceComposerDecision({
      cliType: 'codex',
      screen: codexFilled(long).replace(long, `${long}      `),
      expectedText: long,
    }), { ok: true }, 'capture-pane -J joined text may retain viewport padding');
  });

  it('rejects ASCII control input before inspection', () => {
    for (const text of ['line one\nline two', 'tab\ttext']) {
      assert.throws(
        () => validateVoiceRequest({ text, cliType: 'claude', expectedTmuxTarget: 'voice-a' }),
        /Dictated messages must fit on one line/,
      );
    }
    for (const text of ['escape\x1btext', 'delete\x7ftext']) {
      assert.throws(
        () => validateVoiceRequest({ text, cliType: 'claude', expectedTmuxTarget: 'voice-a' }),
        /ASCII control characters/,
      );
    }
  });
});

describe('guarded POST /api/sessions/:id/input delivery', () => {
  let app;
  let inspectImpl;
  let inspections;
  let writes;
  let submits;
  let typed;
  let writeImpl;
  let submitImpl;

  before(async () => {
    app = await buildServer({
      logger: false,
      reconcileLocal: false,
      voiceInputDelayMs: 0,
      voiceInspector: async args => {
        inspections.push(args);
        return inspectImpl(args);
      },
      voiceSender: {
        write: async args => { writes.push(args); await writeImpl(args); },
        submit: async args => { submits.push(args); await submitImpl(args); },
      },
      inputSender: async (_session, target, text) => { typed.push({ target, text }); },
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    inspections = [];
    writes = [];
    submits = [];
    typed = [];
    inspectImpl = () => snapshot();
    writeImpl = async () => {};
    submitImpl = async () => {};
  });

  async function seed(id, { cliType = 'claude', target = `${id}-tmux`, status = 'active' } = {}) {
    await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: { event: 'SessionStart', session_id: id, cwd: '/tmp/voice', cli_type: cliType, tmux_session: 'cctest-none' },
    });
    db.updateSession(id, { tmux_target: target });
    db.updateStatus(id, status);
    return { id, target };
  }

  function send({ id, target, text = 'hello from voice' }) {
    return app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/input`,
      payload: { text, source: 'voice', expectedTmuxTarget: target },
    });
  }

  it('advertises the server guard capability', async () => {
    const info = await app.inject({ method: 'GET', url: '/api/info' });
    assert.equal(info.statusCode, 200);
    assert.equal(info.json().voiceInputGuard, true);
  });

  it('revalidates one exact binding before paste and before Enter', async () => {
    const { id, target } = await seed('voice-success');
    let call = 0;
    inspectImpl = args => {
      assert.equal(args.target, `=${target}:`);
      call += 1;
      return snapshot({ screen: call < 3 ? CLAUDE_EMPTY : claudeFilled('hello from voice') });
    };

    const response = await send({ id, target });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(inspections.length, 3);
    assert.deepEqual(writes, [{ paneId: '%41', cliType: 'claude', text: 'hello from voice' }]);
    assert.deepEqual(submits, [{ paneId: '%41' }]);
  });

  it('keeps ordinary typed delivery unchanged and never invokes the voice inspector', async () => {
    const { id, target } = await seed('voice-typed', { cliType: 'gemini' });
    const response = await app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/input`,
      payload: { text: 'ordinary typed message' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(typed, [{ target: `=${target}:`, text: 'ordinary typed message' }]);
    assert.equal(inspections.length, 0);
  });

  it('rejects changed targets, unsupported CLIs, blocked states, and control input with zero sends', async () => {
    const changed = await seed('voice-changed');
    assert.equal((await send({ id: changed.id, target: 'old-target' })).statusCode, 409);

    const unsupported = await seed('voice-unsupported', { cliType: 'gemini' });
    assert.equal((await send(unsupported)).statusCode, 409);

    for (const status of ['waiting_permission', 'starting']) {
      const blocked = await seed(`voice-${status}`, { status });
      assert.equal((await send(blocked)).statusCode, 409);
    }
    const paused = await seed('voice-paused', { status: 'paused' });
    assert.equal((await send(paused)).statusCode, 409);
    const stopped = await seed('voice-stopped', { status: 'stopped' });
    assert.equal((await send(stopped)).statusCode, 400);

    const control = await seed('voice-control');
    assert.equal((await send({ ...control, text: 'two\nlines' })).statusCode, 400);
    assert.equal(inspections.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(submits.length, 0);
  });

  it('rejects failed inspection, busy or nonempty composers, and binding changes with zero sends', async () => {
    const failed = await seed('voice-inspection-failed');
    inspectImpl = () => { throw new Error('tmux unavailable'); };
    assert.equal((await send(failed)).statusCode, 409);

    const busy = await seed('voice-busy');
    inspectImpl = () => snapshot({ screen: `${CLAUDE_EMPTY}\n  esc to interrupt` });
    assert.equal((await send(busy)).statusCode, 409);

    const nonempty = await seed('voice-nonempty');
    inspectImpl = () => snapshot({ screen: claudeFilled('already here') });
    assert.equal((await send(nonempty)).statusCode, 409);

    const dialog = await seed('voice-dialog');
    inspectImpl = () => snapshot({
      screen: 'Would you like to run this command?\n❯ 1. Yes\n  2. No\nPress enter to confirm or esc to cancel',
    });
    assert.equal((await send(dialog)).statusCode, 409);

    const changed = await seed('voice-process-changed');
    let call = 0;
    inspectImpl = () => snapshot({ agentPid: call++ === 0 ? 900 : 901 });
    assert.equal((await send(changed)).statusCode, 409);

    assert.equal(writes.length, 0);
    assert.equal(submits.length, 0);
  });

  it('does not press Enter when session state changes after the paste', async () => {
    const { id, target } = await seed('voice-state-race');
    inspectImpl = () => snapshot();
    writeImpl = async () => {
      db.updateStatus(id, 'waiting_permission');
    };

    const response = await send({ id, target });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().pasted, true);
    assert.equal(writes.length, 1);
    assert.equal(submits.length, 0);
  });

  it('does not press Enter when the post-paste composer or process binding changes', async () => {
    const first = await seed('voice-composer-race');
    let call = 0;
    inspectImpl = () => snapshot({ screen: call++ < 2 ? CLAUDE_EMPTY : claudeFilled('different text') });
    let response = await send(first);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(writes.length, 1);
    assert.equal(submits.length, 0);

    writes = [];
    submits = [];
    const second = await seed('voice-binding-race');
    call = 0;
    inspectImpl = () => snapshot({
      agentStartTime: call < 2 ? '12345' : '99999',
      screen: call++ < 2 ? CLAUDE_EMPTY : claudeFilled('hello from voice'),
    });
    response = await send(second);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(writes.length, 1);
    assert.equal(submits.length, 0);
  });

  it('reports an uncertain outcome without retrying when the Enter attempt fails', async () => {
    const current = await seed('voice-submit-uncertain');
    let call = 0;
    inspectImpl = () => snapshot({ screen: call++ < 2 ? CLAUDE_EMPTY : claudeFilled('hello from voice') });
    submitImpl = async () => { throw new Error('tmux timed out'); };

    const response = await send(current);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().pasted, true);
    assert.equal(response.json().submissionUncertain, true);
    assert.match(response.json().error, /uncertain.*check the session/i);
    assert.equal(writes.length, 1);
    assert.equal(submits.length, 1, 'Enter is attempted exactly once');
  });

  it('rejects an explicit unknown source instead of bypassing voice guards', async () => {
    const current = await seed('voice-source-typo');
    const response = await app.inject({
      method: 'POST',
      url: `/api/sessions/${current.id}/input`,
      payload: { text: 'hello', source: 'speech', expectedTmuxTarget: current.target },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(inspections.length, 0);
    assert.equal(typed.length, 0);
  });

  it('locks overlapping voice sends to the same target', async () => {
    const { id, target } = await seed('voice-overlap');
    let release;
    let entered;
    const reached = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let call = 0;
    inspectImpl = async () => {
      call += 1;
      if (call === 1) {
        entered();
        await blocked;
      }
      return snapshot({ screen: call < 3 ? CLAUDE_EMPTY : claudeFilled('hello from voice') });
    };

    const first = send({ id, target });
    await reached;
    const overlapping = await send({ id, target });
    assert.equal(overlapping.statusCode, 409, overlapping.body);
    assert.match(overlapping.json().error, /already being delivered/i);
    assert.equal(writes.length, 0);
    assert.equal(submits.length, 0);

    release();
    const completed = await first;
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(writes.length, 1);
    assert.equal(submits.length, 1);
  });
});
