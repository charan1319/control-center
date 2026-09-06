import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';

// ──────────────────────────────────────────────
// Setup: isolated temp database, real listener (WebSocket streaming)
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-stream-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');

let app;
let base;

before(async () => {
  app = await buildServer({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const injectHook = (payload) => app.inject({ method: 'POST', url: '/api/hooks', payload });

// Open the dashboard socket and collect every message.
async function openEvents() {
  const ws = new WebSocket(`ws://${base}/ws/events`, { headers: { origin: `http://${base}` } });
  const messages = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const waitFor = async (type, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const m = messages.find(x => x.type === type);
      if (m) return m;
      await sleep(100);
    }
    return null;
  };
  return { ws, messages, waitFor };
}

let n = 0;
const line = (role, content) => JSON.stringify({
  type: role, message: { role, content }, timestamp: new Date().toISOString(), uuid: `u${++n}`,
}) + '\n';

describe('Transcript streaming', () => {
  it('a viewer that subscribed before the transcript file existed is attached once it appears', async () => {
    const sid = 'stream-early';
    const transcript = join(tmpDir, 'early.jsonl');
    await injectHook({ event: 'SessionStart', session_id: sid, cwd: '/tmp/stream', transcript_path: transcript, tmux_session: 'cctest-none' });

    const { ws, waitFor, messages } = await openEvents();
    ws.send(JSON.stringify({ type: 'subscribe_transcript', session_id: sid }));
    await sleep(1500); // the poller ticks, but there is no file to attach to yet
    assert.equal(messages.some(m => m.type === 'transcript_ready'), false);

    writeFileSync(transcript, line('user', 'hello'));
    const ready = await waitFor('transcript_ready', 4000);
    assert.ok(ready, 'transcript_ready should follow the file appearing');
    assert.equal(ready.session_id, sid);

    appendFileSync(transcript, line('assistant', [{ type: 'text', text: 'hi there' }]));
    const update = await waitFor('transcript_update', 5000);
    assert.ok(update, 'transcript_update should stream the appended line');
    assert.equal(update.session_id, sid);
    assert.ok(update.entries.length >= 1);
    ws.close();
  });

  it('unsubscribing while still pending really unsubscribes', async () => {
    const sid = 'stream-unsub';
    await injectHook({ event: 'SessionStart', session_id: sid, cwd: '/tmp/stream2', tmux_session: 'cctest-none' });

    const { ws, waitFor } = await openEvents();
    ws.send(JSON.stringify({ type: 'subscribe_transcript', session_id: sid }));
    await sleep(200);
    ws.send(JSON.stringify({ type: 'unsubscribe_transcript', session_id: sid }));
    await sleep(200);

    const transcript = join(tmpDir, 'unsub.jsonl');
    writeFileSync(transcript, line('user', 'hello'));
    await injectHook({ event: 'SessionStart', session_id: sid, cwd: '/tmp/stream2', transcript_path: transcript, tmux_session: 'cctest-none' });
    assert.equal(await waitFor('transcript_ready', 1500), null);
    ws.close();
  });
});
