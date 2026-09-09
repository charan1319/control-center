import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { windowLabel, parseClaudeUsage, parseCodexRateLimits, readCodexLimits, readClaudeLimits } =
  await import('../limits.js');

// The two CLIs report plan usage in completely different ways. Codex records it
// in its own rollout; Claude publishes nothing locally beyond the moment a
// limit is hit, so its percentages come from the endpoint its /usage view uses.
// Payload shapes below are copied from real files and a real response.

describe('windowLabel', () => {
  it('names the windows the way a person would', () => {
    assert.equal(windowLabel(300), '5h');       // Codex session window
    assert.equal(windowLabel(10080), 'weekly'); // Codex weekly window
    assert.equal(windowLabel(1440), 'daily');
    assert.equal(windowLabel(60), '60 min');
    assert.equal(windowLabel(4320), '3d');
  });

  it('says nothing about a window it cannot read', () => {
    assert.equal(windowLabel(0), null);
    assert.equal(windowLabel(undefined), null);
  });
});

describe('parseClaudeUsage', () => {
  // Trimmed from the real response.
  const body = {
    five_hour: { utilization: 22.0, resets_at: '2026-09-09T05:19:59Z' },
    seven_day: { utilization: 23.0, resets_at: '2026-09-15T08:59:59Z' },
    limits: [
      { kind: 'session', group: 'session', percent: 22, severity: 'normal', resets_at: '2026-09-09T05:19:59Z', scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 23, severity: 'normal', resets_at: '2026-09-15T08:59:59Z', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 18, severity: 'normal', resets_at: '2026-09-15T08:59:59Z', scope: { model: { display_name: 'Fable' } } },
    ],
  };

  it('reads the session and weekly windows', () => {
    const out = parseClaudeUsage(body);
    assert.equal(out.length, 3);
    assert.deepEqual(out[0], {
      kind: 'session', group: 'session', label: 'session', percent: 22,
      severity: 'normal', resetsAt: '2026-09-09T05:19:59Z', scope: null,
    });
    assert.equal(out[1].label, 'weekly');
  });

  it('names a per-model window after the model', () => {
    assert.equal(parseClaudeUsage(body)[2].label, 'weekly · Fable');
    assert.equal(parseClaudeUsage(body)[2].scope, 'Fable');
  });

  // The endpoint is undocumented; if `limits` ever goes away the older pair is
  // still there, and dropping to it beats showing nothing.
  it('falls back to five_hour/seven_day when the limits array is gone', () => {
    const out = parseClaudeUsage({ five_hour: body.five_hour, seven_day: body.seven_day });
    assert.deepEqual(out.map(l => [l.label, l.percent]), [['session', 22], ['weekly', 23]]);
  });

  it('returns nothing rather than guessing when the shape is unrecognisable', () => {
    assert.deepEqual(parseClaudeUsage({}), []);
    assert.deepEqual(parseClaudeUsage(null), []);
    assert.deepEqual(parseClaudeUsage({ limits: [{ kind: 'session' }] }), []); // no percent
  });
});

describe('parseCodexRateLimits', () => {
  it('reads both windows and labels them by length', () => {
    const out = parseCodexRateLimits({
      limit_id: 'codex', limit_name: null,
      primary: { used_percent: 100.0, window_minutes: 10080, resets_at: 1789440167 },
      secondary: { used_percent: 24.0, window_minutes: 300, resets_at: 1788920000 },
    });
    assert.equal(out.length, 2);
    assert.equal(out[0].label, 'weekly');
    assert.equal(out[0].percent, 100);
    assert.equal(out[0].severity, 'exhausted');
    assert.equal(out[0].group, 'weekly');
    assert.equal(out[1].label, '5h');
    assert.equal(out[1].group, 'session');
    assert.equal(out[1].severity, 'normal');
  });

  it('warns before a window is spent', () => {
    const [w] = parseCodexRateLimits({ primary: { used_percent: 85, window_minutes: 300, resets_at: 1 } });
    assert.equal(w.severity, 'warning');
  });

  it('turns the reset stamp into a real time', () => {
    const [w] = parseCodexRateLimits({ primary: { used_percent: 5, window_minutes: 300, resets_at: 1789440167 } });
    assert.equal(w.resetsAt, new Date(1789440167 * 1000).toISOString());
  });

  it('carries the limit name when one is given, since it scopes the window', () => {
    const [w] = parseCodexRateLimits({ limit_name: 'GPT-5.3-Codex-Spark', primary: { used_percent: 0, window_minutes: 300, resets_at: 1 } });
    assert.equal(w.scope, 'GPT-5.3-Codex-Spark');
  });

  it('says nothing for a rollout that reported no limits', () => {
    assert.deepEqual(parseCodexRateLimits(null), []);
    assert.deepEqual(parseCodexRateLimits({ primary: null, secondary: null }), []);
  });
});

