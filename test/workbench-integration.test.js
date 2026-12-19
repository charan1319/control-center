import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JOB_MANIFEST_VERSION, writeJobManifestAtomic } from '../jobs.js';

const root = mkdtempSync(join(tmpdir(), 'cc-workbench-integration-'));
process.env.CC_DB_PATH = join(root, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

describe('Jobs and Results server integration', () => {
  let app;
  let registration;
  const sessionId = 'workbench-fixture';
  const cwd = join(root, 'project');
  const offeredPath = join(cwd, 'offered.csv');
  const outputPath = join(cwd, 'job-output.txt');
  const transcript = join(root, 'transcript.jsonl');
  const serverOptions = { logger: false, reconcileLocal: false };
  const base = `/api/sessions/${sessionId}`;

  before(async () => {
    mkdirSync(cwd);
    writeFileSync(offeredPath, 'a,b\n1,2\n');
    writeFileSync(outputPath, 'output fixture\n');
    writeFileSync(transcript, JSON.stringify({
      type: 'assistant', timestamp: '2026-09-30T12:00:00Z',
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `Download: ${offeredPath}` }] },
    }) + '\n');
    db.upsertSession({ session_id: sessionId, cwd, transcript, cli_type: 'claude' });
    app = await buildServer(serverOptions);
    await app.ready();
  });
  after(async () => {
    await app?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('applies the existing origin gate to all new routes before their handlers', async () => {
    const blocked = [
      { method: 'GET', url: `${base}/jobs` },
      { method: 'GET', url: `${base}/results` },
      { method: 'POST', url: `${base}/jobs/register`, payload: { title: 'blocked', cwd } },
      { method: 'POST', url: `${base}/results/pins`, payload: { path: offeredPath } },
      { method: 'DELETE', url: `${base}/results/pins`, payload: { path: offeredPath } },
    ];
    for (const request of blocked) {
      const response = await app.inject({ ...request, headers: { host: 'localhost:7700', origin: 'https://unrelated.example' } });
      assert.equal(response.statusCode, 403, request.url);
    }
    assert.equal(db.default.prepare('SELECT count(*) AS n FROM jobs').get().n, 0);
    assert.equal(db.default.prepare('SELECT count(*) AS n FROM session_results').get().n, 0);
  });

  it('connects registered outputs, offered files, pins, log tails and downloads', async () => {
    const registered = await app.inject({
      method: 'POST', url: `${base}/jobs/register`,
      payload: { title: 'Fixture job', cwd, outputs: ['job-output.txt'] },
    });
    assert.equal(registered.statusCode, 201);
    registration = registered.json();
    const job = registration.job;
    writeFileSync(registration.log_path, 'fixture log\n');
    writeJobManifestAtomic(registration.manifest_path, {
      version: JOB_MANIFEST_VERSION, jobId: job.id, sessionId,
      phase: 'terminal', source: 'wrapped', title: job.title, cwd: job.cwd,
      outputs: job.outputs, registeredAt: job.started_at, startedAt: job.started_at,
      finishedAt: new Date().toISOString(), exitCode: 0, signal: null,
      pid: null, processStart: null, bootId: null,
    });
    const jobs = (await app.inject({ url: `${base}/jobs` })).json().jobs;
    assert.equal(jobs[0].status, 'completed');
    assert.equal(jobs[0].exit_code, 0);
    const shelf = (await app.inject({ url: `${base}/results` })).json().results;
    assert.deepEqual(new Set(shelf.map(result => result.path)), new Set([offeredPath, outputPath]));
    assert.deepEqual(shelf.find(result => result.path === outputPath).sources, ['job']);
    assert.equal((await app.inject({ method: 'POST', url: `${base}/results/pins`, payload: { path: 'job-output.txt' } })).statusCode, 201);
    assert.equal((await app.inject({ url: `${base}/jobs/${job.id}/log` })).json().text, 'fixture log\n');
    const download = await app.inject({ url: `${base}/download?path=${encodeURIComponent(outputPath)}` });
    assert.equal(download.rawPayload.toString(), 'output fixture\n');
  });

  it('retains outcomes and pins across server reconstruction without launching work', async () => {
    await app.close();
    app = await buildServer(serverOptions);
    await app.ready();
    const jobs = (await app.inject({ url: `${base}/jobs` })).json().jobs;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'completed');
    const shelf = (await app.inject({ url: `${base}/results` })).json().results;
    assert.equal(shelf.length, 2);
    assert.equal(shelf.find(result => result.path === outputPath).pinned, true);
    assert.equal((await app.inject({ method: 'DELETE', url: `${base}/results/pins`, payload: { path: outputPath } })).statusCode, 200);
    const unpinned = (await app.inject({ url: `${base}/results` })).json().results.find(result => result.path === outputPath);
    assert.equal(unpinned.pinned, false);
    assert.deepEqual(unpinned.sources, ['job']);
  });
});
