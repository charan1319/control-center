import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-usage-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.CC_PRICING_REFRESH = 'false'; // no network; bundled fallback prices
const { buildServer } = await import('../server.js');
const { sumTranscriptUsage, sumTranscriptTokens, readClaudeUsageDelta, readCodexUsageAbsolute, readContextUsage, readClaudeCostState, sumBuckets, readCodexModel } = await import('../transcript.js');

// A Claude transcript: usage is per-assistant-message and disjoint.
const claudeT = join(tmpDir, 'claude.jsonl');
writeFileSync(claudeT, [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: '2026-09-01T00:00:00Z' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 50 } }, timestamp: '2026-09-01T00:00:01Z' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_2', role: 'assistant', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 80 } }, timestamp: '2026-09-01T00:00:02Z' }),
].join('\n') + '\n');

// Real Claude Code transcripts write one line PER CONTENT BLOCK of a response
// (text, tool_use, thinking), each repeating the same message.id and the same
// usage block. Those lines must be counted once.
const dupUsage = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 40 };
const dupT = join(tmpDir, 'dup.jsonl');
writeFileSync(dupT, [
  JSON.stringify({ type: 'assistant', message: { id: 'msg_A', role: 'assistant', content: [{ type: 'text', text: 'plan' }], usage: dupUsage }, requestId: 'req_A' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_A', role: 'assistant', content: [{ type: 'tool_use', name: 'Read' }], usage: dupUsage }, requestId: 'req_A' }),
  JSON.stringify({ type: 'assistant', message: { id: 'msg_B', role: 'assistant', usage: { input_tokens: 1, output_tokens: 2 } } }),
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

describe('sumTranscriptUsage: Claude content-block lines', () => {
  it('counts a message once although each of its content-block lines repeats the usage', () => {
    const u = sumTranscriptUsage(dupT, 'claude');
    assert.deepEqual(
      { uncachedInput: u.uncachedInput, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, output: u.output },
      { uncachedInput: 11, cacheRead: 300, cacheWrite: 20, output: 42 }
    );
  });
  it('sumTranscriptTokens (session stats) applies the same rule', () => {
    assert.deepEqual(sumTranscriptTokens(dupT), { inputTokens: 331, outputTokens: 42 });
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
  it('keeps the last real total when an out-of-context error emits a zeroed usage block', () => {
    // Seen in a real rollout: the "ran out of room in the context window" error
    // is followed by a token_count whose usage is all zero (total_tokens = the window).
    const f = join(tmpDir, 'codex-err.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 40, total_tokens: 1040 }, model_context_window: 258400 } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 258400 }, model_context_window: 258400 } } }),
    ].join('\n') + '\n');
    const r = readCodexUsageAbsolute(f);
    assert.equal(r.buckets.uncachedInput, 400);
    assert.equal(r.buckets.output, 40);
    assert.equal(sumTranscriptUsage(f, 'codex').output, 40);
  });
});

describe('readClaudeCostState (the CLI\'s own ledger)', () => {
  const f = join(tmpDir, 'ledger.jsonl');
  writeFileSync(f, [
    JSON.stringify({ type: 'assistant', message: { id: 'l1', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } } }),
    JSON.stringify({ type: 'cost-state', sessionId: 'l', totalCostUSD: 3.05, hasUnknownModelCost: true,
      modelUsage: {
        'claude-fable-5-1[1m]': { inputTokens: 2191, outputTokens: 21888, cacheReadInputTokens: 417799, cacheCreationInputTokens: 91483, costUSD: 3.0504 },
        'claude-haiku-4-5-20251001': { inputTokens: 1874, outputTokens: 27, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002 },
      } }),
  ].join('\n') + '\n');

  it('reads the total and the per-model breakdown from the last line', () => {
    const l = readClaudeCostState(f);
    assert.equal(l.costUsd, 3.05);
    assert.equal(Object.keys(l.byModel).length, 2);
    assert.equal(l.byModel['claude-fable-5-1[1m]'].cacheWrite1h, 91483);
  });

  it('is used verbatim, and counts as priced when every model carries a cost', async () => {
    const app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-ledger', cwd: '/tmp/l', transcript_path: f, tmux_session: 'cctest-none', model: 'claude-fable-5-1' } });
    const j = (await app.inject({ method: 'GET', url: '/api/sessions/u-ledger/usage' })).json();
    assert.equal(j.source, 'ledger');
    assert.equal(j.costUsd, 3.05);
    // The CLI set hasUnknownModelCost, but it priced every model, so flagging
    // this as unpriced would contradict the figure shown next to it.
    assert.equal(j.priced, true);
    await app.close();
  });
});

describe('readCodexModel', () => {
  it('reads the model from the rollout when the session row has none', () => {
    const f = join(tmpDir, 'codex-model.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 'x', cwd: '/tmp', context_window: 258400 } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra', cwd: '/tmp' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } } } }),
    ].join('\n') + '\n');
    assert.equal(readCodexModel(f), 'gpt-6-astra');
    assert.equal(readCodexModel(join(tmpDir, 'nope.jsonl')), null);
  });

  it('prices such a session instead of leaving it at zero', async () => {
    const f = join(tmpDir, 'codex-unnamed.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5-codex' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100000, cached_input_tokens: 40000, output_tokens: 5000 } } } }),
    ].join('\n') + '\n');
    const app = await buildServer({ logger: false });
    await app.ready();
    // SessionStart with no model at all, the way these rows were created.
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-codex-nomodel', cwd: '/tmp/e', transcript_path: f, tmux_session: 'cctest-none', cli_type: 'codex' } });
    const j = (await app.inject({ method: 'GET', url: '/api/sessions/u-codex-nomodel/usage' })).json();
    assert.equal(j.priced, true, 'should be priced from the model named in the rollout');
    assert.equal(j.model, 'gpt-5-codex');
    assert.ok(j.costUsd > 0);
    await app.close();
  });
});