describe('readCodexLimits', () => {
  it('takes the newest rollout that actually recorded limits', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-codex-limits-'));
    const day = join(root, '2026', '09', '08');
    mkdirSync(day, { recursive: true });

    const evt = (pct, mins) => JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { model_context_window: 258400 }, rate_limits: { limit_id: 'codex', primary: { used_percent: pct, window_minutes: mins, resets_at: 1789440167 } } },
    });

    // An older rollout, and a newer one that should win.
    writeFileSync(join(day, 'rollout-old.jsonl'), evt(10, 10080) + '\n');
    writeFileSync(join(day, 'rollout-new.jsonl'), evt(77, 10080) + '\n');
    const old = Date.now() - 3600_000;
    // node:test runs ESM here, so utimesSync comes from the top import list.
    utimesSync(join(day, 'rollout-old.jsonl'), old / 1000, old / 1000);

    const out = readCodexLimits({ root });
    assert.equal(out.source, 'rollout');
    assert.equal(out.limits[0].percent, 77, 'the freshest reading must win');
    rmSync(root, { recursive: true, force: true });
  });

  it('prefers the last reading within a rollout, not the first', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-codex-limits-'));
    const day = join(root, '2026', '09', '08');
    mkdirSync(day, { recursive: true });
    const evt = pct => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: 1 } } } });
    writeFileSync(join(day, 'rollout-a.jsonl'), [evt(5), evt(41)].join('\n') + '\n');
    assert.equal(readCodexLimits({ root }).limits[0].percent, 41);
    rmSync(root, { recursive: true, force: true });
  });

  it('reports plainly when nothing recorded any limits', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-codex-limits-'));
    const out = readCodexLimits({ root });
    assert.deepEqual(out.limits, []);
    assert.match(out.error, /no rate-limit data/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('readClaudeLimits when the endpoint misbehaves', () => {
  // It is undocumented, so every failure has to degrade rather than break —
  // and must never surface a token.

  it('reports that sign-in is needed on a 401 rather than refreshing the token', async () => {
    // Refreshing here would race Claude Code, which rotates that token as it
    // runs, and could invalidate the session the user is working in.
    const out = await readClaudeLimits({
      now: Date.now() + 10 * 60_000, // past the cache
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    assert.equal(out.limits.length, 0);
    assert.match(out.error, /sign in again/);
  });

  it('degrades on a server error instead of throwing', async () => {
    const out = await readClaudeLimits({
      now: Date.now() + 20 * 60_000,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    assert.match(out.error, /503/);
  });

  it('degrades when the request never answers', async () => {
    const out = await readClaudeLimits({
      now: Date.now() + 30 * 60_000,
      fetchImpl: async () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; },
    });
    assert.match(out.error, /timed out/);
  });

  it('never leaks the token into what it returns', async () => {
    const out = await readClaudeLimits({
      now: Date.now() + 40 * 60_000,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ limits: [{ kind: 'session', percent: 12, resets_at: null }] }) }),
    });
    const dumped = JSON.stringify(out);
    assert.ok(!/accessToken|Bearer|refreshToken/.test(dumped), dumped.slice(0, 200));
    assert.equal(out.source, 'api');
    assert.equal(out.limits[0].percent, 12);
  });
});
