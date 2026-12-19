import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';
import Database from 'better-sqlite3';

// ──────────────────────────────────────────────
// Setup: isolated temp database, real listener (WebSocket streaming)
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-stream-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
process.env.CC_CLOUD_OPENCODE_STATE_ROOT = join(tmpDir, 'cloud-opencode');
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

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

  it('refetches OpenCode Chat when SQLite rows are inserted or updated in place', async () => {
    const sid = 'stream-opencode';
    const stateDir = join(tmpDir, 'cloud-opencode', sid);
    db.upsertSession({
      session_id: sid,
      cwd: '/tmp/open-project',
      model: 'opencode/union-alpha',
      transcript: null,
      cli_type: 'opencode-cloud',
    });
    db.setLocalSessionDir(sid, stateDir);

    const { ws, messages } = await openEvents();
    ws.send(JSON.stringify({ type: 'subscribe_transcript', session_id: sid }));
    await sleep(200);
    const initialReadyCount = messages.filter(
      message => message.type === 'transcript_ready' && message.session_id === sid,
    ).length;
    assert.equal(initialReadyCount, 1, 'subscribing should close the initial GET/baseline race');

    const historyDir = join(stateDir, 'data', 'opencode');
    mkdirSync(historyDir, { recursive: true });
    const history = new Database(join(historyDir, 'opencode.db'));
    history.pragma('journal_mode = WAL');
    history.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    const now = Date.now();
    history.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)').run('root', null, '/tmp/open-project', 'Root', null, now, now);
    history.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('assistant', 'root', now + 1, now + 1, JSON.stringify({ role: 'assistant', time: { created: now + 1 } }));
    history.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('text', 'assistant', 'root', now + 2, now + 2, JSON.stringify({ type: 'text', text: 'partial' }));

    const waitForReadyCount = async (count, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (messages.filter(message => message.type === 'transcript_ready' && message.session_id === sid).length >= count) return true;
        await sleep(100);
      }
      return false;
    };
    assert.equal(await waitForReadyCount(initialReadyCount + 1), true, 'database creation should trigger a Chat refetch');

    const second = await openEvents();
    second.ws.send(JSON.stringify({ type: 'subscribe_transcript', session_id: sid }));
    assert.ok(
      await second.waitFor('transcript_ready', 1500),
      'a later subscriber sharing the watcher should also get an authoritative initial refetch',
    );

    history.prepare('UPDATE part SET data = ?, time_updated = ? WHERE id = ?')
      .run(JSON.stringify({ type: 'text', text: 'partial, then completed' }), now + 3, 'text');
    assert.equal(await waitForReadyCount(initialReadyCount + 2), true, 'an in-place WAL update should trigger another refetch');
    history.close();
    second.ws.close();
    ws.close();
  });

  it('refetches Gemini history when a reply changes without growing the file', async () => {
    const sid = 'stream-gemini';
    const transcript = join(tmpDir, 'stream-gemini.json');
    db.upsertSession({ session_id: sid, cwd: tmpDir, cli_type: 'gemini', transcript });
    const snapshot = content => JSON.stringify({ sessionId: sid, messages: [{
      id: 'answer', type: 'gemini', timestamp: '2026-12-10T12:00:00Z', content,
    }] });
    writeFileSync(transcript, snapshot('Draft'));
    const { ws, messages, waitFor } = await openEvents();
    try {
      ws.send(JSON.stringify({ type: 'subscribe_transcript', session_id: sid }));
      assert.ok(await waitFor('transcript_ready', 1500));
      messages.length = 0;
      writeFileSync(transcript, snapshot('Final'));
      assert.ok(await waitFor('transcript_ready', 4000));
      const result = await app.inject(`/api/sessions/${sid}/transcript`);
      assert.deepEqual(result.json().entries.map(entry => entry.content), ['Final']);
    } finally {
      ws.close();
    }
  });
});
