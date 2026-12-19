import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assistantTextFromRecord,
  canonicalResultPath,
  createResultsStore,
  extractDownloadMarkers,
  registerResultsRoutes,
} from '../results.js';

function testDatabase() {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      cwd TEXT,
      transcript TEXT,
      cli_type TEXT
    )
  `);
  return database;
}

function addSession(database, session) {
  database.prepare(`INSERT INTO sessions (session_id, cwd, transcript, cli_type) VALUES (?, ?, ?, ?)`)
    .run(session.session_id, session.cwd, session.transcript ?? null, session.cli_type ?? 'claude');
}

function claudeAssistant(text, timestamp = '2026-09-30T12:00:00.000Z') {
  return {
    type: 'assistant',
    timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function codexAssistant(text, timestamp = '2026-09-30T12:00:00.000Z') {
  return {
    type: 'response_item',
    timestamp,
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  };
}

const jsonl = (...records) => records.map(record => JSON.stringify(record)).join('\n') + '\n';

describe('Results marker extraction', () => {
  it('accepts only explicit own-line markers outside backtick and tilde fences', () => {
    const text = [
      'The export is ready.',
      'Download: `reports/final report.csv`',
      'Inline example Download: /tmp/not-an-offer.txt',
      '```text',
      'Download: /tmp/fenced-example.txt',
      '```',
      '~~~',
      'Download: /tmp/tilde-example.txt',
      '~~~',
      '> Download: /tmp/quoted-example.txt',
      'Download: <path-to-output>',
      '  Download: /tmp/second.bin  ',
    ].join('\n');
    assert.deepEqual(extractDownloadMarkers(text), [
      'reports/final report.csv',
      '/tmp/second.bin',
    ]);
  });

  it('extracts assistant text from Claude and Codex records but not user or tool records', () => {
    assert.deepEqual(assistantTextFromRecord(claudeAssistant('Download: /tmp/claude')), ['Download: /tmp/claude']);
    assert.deepEqual(assistantTextFromRecord(codexAssistant('Download: /tmp/codex')), ['Download: /tmp/codex']);
    assert.deepEqual(assistantTextFromRecord({ type: 'user', message: { role: 'user', content: 'Download: /tmp/user' } }), []);
    assert.deepEqual(assistantTextFromRecord({ type: 'tool_result', content: 'Download: /tmp/tool' }), []);
    assert.deepEqual(assistantTextFromRecord({ type: 'event_msg', payload: { type: 'agent_message', message: 'Download: /tmp/duplicate' } }), []);
    assert.deepEqual(assistantTextFromRecord({ ...claudeAssistant('Download: /tmp/sidechain'), isSidechain: true }), []);
  });

  it('resolves relative, quoted, and home paths without changing identity based on existence', () => {
    const session = { cwd: '/work/project' };
    assert.equal(canonicalResultPath(session, 'reports/out.csv'), '/work/project/reports/out.csv');
    assert.equal(canonicalResultPath(session, '`./reports/../out.csv`'), '/work/project/out.csv');
    assert.equal(canonicalResultPath(session, '~/out.csv', { homeDir: '/users/test' }), '/users/test/out.csv');
    assert.throws(() => canonicalResultPath(session, '<example-path>'), /concrete/i);
  });
});

