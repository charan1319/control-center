import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-usage-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.CC_PRICING_REFRESH = 'false'; // no network; bundled fallback prices
const { buildServer } = await import('../server.js');
const { sumTranscriptUsage } = await import('../transcript.js');

// A Claude transcript: usage is per-assistant-message and disjoint.
const claudeT = join(tmpDir, 'claude.jsonl');
writeFileSync(claudeT, [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-09-01T00:00:00Z' }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 50 } }, timestamp: '2026-09-01T00:00:01Z' }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 80 } }, timestamp: '2026-09-01T00:00:02Z' }),
].join('\n') + '\n');

// A Codex rollout: token_count events carry a CUMULATIVE total_token_usage
// where input_tokens INCLUDES cached_input_tokens.
const codexT = join(tmpDir, 'codex.jsonl');
writeFileSync(codexT, [
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: 1040 } } } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 30, total_tokens: 5120 } } } }),
].join('\n') + '\n');

describe('sumTranscriptUsage: Claude', () => {
  it('sums disjoint buckets across assistant messages', () => {
    const u = sumTranscriptUsage(claudeT, 'claude');
    assert.deepEqual(
      { uncachedInput: u.uncachedInput, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output },
      { uncachedInput: 110, cacheRead: 2500, cacheWrite: 200, output: 130 }
    );
  });
});

describe('sumTranscriptUsage: Codex', () => {
  it('takes the last cumulative total and separates cached from fresh input', () => {
    const u = sumTranscriptUsage(codexT, 'codex');
    // last event: input 5000 incl 4000 cached -> fresh 1000
    assert.equal(u.uncachedInput, 1000);
    assert.equal(u.cacheRead, 4000);
    assert.equal(u.cacheWrite, 0);
    assert.equal(u.output, 120);
  });
});

describe('usage API', () => {
  let app;
  before(async () => {
    app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-claude', cwd: '/tmp/a', transcript_path: claudeT, tmux_session: 'cctest-none', model: 'claude-sonnet-4-6' } });
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-codex', cwd: '/tmp/b', transcript_path: codexT, tmux_session: 'cctest-none', model: 'gpt-5-codex', cli_type: 'codex' } });
    // A session on a model with no bundled price.
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-unknown', cwd: '/tmp/c', transcript_path: claudeT, tmux_session: 'cctest-none', model: 'imaginary-model-9000' } });
  });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  it('GET /api/sessions/:id/usage prices a Claude session per bucket', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/u-claude/usage' });
    assert.equal(res.statusCode, 200);
    const j = res.json();
    assert.equal(j.priced, true);
    assert.equal(j.tokens.cacheRead, 2500);
    assert.equal(j.tokens.total, 110 + 2500 + 200 + 130);
    assert.ok(j.costUsd > 0);
  });

  it('marks an unknown-model session unpriced instead of guessing', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/u-unknown/usage' });
    const j = res.json();
    assert.equal(j.priced, false);
    assert.equal(j.costUsd, 0);
    assert.ok(j.tokens.total > 0); // tokens still counted
  });

  it('GET /api/sessions/:id/usage 404s for a missing session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/nope/usage' });
    assert.equal(res.statusCode, 404);
  });

  it('GET /api/usage aggregates totals, by-day, by-model and top sessions', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/usage?days=0' });
    assert.equal(res.statusCode, 200);
    const j = res.json();
    assert.ok(j.totals.costUsd > 0);
    assert.equal(j.totals.unpricedSessions, 1); // the imaginary-model session
    assert.ok(j.byModel.some(m => m.model === 'claude-sonnet-4-6' && m.priced));
    assert.ok(j.byModel.some(m => m.model === 'gpt-5-codex'));
    assert.ok(j.topSessions.length >= 2);
    assert.ok(j.pricing.modelCount >= 10);
  });
});