describe('readContextUsage (context meter)', () => {
  it('ignores Claude Code synthetic error lines, which carry an all-zero usage block', () => {
    const f = join(tmpDir, 'ctx.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 10 } } }),
      JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { id: 'm2', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit" }], usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } }),
    ].join('\n') + '\n');
    const c = readContextUsage(f, 'claude-sonnet-4-6');
    assert.equal(c.used, 5100);
    assert.equal(c.contextWindow, 1_000_000);
  });

  it('assumes the full 1M window for any Claude model', () => {
    // The "[1m]" marker that distinguishes a 200k session never reaches us, and
    // every session here runs the full window, so it is assumed rather than
    // guessed per model.
    const f = join(tmpDir, 'ctx2.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n');
    assert.equal(readContextUsage(f, 'claude-opus-4-8').contextWindow, 1_000_000);
    assert.equal(readContextUsage(f, 'some-unreleased-model').contextWindow, 1_000_000);
    assert.equal(readContextUsage(f, null).contextWindow, null);
  });

  it('still uses the window Codex reports for itself', () => {
    const f = join(tmpDir, 'ctx-codex.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 24522, output_tokens: 10 }, model_context_window: 258400 } } }) + '\n');
    const c = readContextUsage(f, 'gpt-6-astra');
    assert.equal(c.contextWindow, 258400);
    assert.equal(c.used, 24522);
  });
});

describe('incremental Claude reads (readClaudeUsageDelta)', () => {
  it('reads only the appended bytes and advances the offset to the last newline', () => {
    const f = join(tmpDir, 'grow.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 3 } } }) + '\n');
    const first = readClaudeUsageDelta(f, 0);
    assert.equal(sumBuckets(first.byModel).uncachedInput, 5);
    assert.equal(sumBuckets(first.byModel).output, 3);
    assert.equal(first.offset, first.size); // consumed up to the trailing newline

    // Append a second line; reading from the stored offset sees only the new one.
    appendFileSync(f, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 7, cache_read_input_tokens: 0, output_tokens: 2 } } }) + '\n');
    const second = readClaudeUsageDelta(f, first.offset);
    assert.equal(sumBuckets(second.byModel).uncachedInput, 7);
    assert.equal(sumBuckets(second.byModel).output, 2);
    assert.equal(second.offset, second.size);
  });

  it('does not double-count a message whose content-block lines straddle two reads', () => {
    const f = join(tmpDir, 'straddle.jsonl');
    const usage = { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 3 };
    writeFileSync(f, JSON.stringify({ type: 'assistant', message: { id: 'msg_S', usage } }) + '\n');
    const first = readClaudeUsageDelta(f, 0);
    assert.equal(sumBuckets(first.byModel).output, 3);
    assert.deepEqual(first.last, { id: 'msg_S', output: 3 });
    // The message's second content block is written later, then a new message.
    appendFileSync(f,
      JSON.stringify({ type: 'assistant', message: { id: 'msg_S', usage } }) + '\n' +
      JSON.stringify({ type: 'assistant', message: { id: 'msg_T', usage: { input_tokens: 1, output_tokens: 7 } } }) + '\n');
    const second = readClaudeUsageDelta(f, first.offset, first.last);
    assert.equal(sumBuckets(second.byModel).output, 7); // msg_S not counted again
    assert.equal(sumBuckets(second.byModel).uncachedInput, 1);
    assert.deepEqual(second.last, { id: 'msg_T', output: 7 });
  });

  it('does not consume a half-written final line', () => {
    const f = join(tmpDir, 'partial.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { output_tokens: 1 } } }) + '\n' + '{"type":"assistant","message":{"usage":{"output_tokens":9');
    const r = readClaudeUsageDelta(f, 0);
    assert.equal(sumBuckets(r.byModel).output, 1); // only the complete line counted
    assert.ok(r.offset < r.size); // the partial line is left for next time
  });
});

describe('incremental Codex reads (readCodexUsageAbsolute)', () => {
  it('returns the last cumulative total from the tail', () => {
    const r = readCodexUsageAbsolute(codexT);
    assert.equal(r.buckets.uncachedInput, 1000);
    assert.equal(r.buckets.cacheRead, 4000);
    assert.equal(r.buckets.output, 120);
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
    // A session whose transcript has the real per-content-block duplicate lines.
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'u-dup', cwd: '/tmp/d', transcript_path: dupT, tmux_session: 'cctest-none', model: 'claude-sonnet-4-6' } });
  });

  it('prices a message once across its content-block lines, also when they straddle two reads', async () => {
    const first = (await app.inject({ method: 'GET', url: '/api/sessions/u-dup/usage' })).json();
    assert.equal(first.tokens.output, 42);
    assert.equal(first.tokens.cacheRead, 300);
    // msg_B gains a second content-block line (same usage) and msg_C follows.
    appendFileSync(dupT,
      JSON.stringify({ type: 'assistant', message: { id: 'msg_B', role: 'assistant', usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n' +
      JSON.stringify({ type: 'assistant', message: { id: 'msg_C', role: 'assistant', usage: { input_tokens: 4, output_tokens: 8 } } }) + '\n');
    const second = (await app.inject({ method: 'GET', url: '/api/sessions/u-dup/usage' })).json();
    assert.equal(second.tokens.output, 50); // 42 + 8, msg_B not counted again
    assert.equal(second.tokens.uncachedInput, 15); // 11 + 4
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
    // Every bucket must be a real number: a column missing from the totals query
    // makes the sum NaN, which serialises as null and empties the panel.
    for (const [k, v] of Object.entries(j.totals.tokens)) {
      assert.equal(typeof v, 'number', `totals.tokens.${k} should be a number, got ${v}`);
    }
    const { uncachedInput, cacheRead, cacheWrite, output, total } = j.totals.tokens;
    assert.equal(total, uncachedInput + cacheRead + cacheWrite + output);
    assert.ok(total > 0);
    assert.equal(j.totals.unpricedSessions, 1); // the imaginary-model session
    assert.ok(j.byModel.some(m => m.model === 'claude-sonnet-4-6' && m.priced));
    assert.ok(j.byModel.some(m => m.model === 'gpt-5-codex'));
    assert.ok(j.topSessions.length >= 2);
    assert.ok(j.pricing.modelCount >= 10);
  });

  it('re-pricing a session with an appended transcript accumulates rather than re-reads from zero', async () => {
    // First read prices the two existing assistant lines.
    const before = (await app.inject({ method: 'GET', url: '/api/sessions/u-claude/usage' })).json();
    assert.equal(before.tokens.output, 130);
    // Append a new assistant turn; the next read must ADD it, not double-count.
    appendFileSync(claudeT, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 } } }) + '\n');
    const after = (await app.inject({ method: 'GET', url: '/api/sessions/u-claude/usage' })).json();
    assert.equal(after.tokens.output, 150); // 130 + 20, not 300
    assert.equal(after.tokens.uncachedInput, 111); // 110 + 1
  });
});