describe('Results transcript indexing', () => {
  it('indexes Claude and Codex assistant offers, ignores other roles, and completes partial lines once', t => {
    const directory = mkdtempSync(join(tmpdir(), 'cc-results-index-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const database = testDatabase();
    t.after(() => database.close());
    const transcript = join(directory, 'session.jsonl');
    const session = { session_id: 'index-1', cwd: directory, transcript, cli_type: 'claude' };
    addSession(database, session);
    writeFileSync(transcript, jsonl(
      { type: 'user', message: { role: 'user', content: 'Download: user.txt' } },
      claudeAssistant('Download: claude.txt'),
      claudeAssistant('```\nDownload: fenced.txt\n```'),
      { type: 'tool_result', content: 'Download: tool.txt' },
      codexAssistant('Download: codex.txt'),
    ));

    const store = createResultsStore(database, { indexChunkBytes: 1024 });
    assert.equal(store.indexSession(session).indexing, false);
    assert.deepEqual(store.list(session.session_id).map(result => result.name).sort(), ['claude.txt', 'codex.txt']);

    const partial = JSON.stringify(claudeAssistant('Download: after-partial.csv'));
    appendFileSync(transcript, partial.slice(0, 35));
    store.indexSession(session);
    assert.equal(store.list(session.session_id).some(result => result.name === 'after-partial.csv'), false);
    appendFileSync(transcript, partial.slice(35) + '\n' + jsonl(claudeAssistant('Download: claude.txt')));
    store.indexSession(session);
    const results = store.list(session.session_id);
    assert.equal(results.filter(result => result.name === 'after-partial.csv').length, 1);
    assert.equal(results.filter(result => result.name === 'claude.txt').length, 1, 'repeat offers must remain deduplicated');
  });

  it('prioritizes the recent tail, backfills in bounded passes, and survives truncation and inode replacement', t => {
    const directory = mkdtempSync(join(tmpdir(), 'cc-results-tail-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const database = testDatabase();
    t.after(() => database.close());
    const transcript = join(directory, 'long.jsonl');
    const session = { session_id: 'tail-1', cwd: directory, transcript, cli_type: 'codex' };
    addSession(database, session);
    const filler = Array.from({ length: 180 }, (_, index) => codexAssistant(index === 80
      ? 'Download: oldest.csv'
      : `ordinary assistant text ${index} ${'x'.repeat(90)}`));
    filler.push(codexAssistant('Download: newest.csv'));
    writeFileSync(transcript, jsonl(...filler));

    const store = createResultsStore(database, { indexChunkBytes: 1024 });
    let state = store.indexSession(session);
    assert.equal(state.indexing, true);
    assert.equal(store.list(session.session_id).some(result => result.name === 'newest.csv'), true, 'recent offer should appear on first pass');
    assert.equal(store.list(session.session_id).some(result => result.name === 'oldest.csv'), false, 'old offer should await bounded backfill');
    for (let pass = 0; state.indexing && pass < 100; pass += 1) state = store.indexSession(session);
    assert.equal(state.indexing, false);
    assert.equal(store.list(session.session_id).some(result => result.name === 'oldest.csv'), true);

    writeFileSync(transcript, jsonl(claudeAssistant('Download: after-truncate.csv')));
    store.indexSession(session);
    assert.equal(store.list(session.session_id).some(result => result.name === 'after-truncate.csv'), true);

    const replacement = join(directory, 'replacement.jsonl');
    writeFileSync(replacement, jsonl(codexAssistant('Download: after-inode-change.csv')));
    renameSync(replacement, transcript);
    store.indexSession(session);
    assert.equal(store.list(session.session_id).some(result => result.name === 'after-inode-change.csv'), true);
  });
});

describe('Results routes and durable catalog', () => {
  it('merges offered, pinned, job, and adapter sources while retaining missing offers', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'cc-results-routes-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const report = join(directory, 'report.csv');
    const pinOnly = join(directory, 'notes.txt');
    const subdirectory = join(directory, 'folder');
    const transcript = join(directory, 'session.jsonl');
    writeFileSync(report, 'a,b\n1,2\n');
    writeFileSync(pinOnly, 'notes');
    mkdirSync(subdirectory);
    writeFileSync(transcript, jsonl(claudeAssistant([
      'Download: report.csv',
      'Download: vanished.csv',
    ].join('\n'))));

    const database = testDatabase();
    t.after(() => database.close());
    const session = { session_id: 'route-1', cwd: directory, transcript, cli_type: 'claude' };
    addSession(database, session);
    const store = createResultsStore(database);
    const app = Fastify({ logger: false });
    registerResultsRoutes(app, {
      store,
      getSession: id => id === session.session_id ? session : null,
      getJobOutputs: () => [{ path: 'report.csv', jobId: 'job-7', label: 'Analysis export' }],
      getOpenCodeOffers: () => [{ path: 'adapter.txt', offeredAt: '2026-09-30T13:00:00.000Z' }],
    });
    await app.ready();
    t.after(() => app.close());

    const first = await app.inject({ method: 'GET', url: `/api/sessions/${session.session_id}/results` });
    assert.equal(first.statusCode, 200);
    const listed = first.json().results;
    const reportResult = listed.find(result => result.name === 'report.csv');
    assert.deepEqual(reportResult.sources, ['offered', 'job']);
    assert.equal(reportResult.jobId, 'job-7');
    assert.equal(listed.some(result => result.name === 'vanished.csv'), true, 'missing offered file should remain cataloged');
    assert.equal(listed.some(result => result.name === 'adapter.txt'), true, 'adapter offer should be cataloged');

    const pin = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: './report.csv' },
    });
    assert.equal(pin.statusCode, 201);
    assert.deepEqual(pin.json().result.sources, ['offered', 'pinned', 'job']);
    assert.equal(pin.json().result.path, report);

    const pinSecond = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: pinOnly },
    });
    assert.equal(pinSecond.statusCode, 201);
    const ordered = (await app.inject({ method: 'GET', url: `/api/sessions/${session.session_id}/results` })).json().results;
    assert.equal(ordered[0].pinned, true, 'pinned results sort first');
    assert.equal(ordered[1].pinned, true, 'all pinned results precede unpinned results');

    const unpinReport = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: report },
    });
    assert.equal(unpinReport.statusCode, 200);
    assert.deepEqual(unpinReport.json().result.sources, ['offered', 'job'], 'unpin must preserve other source flags');

    const unpinOnly = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: pinOnly },
    });
    assert.equal(unpinOnly.statusCode, 200);
    assert.equal(unpinOnly.json().result, null, 'a pin-only row disappears without deleting its file');
    assert.equal(store.list(session.session_id).some(result => result.path === pinOnly), false);

    const missingPin = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: 'not-there.csv' },
    });
    assert.equal(missingPin.statusCode, 404);
    const directoryPin = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: subdirectory },
    });
    assert.equal(directoryPin.statusCode, 400);
    assert.match(directoryPin.json().error, /directory/i);
    assert.equal((await app.inject({ method: 'GET', url: '/api/sessions/no-such/results' })).statusCode, 404);

    store.close();
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM session_results').get().n > 0, true, 'store.close must not close the shared database');
  });

  it('returns a clear denied error when pin validation cannot read a regular file', async t => {
    const database = testDatabase();
    t.after(() => database.close());
    const session = { session_id: 'denied-1', cwd: '/synthetic', transcript: null, cli_type: 'claude' };
    addSession(database, session);
    const denied = new Error('denied');
    denied.code = 'EACCES';
    const store = createResultsStore(database, {
      statSync: () => ({ isDirectory: () => false, isFile: () => true }),
      accessSync: () => { throw denied; },
    });
    const app = Fastify({ logger: false });
    registerResultsRoutes(app, { store, getSession: id => id === session.session_id ? session : null });
    await app.ready();
    t.after(() => app.close());
    const response = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.session_id}/results/pins`,
      payload: { path: '/synthetic/private.bin' },
    });
    assert.equal(response.statusCode, 403);
    assert.match(response.json().error, /not readable/i);
  });
});
