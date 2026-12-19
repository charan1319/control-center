import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  JobStore,
  readProcessIdentity,
  processIdentityMatches,
  registerJobRoutes,
  writeJobManifestAtomic,
} from '../jobs.js';
import { reportJobProgress, runTrackedCommand } from '../scripts/cc-job.js';

const fixtureRoot = mkdtempSync(join(tmpdir(), 'cc-jobs-'));
const jobsRoot = join(fixtureRoot, 'jobs');
const database = new Database(join(fixtureRoot, 'jobs.sqlite'));
database.pragma('foreign_keys = ON');
database.exec(`
  CREATE TABLE sessions (session_id TEXT PRIMARY KEY, cwd TEXT);
  INSERT INTO sessions (session_id, cwd) VALUES ('session-a', '${fixtureRoot.replaceAll("'", "''")}');
`);
const store = new JobStore(database, { jobsRoot });
const app = Fastify({ logger: false });
registerJobRoutes(app, {
  store,
  getSession: id => database.prepare('SELECT * FROM sessions WHERE session_id=?').get(id),
});
function waitForExit(child) {
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
}

before(async () => {
  await app.ready();
});

after(async () => {
  await app.close();
  database.close();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('job routes and durable store', () => {
  it('registers a bounded wrapped job and returns explicit output paths', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/session-a/jobs/register',
      payload: { title: 'Fixture analysis', cwd: fixtureRoot, outputs: ['result.csv', 'plots/figure.png'] },
    });
    assert.equal(response.statusCode, 201);
    const registered = response.json();
    assert.equal(registered.job.source, 'wrapped');
    assert.equal(registered.job.status, 'starting');
    assert.equal(registered.job.exit_code, null);
    assert.equal(registered.job.signal, null);
    assert.ok(registered.job.id.startsWith('job-'));
    assert.ok(registered.log_path.startsWith(jobsRoot));
    assert.ok(registered.manifest_path.startsWith(jobsRoot));
    assert.deepEqual(registered.job.outputs, [join(fixtureRoot, 'result.csv'), join(fixtureRoot, 'plots/figure.png')]);
    assert.deepEqual(store.listOutputPaths('session-a').filter(item => item.jobId === registered.job.id), [
      { path: join(fixtureRoot, 'result.csv'), jobId: registered.job.id, label: 'Fixture analysis' },
      { path: join(fixtureRoot, 'plots/figure.png'), jobId: registered.job.id, label: 'Fixture analysis' },
    ]);

    const missing = await app.inject({
      method: 'POST', url: '/api/sessions/missing/jobs/register',
      payload: { title: 'No session', cwd: fixtureRoot },
    });
    assert.equal(missing.statusCode, 404);
    const extra = await app.inject({
      method: 'POST', url: '/api/sessions/session-a/jobs/register',
      payload: { title: 'Unexpected shape', cwd: fixtureRoot, command: 'rm' },
    });
    assert.equal(extra.statusCode, 400);
  });

  it('tails only the registered regular file identity and removes metadata only', async () => {
    const registered = store.registerWrapped({ sessionId: 'session-a', title: 'Log fixture', cwd: fixtureRoot });
    appendFileSync(registered.log_path, '0123456789');
    assert.ok(Number.isFinite(Date.parse(store.get('session-a', registered.job.id).log_updated_at)));
    assert.deepEqual(store.readLog('session-a', registered.job.id, { bytes: 4 }), {
      text: '6789', truncated: true, total_bytes: 10,
    });
    assert.throws(() => store.readLog('session-a', registered.job.id, { bytes: 128 * 1024 + 1 }), /bytes/);

    const moved = `${registered.log_path}.old`;
    renameSync(registered.log_path, moved);
    writeFileSync(registered.log_path, 'replacement');
    assert.equal(store.get('session-a', registered.job.id).log_updated_at, null, 'replacement file supplied a misleading update timestamp');
    assert.throws(() => store.readLog('session-a', registered.job.id), /identity changed/);
    assert.equal(store.remove('session-a', registered.job.id), true);
    assert.equal(store.get('session-a', registered.job.id), null);
    assert.equal(existsSync(moved), true, 'removing tracker metadata must not delete captured logs');
    assert.equal(existsSync(registered.manifest_path), true, 'removing tracker metadata must not delete receipts');
  });

  it('accepts bounded explicit progress and permits an explicit correction', async () => {
    const registered = store.registerWrapped({ sessionId: 'session-a', title: 'Progress fixture', cwd: fixtureRoot });
    assert.equal(registered.job.progress, null);
    const first = await app.inject({
      method: 'POST',
      url: `/api/sessions/session-a/jobs/${registered.job.id}/progress`,
      payload: { completed: 7, total: 10, unit: 'samples', message: 'quality checks pending' },
    });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json().job.progress, {
      completed: 7,
      total: 10,
      unit: 'samples',
      message: 'quality checks pending',
      reported_at: first.json().job.progress.reported_at,
    });
    assert.ok(Number.isFinite(Date.parse(first.json().job.progress.reported_at)));

    const correction = await app.inject({
      method: 'POST',
      url: `/api/sessions/session-a/jobs/${registered.job.id}/progress`,
      payload: { completed: 4, total: 12 },
    });
    assert.equal(correction.statusCode, 200);
    assert.deepEqual(correction.json().job.progress, {
      completed: 4, total: 12, unit: null, message: null,
      reported_at: correction.json().job.progress.reported_at,
    });
  });

  it('rejects malformed or invented progress values', async () => {
    const registered = store.registerWrapped({ sessionId: 'session-a', title: 'Invalid progress fixture', cwd: fixtureRoot });
    const invalid = [
      { completed: -1, total: 10 },
      { completed: 1.5, total: 10 },
      { completed: 11, total: 10 },
      { completed: 0, total: 0 },
      { completed: '1', total: 10 },
      { completed: 1, total: 10, percent: 10 },
      { completed: 1, total: 10, unit: 'x'.repeat(65) },
    ];
    for (const payload of invalid) {
      const response = await app.inject({
        method: 'POST', url: `/api/sessions/session-a/jobs/${registered.job.id}/progress`, payload,
      });
      assert.equal(response.statusCode, 400, JSON.stringify(payload));
    }
    assert.equal(store.get('session-a', registered.job.id).progress, null, 'invalid input fabricated progress');
  });

  it('marks a wrapped process without a terminal receipt interrupted, never completed', () => {
    const registered = store.registerWrapped({ sessionId: 'session-a', title: 'Interrupted fixture', cwd: fixtureRoot });
    const initial = JSON.parse(readFileSync(registered.manifest_path, 'utf8'));
    writeJobManifestAtomic(registered.manifest_path, {
      ...initial,
      phase: 'running',
      pid: 2_147_000_000,
      processStart: '123',
      bootId: 'not-this-boot',
      startedAt: new Date().toISOString(),
    });
    const job = store.get('session-a', registered.job.id);
    assert.equal(job.status, 'interrupted');
    assert.equal(job.exit_code, null);
  });
});

