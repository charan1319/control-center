import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-compact-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer, codexCompactDecision, codexPaneState, codexComposerText, codexStuckCommandDecision } = await import('../server.js');

describe('claude auto-compact window (config)', () => {
  // config.js reads the environment once at import, so each case needs its own process.
  const windowFor = (env) => execFileSync(process.execPath,
    ['--input-type=module', '-e', 'const c=(await import("./config.js")).default; process.stdout.write(String(c.claudeAutocompact));'],
    { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, ...env }, encoding: 'utf8' });

  it('defaults to 500k, half of the 1M window', () => {
    const { CC_CLAUDE_AUTOCOMPACT, ...rest } = process.env; // eslint-disable-line no-unused-vars
    assert.equal(execFileSync(process.execPath,
      ['--input-type=module', '-e', 'const c=(await import("./config.js")).default; process.stdout.write(String(c.claudeAutocompact));'],
      { cwd: new URL('..', import.meta.url).pathname, env: rest, encoding: 'utf8' }), '500000');
  });

  it('accepts the shorthand Claude Code documents, and rejects out-of-range values', () => {
    assert.equal(windowFor({ CC_CLAUDE_AUTOCOMPACT: '500k' }), '500000');
    assert.equal(windowFor({ CC_CLAUDE_AUTOCOMPACT: '1M' }), '1000000');
    assert.equal(windowFor({ CC_CLAUDE_AUTOCOMPACT: 'auto' }), 'auto');
    assert.equal(windowFor({ CC_CLAUDE_AUTOCOMPACT: '99k' }), 'auto');
    assert.equal(windowFor({ CC_CLAUDE_AUTOCOMPACT: '2M' }), 'auto');
  });
});

describe('codexCompactDecision', () => {
  const base = { pct: 80, threshold: 75, idle: true, busy: false, hasPrompt: false, armed: true };
  it('fires when over the threshold, idle, armed, and no prompt', () => {
    assert.deepEqual(codexCompactDecision(base), { compact: true, armed: false });
  });
  it('is disabled when threshold is 0/absent', () => {
    assert.equal(codexCompactDecision({ ...base, threshold: 0 }).compact, false);
    assert.equal(codexCompactDecision({ ...base, threshold: undefined }).compact, false);
  });
  it('waits while a turn is running', () => {
    assert.equal(codexCompactDecision({ ...base, idle: false, busy: true }).compact, false);
  });
  it('does not double-fire until context drops (hysteresis)', () => {
    assert.equal(codexCompactDecision({ ...base, armed: false }).compact, false);
    // still not re-armed just below the threshold...
    assert.equal(codexCompactDecision({ ...base, pct: 72, armed: false }).armed, false);
    // ...but re-armed once it falls well below (e.g. after a compaction)
    assert.equal(codexCompactDecision({ ...base, pct: 64, armed: false }).armed, true);
  });
  it('never fires while an approval prompt is on screen', () => {
    assert.equal(codexCompactDecision({ ...base, hasPrompt: true }).compact, false);
  });
  it('handles unknown context (pct null) safely and does NOT re-arm', () => {
    // A momentary null (no token_count in the tail) must not reset arming, or a
    // stale-high next read would fire a second /compact after a compaction.
    assert.deepEqual(codexCompactDecision({ ...base, pct: null, armed: false }), { compact: false, armed: false });
    assert.equal(codexCompactDecision({ ...base, pct: null, armed: true }).compact, false);
  });
  it('ignores a >100% cumulative-fallback reading without re-arming', () => {
    assert.deepEqual(codexCompactDecision({ ...base, pct: 250, armed: false }), { compact: false, armed: false });
  });
});

describe('codexPaneState', () => {
  // Markers captured from Codex 0.153. Pinning them here surfaces wording drift.
  const IDLE = '────────\n› Ask Codex to do anything\n  gpt-6-astra xhigh · /tmp/x';
  const BUSY = '• Working (12s · esc to interrupt)\n  └ running tool';
  it('detects the idle composer', () => {
    assert.deepEqual(codexPaneState(IDLE), { idle: true, busy: false });
  });
  it('detects a running turn', () => {
    assert.equal(codexPaneState(BUSY).busy, true);
  });
  it('ignores the markers when they appear in agent output rather than the composer', () => {
    // Only the composer block at the bottom describes the session's state.
    const chatter = 'The docs say to press Esc to interrupt a run.\n'.repeat(20)
      + '────────\n› Ask Codex to do anything\n  gpt-6-astra xhigh · /tmp/x\n  ? for shortcuts';
    assert.deepEqual(codexPaneState(chatter), { idle: true, busy: false });
  });

  it('a running turn is never treated as idle-only', () => {
    // Even if both markers appear, busy must win at the decision layer.
    const both = IDLE + '\n' + BUSY;
    const st = codexPaneState(both);
    assert.equal(codexCompactDecision({ pct: 90, threshold: 70, idle: st.idle, busy: st.busy, hasPrompt: false, armed: true }).compact, false);
  });
});

// NOTE: never POST a *valid* /api/sessions/launch here — it spawns a real
// tmux session and CLI. Only the rejection paths are exercised (they return
// before any tmux call); storage is checked directly through the DB.
describe('launch validation for auto-compact', () => {
  let app;
  before(async () => { app = await buildServer({ logger: false }); await app.ready(); });
  after(async () => { await app.close(); });

  it('rejects a Claude autocompact window outside 100k–1M (before launching)', async () => {
    for (const bad of [50000, 2000000, 'lots']) {
      const res = await app.inject({ method: 'POST', url: '/api/sessions/launch', payload: { label: 'x', cli_type: 'claude', autocompact: bad } });
      assert.equal(res.statusCode, 400, `window ${bad} should be rejected`);
    }
  });

  it('rejects a Codex compactAt outside 0–95 (before launching)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/sessions/launch', payload: { label: 'x', cli_type: 'codex', compactAt: 150 } });
    assert.equal(res.statusCode, 400);
  });
});

