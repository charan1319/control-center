import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.CC_DB_PATH = join(mkdtempSync(join(tmpdir(), 'cc-notify-')), 'test.sqlite');
process.env.CC_PORT = '0';
const { finishedRunDecision } = await import('../server.js');
const { lastUserPromptTime } = await import('../transcript.js');
const { writeFileSync } = await import('node:fs');
const fixtures = mkdtempSync(join(tmpdir(), 'cc-notify-fx-'));

// SQLite writes datetime('now') as UTC 'YYYY-MM-DD HH:MM:SS'.
const utc = (msAgo, now) => new Date(now - msAgo).toISOString().slice(0, 19).replace('T', ' ');

describe('finished-run notifications: only for work worth walking away from', () => {
  const now = Date.parse('2026-09-08T12:00:00Z');
  const after = 10; // minutes

  it('announces a run that passed the threshold', () => {
    const r = finishedRunDecision({ startedAt: utc(42 * 60_000, now), now, afterMinutes: after });
    assert.equal(r.notify, true);
    assert.equal(r.minutes, 42);
  });

  it('stays silent for ordinary back-and-forth', () => {
    for (const mins of [0, 1, 4, 9]) {
      const r = finishedRunDecision({ startedAt: utc(mins * 60_000, now), now, afterMinutes: after });
      assert.equal(r.notify, false, `${mins} minutes should not notify`);
    }
  });

  it('fires exactly at the threshold, not before', () => {
    assert.equal(finishedRunDecision({ startedAt: utc(9 * 60_000 + 59_000, now), now, afterMinutes: after }).notify, false);
    assert.equal(finishedRunDecision({ startedAt: utc(10 * 60_000, now), now, afterMinutes: after }).notify, true);
  });

  it('is switched off entirely by a threshold of 0', () => {
    const r = finishedRunDecision({ startedAt: utc(5 * 60 * 60_000, now), now, afterMinutes: 0 });
    assert.equal(r.notify, false);
  });

  it('accepts an epoch (the Codex pane timer) as well as a stored timestamp', () => {
    const r = finishedRunDecision({ startedAt: now - 90 * 60_000, now, afterMinutes: after });
    assert.equal(r.notify, true);
    assert.equal(r.minutes, 90);
  });

  it('says nothing when the start time is missing, unparseable or in the future', () => {
    for (const bad of [null, undefined, '', 'not a date', {}, now + 60_000]) {
      assert.equal(finishedRunDecision({ startedAt: bad, now, afterMinutes: after }).notify, false, `${String(bad)}`);
    }
  });

  it('reads a stored timestamp as UTC, not local time', () => {
    // Misreading it as local would shift the duration by the machine's offset
    // and either spam or silence every notification.
    const r = finishedRunDecision({ startedAt: '2026-09-08 11:00:00', now, afterMinutes: after });
    assert.equal(r.minutes, 60);
  });
});

describe('the notification threshold config', () => {
  it('defaults to 10 minutes and rejects nonsense', async () => {
    const { execFileSync } = await import('node:child_process');
    const read = (env) => execFileSync(process.execPath,
      ['--input-type=module', '-e', 'const c=(await import("./config.js")).default; process.stdout.write(String(c.notifyAfterMinutes));'],
      { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, ...env }, encoding: 'utf8' });
    const { CC_NOTIFY_AFTER_MINUTES, ...clean } = process.env; // eslint-disable-line no-unused-vars
    assert.equal(execFileSync(process.execPath,
      ['--input-type=module', '-e', 'const c=(await import("./config.js")).default; process.stdout.write(String(c.notifyAfterMinutes));'],
      { cwd: new URL('..', import.meta.url).pathname, env: clean, encoding: 'utf8' }), '10');
    assert.equal(read({ CC_NOTIFY_AFTER_MINUTES: '30' }), '30');
    assert.equal(read({ CC_NOTIFY_AFTER_MINUTES: '0' }), '0');   // off
    assert.equal(read({ CC_NOTIFY_AFTER_MINUTES: 'soon' }), '10');
    assert.equal(read({ CC_NOTIFY_AFTER_MINUTES: '-5' }), '10');
  });
});

describe('measuring the turn, not the gap between turns', () => {
  // A session that sat idle for hours and then answered a quick question must
  // not be announced as a long run: the clock starts at the prompt.
  it('reads the start from the last user prompt in the transcript', () => {
    const f = join(fixtures, 'turn.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'the long job' }, timestamp: '2026-09-08T06:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'working' }] }, timestamp: '2026-09-08T06:05:00Z' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'a quick follow-up' }, timestamp: '2026-09-08T11:59:30Z' }),
      JSON.stringify({ type: 'assistant', message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'done' }] }, timestamp: '2026-09-08T11:59:50Z' }),
    ].join('\n') + '\n');

    const started = lastUserPromptTime(f);
    assert.equal(started, '2026-09-08T11:59:30Z');
    const now = Date.parse('2026-09-08T12:00:00Z');
    assert.equal(finishedRunDecision({ startedAt: started, now, afterMinutes: 10 }).notify, false,
      'a 30-second answer after hours idle must stay silent');
  });

  it('still announces the genuinely long turn', () => {
    const f = join(fixtures, 'long.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'refactor everything' }, timestamp: '2026-09-08T10:30:00Z' }),
      JSON.stringify({ type: 'assistant', message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'done' }] }, timestamp: '2026-09-08T11:58:00Z' }),
    ].join('\n') + '\n');
    const now = Date.parse('2026-09-08T12:00:00Z');
    const r = finishedRunDecision({ startedAt: lastUserPromptTime(f), now, afterMinutes: 10 });
    assert.equal(r.notify, true);
    assert.equal(r.minutes, 90);
  });

  it('ignores system-injected text, which is not a prompt', () => {
    const f = join(fixtures, 'injected.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'the real prompt' }, timestamp: '2026-09-08T10:00:00Z' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' }, timestamp: '2026-09-08T11:59:00Z' }),
    ].join('\n') + '\n');
    assert.equal(lastUserPromptTime(f), '2026-09-08T10:00:00Z');
  });
});

describe('finding the prompt in a real-sized transcript', () => {
  it('widens past the tool traffic that buries it', () => {
    // Measured on two live transcripts: 128KB of tail held no user message at
    // all, so a fixed window reported "no prompt" and the caller fell back to
    // measuring idle time. Pad past that with tool output.
    const f = join(fixtures, 'buried.jsonl');
    const filler = 'y'.repeat(4096);
    const lines = [JSON.stringify({ type: 'user', message: { role: 'user', content: 'the prompt' }, timestamp: '2026-09-08T10:00:00Z' })];
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: 'assistant', message: { id: 'm' + i, role: 'assistant', content: [{ type: 'tool_use', id: 't' + i, name: 'Bash', input: { command: filler } }] }, timestamp: '2026-09-08T10:0' + (i % 10) + ':00Z' }));
    }
    writeFileSync(f, lines.join('\n') + '\n');
    assert.equal(lastUserPromptTime(f), '2026-09-08T10:00:00Z');
  });

  it('returns null when the transcript genuinely has no prompt', () => {
    const f = join(fixtures, 'noprompt.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'assistant', message: { id: 'x', role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, timestamp: '2026-09-08T10:00:00Z' }) + '\n');
    assert.equal(lastUserPromptTime(f), null);
  });
});