describe('cc-job wrapper', () => {
  const runCli = async (argv, options = {}) => {
    const stdout = [];
    const stderr = [];
    const code = await runTrackedCommand(argv, {
      register: request => store.registerWrapped({
        sessionId: request.sessionId,
        title: request.title,
        cwd: fixtureRoot,
        outputs: request.outputs,
      }),
      writeStdout: message => stdout.push(message),
      writeStderr: message => stderr.push(message),
      ...options,
    });
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  };

  it('registers before exact argv execution, captures logs, and commits an authoritative terminal receipt', async () => {
    const literal = 'literal;$HOME;$(touch should-not-exist)';
    const result = await runCli([
      'run', '--session', 'session-a', '--title', 'CLI fixture',
      '--output', 'cli-result.json', '--',
      process.execPath, '-e', 'console.log(process.argv[1])', literal,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const receipt = JSON.parse(result.stdout.trim());
    assert.ok(receipt.jobId.startsWith('job-'));
    assert.equal(readFileSync(receipt.logPath, 'utf8').trim(), literal);
    assert.equal(existsSync(join(fixtureRoot, 'should-not-exist')), false, 'argv was interpreted by a shell');
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, 'utf8'));
    assert.equal(manifest.phase, 'terminal');
    assert.equal(manifest.exitCode, 0);
    assert.equal(manifest.signal, null);
    const job = store.get('session-a', receipt.jobId);
    assert.equal(job.status, 'completed');
    assert.equal(job.exit_code, 0);
    assert.equal(job.outputs[0], join(fixtureRoot, 'cli-result.json'));
  });

  it('passes only the registered job identifiers into its newly owned child environment', async () => {
    const result = await runCli([
      'run', '--session', 'session-a', '--title', 'Environment fixture', '--',
      process.execPath, '-e', 'console.log(JSON.stringify({ job: process.env.CC_JOB_ID, session: process.env.CC_JOB_SESSION_ID, hasPath: Boolean(process.env.PATH) }))',
    ], { });
    assert.equal(result.code, 0, result.stderr);
    const receipt = JSON.parse(result.stdout.trim());
    const environment = JSON.parse(readFileSync(receipt.logPath, 'utf8'));
    assert.equal(environment.job, receipt.jobId);
    assert.equal(environment.session, 'session-a');
    assert.equal(environment.hasPath, true);
  });

  it('reports progress once and does not retry a rejected report', async () => {
    const calls = [];
    const stdout = [];
    const stderr = [];
    const ok = await reportJobProgress([
      'progress', '--session', 'session-a', '--job', 'job-12345678-1234-1234-1234-123456789012',
      '--completed', '2', '--total', '5', '--unit', 'batches', '--message', 'running checks',
    ], {
      report: async value => { calls.push(value); return { job: { id: value.jobId } }; },
      writeStdout: value => stdout.push(value),
      writeStderr: value => stderr.push(value),
    });
    assert.equal(ok, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      sessionId: 'session-a', jobId: 'job-12345678-1234-1234-1234-123456789012',
      completed: 2, total: 5, unit: 'batches', message: 'running checks',
    });
    assert.equal(stderr.length, 0);
    assert.equal(JSON.parse(stdout[0]).job.id, calls[0].jobId);

    let rejectedCalls = 0;
    const rejected = await reportJobProgress([
      'progress', '--session', 'session-a', '--job', calls[0].jobId, '--completed', '3', '--total', '5',
    ], {
      report: async () => { rejectedCalls += 1; throw new Error('synthetic rejection'); },
      writeStdout: () => assert.fail('rejected report wrote success output'),
      writeStderr: () => {},
    });
    assert.equal(rejected, 1);
    assert.equal(rejectedCalls, 1);
  });

  it('preserves a nonzero command exit without calling it scientific failure or success', async () => {
    const result = await runCli([
      'run', '--session', 'session-a', '--title', 'Nonzero fixture', '--',
      process.execPath, '-e', 'process.exit(7)',
    ]);
    assert.equal(result.code, 7, result.stderr);
    const receipt = JSON.parse(result.stdout.trim());
    const job = store.get('session-a', receipt.jobId);
    assert.equal(job.status, 'failed');
    assert.equal(job.exit_code, 7);
    assert.equal(job.signal, null);
  });

  it('does not launch when server registration fails', async () => {
    const marker = join(fixtureRoot, 'must-not-launch');
    const stdout = [];
    const stderr = [];
    const code = await runTrackedCommand([
      'run', '--session', 'missing', '--title', 'Rejected fixture', '--',
      process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'launched')`,
    ], {
      register: async () => { throw new Error('Job registration failed; command was not started'); },
      writeStdout: message => stdout.push(message),
      writeStderr: message => stderr.push(message),
    });
    assert.equal(code, 2);
    assert.match(stderr.join('\n'), /registration failed.*not started/i);
    assert.deepEqual(stdout, []);
    assert.equal(existsSync(marker), false);
  });

  it('bounds a running-receipt setup failure even when the new child ignores TERM', async () => {
    const started = Date.now();
    const result = await runCli([
      'run', '--session', 'session-a', '--title', 'Receipt failure fixture', '--',
      process.execPath, '-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)',
    ], {
      writeManifest: (path, manifest) => {
        if (manifest.phase === 'running') {
          // Let the harmless child install its TERM handler before simulating
          // the receipt failure that activates the bounded kill path.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
          throw new Error('synthetic running receipt failure');
        }
        writeJobManifestAtomic(path, manifest);
      },
      startupFailureKillGraceMs: 100,
      resignal: false,
    });
    assert.notEqual(result.code, 0);
    assert.ok(Date.now() - started < 2_000, 'wrapper waited indefinitely for a TERM-ignoring child');
    const receipt = JSON.parse(result.stdout.trim());
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, 'utf8'));
    assert.equal(manifest.phase, 'terminal');
    assert.equal(manifest.signal, 'SIGKILL');
    assert.match(manifest.error, /synthetic running receipt failure/);
    const job = store.get('session-a', receipt.jobId);
    assert.equal(job.status, 'failed');
    assert.notEqual(job.exit_code, 0);
  });

  it('records runner initialization failure when the child handles TERM by exiting zero', async () => {
    const result = await runCli([
      'run', '--session', 'session-a', '--title', 'Clean TERM fixture', '--',
      process.execPath, '-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)',
    ], {
      writeManifest: (path, manifest) => {
        if (manifest.phase === 'running') {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
          throw new Error('synthetic running receipt failure');
        }
        writeJobManifestAtomic(path, manifest);
      },
      startupFailureKillGraceMs: 100,
      resignal: false,
    });
    assert.equal(result.code, 125);
    const receipt = JSON.parse(result.stdout.trim());
    const manifest = JSON.parse(readFileSync(receipt.manifestPath, 'utf8'));
    assert.equal(manifest.exitCode, 125);
    assert.equal(manifest.signal, null);
    assert.match(manifest.error, /synthetic running receipt failure/);
    assert.equal(store.get('session-a', receipt.jobId).status, 'failed');
  });
});

describe('attached process identity', () => {
  it('tracks a live existing pid read-only and becomes unknown after it exits', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    const exiting = waitForExit(child);
    const attached = store.attach({ sessionId: 'session-a', title: 'Attached fixture', pid: child.pid, outputs: ['~/attached-result.txt'] });
    assert.equal(attached.source, 'attached');
    assert.equal(attached.status, 'running');
    assert.ok(attached.tracked_since);
    assert.equal(attached.outputs[0], join(homedir(), 'attached-result.txt'));
    const duplicate = store.attach({ sessionId: 'session-a', title: 'Duplicate request', pid: child.pid });
    assert.equal(duplicate.id, attached.id, 'the same live process identity created a duplicate tracker');
    child.kill('SIGTERM');
    await exiting;
    const after = store.get('session-a', attached.id);
    assert.equal(after.status, 'unknown');
    assert.equal(after.exit_code, null);
    assert.equal(after.progress, null, 'process exit fabricated progress');
  });

  it('rejects PID reuse and boot changes using Linux identity fixtures', () => {
    const procRoot = join(fixtureRoot, 'fake-proc');
    const pid = 4242;
    mkdirSync(join(procRoot, String(pid)), { recursive: true });
    mkdirSync(join(procRoot, 'sys/kernel/random'), { recursive: true });
    writeFileSync(join(procRoot, 'sys/kernel/random/boot_id'), 'boot-a\n');
    symlinkSync(fixtureRoot, join(procRoot, String(pid), 'cwd'));
    const statFields = Array(20).fill('0');
    statFields[0] = 'S';
    statFields[19] = '123456';
    writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (fixture with ) paren) ${statFields.join(' ')}\n`);

    const identity = readProcessIdentity(pid, { procRoot });
    assert.deepEqual(identity, { pid, processStart: '123456', bootId: 'boot-a', cwd: fixtureRoot });
    assert.equal(processIdentityMatches(identity, { procRoot }), true);

    statFields[19] = '123457';
    writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (replacement) ${statFields.join(' ')}\n`);
    assert.equal(processIdentityMatches(identity, { procRoot }), false, 'same PID with a new start time was accepted');
    statFields[19] = '123456';
    writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (fixture) ${statFields.join(' ')}\n`);
    writeFileSync(join(procRoot, 'sys/kernel/random/boot_id'), 'boot-b\n');
    assert.equal(processIdentityMatches(identity, { procRoot }), false, 'identity survived a different boot id');
  });
});