describe('PATCH compact_threshold', () => {
  let app;
  before(async () => {
    app = await buildServer({ logger: false });
    await app.ready();
    // SessionStart registers a DB row without touching tmux.
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'p1', cwd: '/tmp/p', tmux_session: 'cctest-none', cli_type: 'codex' } });
  });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  it('accepts 0-95, rejects out of range', async () => {
    let r = await app.inject({ method: 'PATCH', url: '/api/sessions/p1', payload: { compact_threshold: 80 } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().compact_threshold, 80);
    r = await app.inject({ method: 'PATCH', url: '/api/sessions/p1', payload: { compact_threshold: 0 } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().compact_threshold, 0); // 0 = explicitly off
    r = await app.inject({ method: 'PATCH', url: '/api/sessions/p1', payload: { compact_threshold: 999 } });
    assert.equal(r.statusCode, 400);
  });
});

// Real captures from two Codex panes where an automatic /compact was typed but
// never submitted: Enter arrived while the TUI was still catching up and landed
// as a newline. The command then sat in the composer, which is worse than it
// looks — with text in it Codex stops showing "Ask Codex to do anything", so
// codexPaneState never reports idle again and auto-compact is dead for good.
const STUCK_WORKING = [
  '• Ran python - <<\'PY\'',
  '  └ (no output)',
  '',
  '• Working (50m 57s • esc to interrupt)',
  '',
  '',
  '› /compact',
  '',
  '',
  '  tab to queue message            26% context left',
].join('\n');

const STUCK_IDLE = [
  '• Completed `/root/planner_browser_extractor`',
  '',
  '',
  '› /compact',
  '',
  '',
  '  gpt-6-astra xhigh · ~/Charan/control-center · Main [default]',
].join('\n');

const CLEAN_IDLE = [
  '• Completed something',
  '',
  '› Ask Codex to do anything',
  '',
  '  gpt-6-astra xhigh · ~/Charan/control-center · Main [default]',
].join('\n');

describe('codexComposerText', () => {
  it('reads a command left sitting in the composer', () => {
    assert.equal(codexComposerText(STUCK_IDLE), '/compact');
    assert.equal(codexComposerText(STUCK_WORKING), '/compact');
  });

  it('reads the placeholder of an empty composer', () => {
    assert.equal(codexComposerText(CLEAN_IDLE), 'Ask Codex to do anything');
  });

  it('returns null when no composer is on screen', () => {
    assert.equal(codexComposerText('• Working\n  building the thing\n'), null);
    assert.equal(codexComposerText(''), null);
  });

  it('ignores a marker scrolled far above the composer', () => {
    const old = ['› an old prompt', ...Array(12).fill('  output line')].join('\n');
    assert.equal(codexComposerText(old), null);
  });
});

describe('codexStuckCommandDecision', () => {
  const base = { composer: '/compact', command: '/compact', busy: false, attempts: 0 };

  it('presses Enter again when the command is still sitting there', () => {
    assert.deepEqual(codexStuckCommandDecision(base), { keys: ['Enter'], attempts: 1 });
    assert.deepEqual(codexStuckCommandDecision({ ...base, attempts: 1 }), { keys: ['Enter'], attempts: 2 });
  });

  // Measured against Codex 0.153.4: Escape and C-u both leave the text sitting
  // in the composer, so the clear has to be home-then-kill-to-end-of-line.
  it('clears with C-a C-k rather than leaving it to prefix the next message', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, attempts: 2 }), { keys: ['C-a', 'C-k'], attempts: 3 });
  });

  it('gives up once it has cleared, instead of hammering the pane', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, attempts: 3 }), { keys: [], attempts: 3 });
  });

  it('waits while a turn is running, since typing is queued then', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, busy: true }), { keys: [], attempts: 0 });
  });

  it('leaves the user\'s own typing alone', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, composer: 'what did you change?' }), { keys: [], attempts: 0 });
    assert.deepEqual(codexStuckCommandDecision({ ...base, composer: 'Ask Codex to do anything' }), { keys: [], attempts: 0 });
    // A half-typed command is not ours either.
    assert.deepEqual(codexStuckCommandDecision({ ...base, composer: '/comp' }), { keys: [], attempts: 0 });
  });

  it('does nothing when there is no composer to read', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, composer: null }), { keys: [], attempts: 0 });
  });

  it('resets the count once the command finally goes', () => {
    assert.deepEqual(codexStuckCommandDecision({ ...base, composer: 'Ask Codex to do anything', attempts: 2 }),
      { keys: [], attempts: 0 });
  });
});

describe('a stuck /compact and the idle signal', () => {
  it('is why recovery must come first: the pane cannot read as idle', () => {
    // The exact reason auto-compact died silently on both live sessions.
    assert.equal(codexPaneState(STUCK_IDLE).idle, false);
    assert.equal(codexPaneState(CLEAN_IDLE).idle, true);
    // And so the decision would refuse to fire, however full the context got.
    assert.equal(codexCompactDecision({
      pct: 95, threshold: 50, idle: false, busy: false, hasPrompt: false, armed: true,
    }).compact, false);
  });
});
