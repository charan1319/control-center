import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CheckpointStore,
  buildProjectHandoff,
  registerCheckpointRoutes,
} from '../project-checkpoints.js';
import { runProgressCli } from '../scripts/cc-progress.js';
import { usageDelta } from '../usage-checkpoints.js';

function databaseAt(path = ':memory:') {
  const database = new Database(path);
  database.pragma('foreign_keys = ON');
  database.exec('CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY)');
  return database;
}

const checkpointBody = (overrides = {}) => ({
  expectedRevision: 0,
  objective: 'Preserve the current analysis state',
  completed: 'Reported preprocessing complete; evidence still needs review.',
  remaining: 'Review the referenced output.',
  constraints: 'Do not treat a process exit as scientific validation.',
  documents: [{ path: '/work/reports/summary.md', label: 'Reported summary' }],
  ...overrides,
});

const progressBody = (overrides = {}) => ({
  expectedRevision: 0,
  objective: 'Validate the bounded implementation',
  note: 'This is reported progress.',
  milestones: [
    { id: 'implementation', title: 'Implementation written', status: 'done', evidence_path: '/work/diff.txt' },
    { id: 'review', title: 'Scientific review', status: 'pending' },
  ],
  ...overrides,
});

describe('project checkpoint routes and persistence', () => {
  it('persists optimistic revisions and source timestamps across store restarts', t => {
    const directory = mkdtempSync(join(tmpdir(), 'cc-checkpoints-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'control-center.sqlite');
    let database = databaseAt(path);
    database.prepare('INSERT INTO sessions (session_id) VALUES (?)').run('root-1');
    let tick = 0;
    let store = new CheckpointStore(database, {
      now: () => `2026-09-30T12:00:0${tick++}.000Z`,
    });

    const first = store.saveProjectCheckpoint({
      project: 'alpha',
      ...checkpointBody(),
      usage_baseline: [],
    });
    assert.equal(first.revision, 1);
    assert.equal(first.updated_at, '2026-09-30T12:00:00.000Z');
    assert.throws(() => store.saveProjectCheckpoint({
      project: 'alpha',
      ...checkpointBody({ completed: 'stale overwrite' }),
      usage_baseline: [],
    }), error => error.statusCode === 409);

    const progress = store.saveSessionProgress({ session_id: 'root-1', ...progressBody() });
    assert.equal(progress.revision, 1);
    assert.equal(progress.updated_at, '2026-09-30T12:00:01.000Z');
    database.close();

    database = databaseAt(path);
    store = new CheckpointStore(database);
    assert.equal(store.getProjectCheckpoint('alpha').completed, first.completed);
    assert.equal(store.getSessionProgress('root-1').milestones[0].evidence_path, '/work/diff.txt');
    const second = store.saveProjectCheckpoint({
      project: 'alpha',
      ...checkpointBody({ expectedRevision: 1, remaining: 'A newly reported next step.' }),
      usage_baseline: [],
    });
    assert.equal(second.revision, 2);
    database.close();
  });

  it('returns live roots, project jobs, reported progress, and usage without fabricating unavailable rows', async t => {
    const database = databaseAt();
    t.after(() => database.close());
    for (const id of ['live-root', 'stopped-root', 'child']) {
      database.prepare('INSERT INTO sessions (session_id) VALUES (?)').run(id);
    }
    const rows = [
      { session_id: 'live-root', project: 'alpha', status: 'active', label: 'Live root', parent_session_id: null },
      { session_id: 'stopped-root', project: 'alpha', status: 'stopped', label: 'Old root', parent_session_id: null },
      { session_id: 'child', project: 'alpha', status: 'active', label: 'Child', parent_session_id: 'live-root' },
    ];
    const store = new CheckpointStore(database, { now: () => '2026-09-30T13:00:00.000Z' });
    const usageCalls = [];
    let deltaArguments;
    let stoppedUsageAvailable = false;
    const app = Fastify({ logger: false });
    registerCheckpointRoutes(app, {
      store,
      getSession: id => rows.find(row => row.session_id === id),
      getProjectSessions: project => project === 'alpha' ? rows : [],
      getJobs: id => [{ id: `job-${id}`, session_id: id, title: `Job ${id}`, status: 'completed' }],
      getUsage: session => {
        usageCalls.push(session.session_id);
        if (session.session_id === 'stopped-root' && !stoppedUsageAvailable) return null;
        return {
          session_id: session.session_id,
          model: 'gpt-test',
          cli_type: 'codex',
          priced: true,
          costUsd: 1.25,
          source: 'computed',
          pricing_key: 'openai:gpt-test:2026-09',
          tokens: { uncachedInput: 10, cacheRead: 20, cacheWrite: 30, output: 40, total: 100 },
        };
      },
      getUsageDelta: (baseline, current) => {
        deltaArguments = { baseline, current };
        return usageDelta(baseline, current);
      },
    });
    await app.ready();
    t.after(() => app.close());

    const savedResponse = await app.inject({
      method: 'PUT',
      url: '/api/projects/alpha/checkpoint',
      payload: checkpointBody(),
    });
    assert.equal(savedResponse.statusCode, 200);
    const saved = savedResponse.json();
    assert.equal(saved.revision, 1);
    assert.deepEqual(saved.usage_baseline.map(row => row.session_id), ['live-root', 'stopped-root']);
    assert.equal(saved.usage_baseline[0].pricing_key, 'openai:gpt-test:2026-09');
    assert.deepEqual(saved.usage_baseline[1], {
      session_id: 'stopped-root', model: null, cli_type: null, priced: false, costUsd: null, source: null,
      tokens: { uncachedInput: null, cacheRead: null, cacheWrite: null, output: null, total: null },
    });
    assert.deepEqual(usageCalls, ['live-root', 'stopped-root'], 'usage is captured only for root rows');

    const progressResponse = await app.inject({
      method: 'PUT',
      url: '/api/sessions/live-root/progress',
      payload: progressBody(),
    });
    assert.equal(progressResponse.statusCode, 200);
    assert.equal(progressResponse.json().milestones[0].status, 'done');

    const readResponse = await app.inject({ method: 'GET', url: '/api/projects/alpha/checkpoint' });
    assert.equal(readResponse.statusCode, 200);
    const read = readResponse.json();
    assert.deepEqual(read.sessions.map(row => row.session_id), ['live-root']);
    assert.deepEqual(read.jobs.map(row => row.session_id), ['live-root', 'stopped-root', 'child']);
    assert.deepEqual(read.progress.map(row => row.session_id), ['live-root']);
    assert.equal(read.usage.baselineCapturedAt, '2026-09-30T13:00:00.000Z');
    assert.deepEqual(deltaArguments.baseline, saved.usage_baseline);
    assert.deepEqual(deltaArguments.current.map(row => row.session_id), ['live-root', 'stopped-root']);
    assert.equal(read.usage.delta.partial, true);

    stoppedUsageAvailable = true;
    const laterUsage = (await app.inject({ method: 'GET', url: '/api/projects/alpha/checkpoint' })).json().usage.delta;
    const stoppedDelta = laterUsage.rows.find(row => row.session_id === 'stopped-root');
    assert.equal(stoppedDelta.tokens, null, 'a previously unavailable counter must not be treated as starting from zero');
    assert.equal(stoppedDelta.costUsd, null);
    assert.equal(stoppedDelta.partial, true);

    const handoffResponse = await app.inject({ method: 'GET', url: '/api/projects/alpha/handoff' });
    assert.equal(handoffResponse.statusCode, 200);
    assert.equal(handoffResponse.json().generated_at, '2026-09-30T13:00:00.000Z');
    assert.match(handoffResponse.json().text, /Project handoff/);

    assert.equal((await app.inject({ method: 'GET', url: '/api/projects/unknown/checkpoint' })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/sessions/child/progress', payload: progressBody(),
    })).statusCode, 400);
  });

  it('rejects unknown fields, relative evidence, duplicate milestone ids, and stale writes', async t => {
    const database = databaseAt();
    t.after(() => database.close());
    database.prepare('INSERT INTO sessions (session_id) VALUES (?)').run('root');
    const session = { session_id: 'root', project: 'alpha', status: 'active', parent_session_id: null };
    const store = new CheckpointStore(database);
    const app = Fastify({ logger: false });
    registerCheckpointRoutes(app, {
      store,
      getSession: id => id === 'root' ? session : null,
      getProjectSessions: project => project === 'alpha' ? [session] : [],
      getJobs: () => [],
      getUsage: () => null,
    });
    await app.ready();
    t.after(() => app.close());

    assert.equal((await app.inject({
      method: 'PUT', url: '/api/projects/alpha/checkpoint',
      payload: checkpointBody({ documents: [{ path: 'relative.txt', label: 'bad' }] }),
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/projects/alpha/checkpoint',
      payload: { ...checkpointBody(), usage_baseline: [] },
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/sessions/root/progress',
      payload: progressBody({
        milestones: [
          { id: 'same', title: 'one', status: 'working' },
          { id: 'same', title: 'two', status: 'done' },
        ],
      }),
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/sessions/root/progress',
      payload: progressBody({ milestones: [{ id: 'one', title: 'one', status: 'done', evidence_path: './claim.txt' }] }),
    })).statusCode, 400);

    assert.equal((await app.inject({
      method: 'PUT', url: '/api/projects/alpha/checkpoint', payload: checkpointBody(),
    })).statusCode, 200);
    const conflict = await app.inject({
      method: 'PUT', url: '/api/projects/alpha/checkpoint', payload: checkpointBody(),
    });
    assert.equal(conflict.statusCode, 409);
    assert.match(conflict.json().error, /current 1/i);
  });
});

