import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ──────────────────────────────────────────────
// Setup: isolated temp database and a synthetic transcript whose entries
// share timestamps in bursts (as Codex writes them)
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-page-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');

const TOTAL = 250;
const transcript = join(tmpDir, 'burst.jsonl');
const lines = [];
for (let i = 0; i < TOTAL; i++) {
  // five consecutive entries share one timestamp
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 5))).toISOString();
  const role = i % 2 === 0 ? 'user' : 'assistant';
  const content = role === 'user' ? `msg ${i}` : [{ type: 'text', text: `msg ${i}` }];
  lines.push(JSON.stringify({ type: role, message: { role, content }, timestamp: ts, uuid: `u${i}` }));
}
writeFileSync(transcript, lines.join('\n') + '\n');

let app;
before(async () => {
  app = await buildServer({ logger: false });
  await app.ready();
  await app.inject({
    method: 'POST', url: '/api/hooks',
    payload: { event: 'SessionStart', session_id: 'page-1', cwd: join(tmpDir, 'nope'), transcript_path: transcript, tmux_session: 'cctest-none' },
  });
});
after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const page = async (qs) => (await app.inject({ method: 'GET', url: `/api/sessions/page-1/transcript?limit=60${qs}` })).json();
const text = (e) => (typeof e.content === 'string' ? e.content : e.content?.[0]?.text) ?? '';

describe('Transcript pagination with shared timestamps', () => {
  it('walks back through the whole file without gaps or duplicates', async () => {
    // Mirrors the client: it keeps everything loaded so far (oldest first) and
    // asks for entries older than the oldest visible timestamp, telling the
    // server how many visible entries already carry that timestamp.
    let res = await page('');
    let loaded = res.entries;
    for (let pages = 1; res.hasMore && pages < 20; pages++) {
      const oldest = loaded.find(e => e.timestamp);
      const skip = loaded.filter(e => e.timestamp === oldest.timestamp).length;
      res = await page(`&before=${encodeURIComponent(oldest.timestamp)}&skip=${skip}`);
      loaded = [...res.entries, ...loaded];
    }
    assert.equal(res.hasMore, false);
    const seen = loaded.map(text);
    assert.equal(new Set(seen).size, seen.length, 'no entry delivered twice');
    assert.equal(seen.length, TOTAL, 'every entry delivered');
    assert.deepEqual(seen, lines.map((_, i) => `msg ${i}`), 'in file order');
  });
});

// A Codex rollout writes enormous tool results — a single record can be
// hundreds of KB. The initial read window is sized in bytes, so a fixed window
// held a couple of tool records and none of the conversation: re-opening a
// Codex session showed almost no history.
describe('Codex transcript: huge tool records must not crowd out the conversation', () => {
  let app;
  const codexFile = join(tmpDir, 'codex-big.jsonl');

  before(async () => {
    const lines = [];
    const big = 'x'.repeat(120 * 1024); // one tool result larger than the old window
    let t = Date.parse('2026-09-01T00:00:00Z');
    const ts = () => new Date(t += 1000).toISOString();
    for (let i = 0; i < 6; i++) {
      lines.push(JSON.stringify({ timestamp: ts(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'user question ' + i }] } }));
      lines.push(JSON.stringify({ timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call', name: 'shell', input: 'run something ' + i } }));
      lines.push(JSON.stringify({ timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call_output', output: big } }));
      lines.push(JSON.stringify({ timestamp: ts(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'assistant reply ' + i }] } }));
    }
    writeFileSync(codexFile, lines.join('\n') + '\n');
    app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'codex-big', cwd: '/tmp/cb', transcript_path: codexFile, tmux_session: 'cctest-none', cli_type: 'codex' } });
  });
  after(async () => { await app.close(); });

  it('returns the conversation, not just the tail tool output', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/codex-big/transcript?limit=100' });
    assert.equal(res.statusCode, 200);
    const entries = res.json().entries;
    const users = entries.filter(e => e.type === 'user');
    const assistants = entries.filter(e => e.type === 'assistant');
    assert.ok(users.length >= 5, `expected the user turns, got ${users.length} of 6 (entries: ${entries.length})`);
    assert.ok(assistants.length >= 5, `expected the assistant turns, got ${assistants.length} of 6`);
  });
});