describe('project handoff context', () => {
  it('labels claims as reported, preserves continuation guidance, and includes references without inferring approval', () => {
    const handoff = buildProjectHandoff({
      checkpoint: {
        ...checkpointBody(),
        project: 'alpha', revision: 3, updated_at: '2026-09-30T14:00:00.000Z',
      },
      sessions: [{ session_id: 'root', label: 'Analysis', status: 'active' }],
      jobs: [{ id: 'job-1', session_id: 'root', title: 'Tests', status: 'completed' }],
      progress: [{
        session_id: 'root', objective: 'Check claim', note: 'Agent report',
        milestones: [{ id: 'claim', title: 'Claim checked', status: 'done', evidence_path: '/work/evidence.json' }],
      }],
    });
    assert.match(handoff, /Preserve completed and in-flight work/);
    assert.match(handoff, /manually or agent reported context/);
    assert.match(handoff, /Reported summary: \/work\/reports\/summary\.md/);
    assert.match(handoff, /\[reported done\].*evidence reference/);
    assert.match(handoff, /runner records only; they are not scientific conclusions/);
    assert.ok(handoff.length <= 24_000);
  });

  it('keeps live session and job provenance ahead of a maximal checkpoint while bounding every section', () => {
    const handoff = buildProjectHandoff({
      checkpoint: {
        project: 'alpha', revision: 9, updated_at: '2026-09-30T15:00:00.000Z',
        objective: `OBJECTIVE_HEAD ${'o'.repeat(1_980)}`,
        completed: `COMPLETED_HEAD ${'c'.repeat(8_000)}`,
        remaining: `REMAINING_HEAD ${'r'.repeat(8_000)}`,
        constraints: `CONSTRAINT_HEAD ${'x'.repeat(8_000)}`,
        documents: Array.from({ length: 20 }, (_, index) => ({
          label: `Reference ${index}`,
          path: `/work/references/${index}/${'p'.repeat(300)}`,
        })),
      },
      sessions: [{
        session_id: 'live-root', label: 'Live analysis', status: 'active', activity_state: 'running',
        running_subagents: 2, cli_type: 'codex', model: 'gpt-5.6-sol', cwd: '/work/project',
      }],
      jobs: [{
        id: 'job-critical-123', session_id: 'live-root', title: 'Critical validation', status: 'running',
        pid: 4242, log_path: '/work/logs/critical.log', outputs: ['/work/results/a.json', '/work/results/b.csv'],
      }],
      progress: [{
        session_id: 'live-root', objective: 'Reported review', note: 'Still in flight',
        updated_at: '2026-09-30T14:59:00.000Z',
        milestones: [{ id: 'review', title: 'Independent review', status: 'working' }],
      }],
    });

    assert.match(handoff, /lifecycle=active; activity=running; workers=2; CLI=codex; model=gpt-5\.6-sol; cwd=\/work\/project/);
    assert.match(handoff, /id=job-critical-123; status=running; session=live-root; PID=4242; log=\/work\/logs\/critical\.log/);
    assert.match(handoff, /outputs=\/work\/results\/a\.json, \/work\/results\/b\.csv/);
    assert.match(handoff, /OBJECTIVE_HEAD/);
    assert.match(handoff, /CONSTRAINT_HEAD/);
    assert.match(handoff, /Reference 0: \/work\/references\/0/);
    assert.match(handoff, /Updated: 2026-09-30T14:59:00\.000Z/);
    assert.match(handoff, /\[completed report truncated\]/);
    assert.ok(handoff.length <= 24_000);
  });
});

describe('cc-progress helper', () => {
  it('fetches the revision then performs exactly one PUT without retrying a conflict', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'cc-progress-cli-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'progress.json');
    writeFileSync(file, JSON.stringify({ objective: 'Report', note: '', milestones: [] }));
    const calls = [];
    const stderr = [];
    const code = await runProgressCli(['session', '--session', 'root', '--file', file], {
      apiUrl: new URL('http://127.0.0.1:7700'),
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), options });
        if (options.method === 'GET') {
          return new Response(JSON.stringify({ progress: { revision: 7 } }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        assert.equal(JSON.parse(options.body).expectedRevision, 7);
        return new Response(JSON.stringify({ error: 'Progress revision conflict' }), {
          status: 409, headers: { 'content-type': 'application/json' },
        });
      },
      writeStdout: () => assert.fail('a conflict must not print a saved record'),
      writeStderr: message => stderr.push(message),
    });
    assert.equal(code, 2);
    assert.equal(calls.length, 2, 'the helper must not retry the PUT');
    assert.deepEqual(calls.map(call => call.options.method), ['GET', 'PUT']);
    assert.match(stderr.join('\n'), /conflict/i);
  });
});
