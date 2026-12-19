#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  JOB_MANIFEST_VERSION,
  MAX_JOB_PROGRESS_VALUE,
  readProcessIdentity,
  writeJobManifestAtomic,
} from '../jobs.js';

const RUN_USAGE = 'Usage: cc-job run --session ID --title TITLE [--output PATH ...] -- COMMAND [ARG ...]';
const PROGRESS_USAGE = 'Usage: cc-job progress --session ID --job ID --completed N --total N [--unit TEXT] [--message TEXT]';
const USAGE = `${RUN_USAGE}\n       ${PROGRESS_USAGE}`;

function parseRunArgs(argv) {
  if (argv[0] !== 'run') throw new Error(RUN_USAGE);
  let sessionId = null;
  let title = null;
  const outputs = [];
  let index = 1;
  for (; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      index += 1;
      break;
    }
    if (!['--session', '--title', '--output'].includes(arg)) throw new Error(`Unknown option: ${arg}\n${RUN_USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value === '--') throw new Error(`Missing value for ${arg}\n${RUN_USAGE}`);
    if (arg === '--session') {
      if (sessionId !== null) throw new Error('--session may be given only once');
      sessionId = value;
    } else if (arg === '--title') {
      if (title !== null) throw new Error('--title may be given only once');
      title = value;
    } else {
      outputs.push(value);
    }
    index += 1;
  }
  const command = argv.slice(index);
  if (!sessionId || !title || command.length === 0) throw new Error(RUN_USAGE);
  return { sessionId, title, outputs, command: command[0], args: command.slice(1) };
}

function parseProgressArgs(argv) {
  if (argv[0] !== 'progress') throw new Error(PROGRESS_USAGE);
  const values = new Map();
  const allowed = new Set(['--session', '--job', '--completed', '--total', '--unit', '--message']);
  for (let index = 1; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(option)) throw new Error(`Unknown option: ${option}\n${PROGRESS_USAGE}`);
    if (value === undefined) throw new Error(`Missing value for ${option}\n${PROGRESS_USAGE}`);
    if (values.has(option)) throw new Error(`${option} may be given only once`);
    values.set(option, value);
  }
  const sessionId = values.get('--session');
  const jobId = values.get('--job');
  const completed = Number(values.get('--completed'));
  const total = Number(values.get('--total'));
  if (!sessionId || !jobId || !values.has('--completed') || !values.has('--total')) throw new Error(PROGRESS_USAGE);
  if (!Number.isSafeInteger(completed) || completed < 0 || completed > MAX_JOB_PROGRESS_VALUE) {
    throw new Error(`--completed must be an integer from 0 to ${MAX_JOB_PROGRESS_VALUE}`);
  }
  if (!Number.isSafeInteger(total) || total < 1 || total > MAX_JOB_PROGRESS_VALUE) {
    throw new Error(`--total must be an integer from 1 to ${MAX_JOB_PROGRESS_VALUE}`);
  }
  if (completed > total) throw new Error('--completed cannot exceed --total');
  const unit = values.get('--unit');
  const message = values.get('--message');
  return {
    sessionId,
    jobId,
    completed,
    total,
    ...(unit !== undefined ? { unit } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function loopbackApiUrl() {
  const value = process.env.CC_URL || `http://127.0.0.1:${process.env.CC_PORT || '7700'}`;
  let url;
  try { url = new URL(value); }
  catch { throw new Error('CC_URL must be a valid loopback http(s) URL'); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('CC_URL must use HTTP(S) on loopback');
  }
  url.pathname = url.pathname.replace(/\/$/, '');
  return url;
}

async function registerJob(apiUrl, request) {
  const endpoint = new URL(`${apiUrl.pathname}/api/sessions/${encodeURIComponent(request.sessionId)}/jobs/register`, apiUrl);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: request.title, cwd: process.cwd(), outputs: request.outputs }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(`Job registration failed; command was not started: ${error.message}`);
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      if (typeof body?.error === 'string') detail = body.error;
    } catch { /* retain status */ }
    throw new Error(`Job registration failed; command was not started: ${detail}`);
  }
  const value = await response.json();
  if (!value?.job || typeof value.job.id !== 'string'
      || !isAbsolute(value.manifest_path || '') || !isAbsolute(value.log_path || '')
      || !Array.isArray(value.job.outputs)) {
    throw new Error('Job registration returned an invalid runner receipt; command was not started');
  }
  return value;
}

async function postProgress(apiUrl, request) {
  const endpoint = new URL(`${apiUrl.pathname}/api/sessions/${encodeURIComponent(request.sessionId)}/jobs/${encodeURIComponent(request.jobId)}/progress`, apiUrl);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        completed: request.completed,
        total: request.total,
        ...(request.unit !== undefined ? { unit: request.unit } : {}),
        ...(request.message !== undefined ? { message: request.message } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(`Progress report failed: ${error.message}`);
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = await response.json();
      if (typeof body?.error === 'string') detail = body.error;
    } catch { /* retain status */ }
    throw new Error(`Progress report failed: ${detail}`);
  }
  return response.json();
}

export async function reportJobProgress(argv, options = {}) {
  const writeStdout = options.writeStdout || (message => console.log(message));
  const writeStderr = options.writeStderr || (message => console.error(message));
  let request;
  try { request = parseProgressArgs(argv); }
  catch (error) {
    writeStderr(error.message);
    return 2;
  }
  try {
    const result = options.report
      ? await options.report(request)
      : await postProgress(loopbackApiUrl(), request);
    writeStdout(JSON.stringify(result));
    return 0;
  } catch (error) {
    writeStderr(safeError(error));
    return 1;
  }
}

function ownIdentity() {
  try { return readProcessIdentity(process.pid); }
  catch { return null; }
}

function childIdentity(pid) {
  try { return readProcessIdentity(pid); }
  catch { return null; }
}

function safeError(error) {
  return String(error?.message || error || 'unknown error').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 512);
}

function validateRunnerFiles(registration) {
  const { job, manifest_path: manifestPath, log_path: logPath } = registration;
  if (dirname(manifestPath) !== dirname(logPath)
      || basename(dirname(manifestPath)) !== job.id
      || basename(manifestPath) !== 'receipt.json'
      || basename(logPath) !== 'job.log') {
    throw new Error('Job registration returned unexpected runner paths; command was not started');
  }
  const manifestInfo = lstatSync(manifestPath);
  const logInfo = lstatSync(logPath);
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 64 * 1024
      || !logInfo.isFile() || logInfo.isSymbolicLink()) {
    throw new Error('Job registration returned unsafe runner files; command was not started');
  }
  const initial = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (initial?.version !== JOB_MANIFEST_VERSION || initial?.jobId !== job.id
      || initial?.sessionId !== job.session_id || initial?.phase !== 'registered') {
    throw new Error('Job registration receipt does not match the registered job; command was not started');
  }
}

export async function runTrackedCommand(argv, options = {}) {
  const writeStdout = options.writeStdout || (message => console.log(message));
  const writeStderr = options.writeStderr || (message => console.error(message));
  const writeManifest = options.writeManifest || writeJobManifestAtomic;
  let request;
  try {
    request = parseRunArgs(argv);
  } catch (error) {
    writeStderr(error.message);
    return 2;
  }

  let registration;
  try {
    registration = options.register
      ? await options.register({ ...request, cwd: process.cwd() })
      : await registerJob(loopbackApiUrl(), request);
    if (!registration?.job || typeof registration.job.id !== 'string'
        || !isAbsolute(registration.manifest_path || '') || !isAbsolute(registration.log_path || '')
        || !Array.isArray(registration.job.outputs)) {
      throw new Error('Job registration returned an invalid runner receipt; command was not started');
    }
    validateRunnerFiles(registration);
  } catch (error) {
    const detail = safeError(error);
    writeStderr(/command was not started/i.test(detail)
      ? detail
      : `Job registration failed; command was not started: ${detail}`);
    return 2;
  }

  const { job, manifest_path: manifestPath, log_path: logPath } = registration;
  const common = {
    version: JOB_MANIFEST_VERSION,
    jobId: job.id,
    sessionId: job.session_id,
    source: 'wrapped',
    title: job.title,
    cwd: job.cwd,
    outputs: job.outputs,
    registeredAt: job.started_at,
  };
  const wrapper = ownIdentity();
  try {
    writeManifest(manifestPath, {
      ...common,
      phase: 'starting',
      wrapperPid: process.pid,
      wrapperProcessStart: wrapper?.processStart ?? null,
      wrapperBootId: wrapper?.bootId ?? null,
    });
  } catch (error) {
    writeStderr(`Could not initialize job receipt; command was not started: ${safeError(error)}`);
    return 2;
  }

  let logFd;
  try {
    const before = lstatSync(logPath);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('registered log is not a regular file');
    logFd = openSync(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    const opened = fstatSync(logFd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('registered log identity changed');
  } catch (error) {
    if (logFd !== undefined) closeSync(logFd);
    writeStderr(`Could not open registered job log; command was not started: ${safeError(error)}`);
    return 2;
  }

  writeStdout(JSON.stringify({ jobId: job.id, logPath, manifestPath }));
  const startedAt = new Date().toISOString();
  let child;
  let runningIdentity = null;
  let outcome;
  try {
    child = spawn(request.command, request.args, {
      cwd: job.cwd,
      shell: false,
      detached: false,
      stdio: ['inherit', logFd, logFd],
      env: {
        ...process.env,
        CC_JOB_ID: job.id,
        CC_JOB_SESSION_ID: job.session_id,
      },
    });
    runningIdentity = Number.isInteger(child.pid) ? childIdentity(child.pid) : null;
    let runningReceiptError = null;
    if (Number.isInteger(child.pid)) {
      try {
        writeManifest(manifestPath, {
          ...common,
          phase: 'running',
          pid: child.pid,
          processStart: runningIdentity?.processStart ?? null,
          bootId: runningIdentity?.bootId ?? wrapper?.bootId ?? null,
          startedAt,
        });
      } catch (error) {
        runningReceiptError = error;
        try { child.kill('SIGTERM'); } catch { /* child may already be gone */ }
      }
    }

    const forwardedSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const forwarders = new Map(forwardedSignals.map(signal => [signal, () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(signal); } catch { /* child may already be gone */ }
      }
    }]));
    for (const [signal, forward] of forwarders) process.on(signal, forward);
    const startupFailureKillTimer = runningReceiptError
      ? setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* child may already be gone */ }
          }
        }, Number.isFinite(options.startupFailureKillGraceMs)
          ? Math.max(10, options.startupFailureKillGraceMs)
          : 2_000)
      : null;
    outcome = await new Promise(resolveOutcome => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        resolveOutcome(value);
      };
      child.once('error', error => finish({ exitCode: 127, signal: null, error }));
      child.once('close', (exitCode, signal) => finish({ exitCode, signal, error: null }));
    });
    if (startupFailureKillTimer) clearTimeout(startupFailureKillTimer);
    for (const [signal, forward] of forwarders) process.removeListener(signal, forward);
    if (runningReceiptError) {
      outcome.error = runningReceiptError;
      // Even if the child handles TERM by exiting zero, failure to establish
      // its running receipt means the runner did not start cleanly.
      if (outcome.signal === null && outcome.exitCode === 0) outcome.exitCode = 125;
    }
  } catch (error) {
    outcome = { exitCode: 127, signal: null, error };
  }

  if (outcome.error) {
    try { writeFileSync(logFd, `cc-job: ${safeError(outcome.error)}\n`, 'utf8'); } catch { /* receipt still records it */ }
  }
  closeSync(logFd);
  const finishedAt = new Date().toISOString();
  const exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
  const signal = typeof outcome.signal === 'string' ? outcome.signal : null;
  try {
    writeManifest(manifestPath, {
      ...common,
      phase: 'terminal',
      pid: Number.isInteger(child?.pid) ? child.pid : null,
      processStart: runningIdentity?.processStart ?? null,
      bootId: runningIdentity?.bootId ?? wrapper?.bootId ?? null,
      startedAt,
      finishedAt,
      exitCode: exitCode ?? (signal ? null : 1),
      signal,
      error: outcome.error ? safeError(outcome.error) : null,
    });
  } catch (error) {
    writeStderr(`Command ended but its terminal receipt could not be written: ${safeError(error)}`);
    return exitCode ?? (signal ? 1 : 125);
  }

  if (signal) {
    // Restore normal signal semantics for callers after the durable terminal
    // receipt has been committed.
    if (options.resignal !== false) {
      try { process.kill(process.pid, signal); }
      catch { return 1; }
    }
    return 1;
  }
  return exitCode ?? 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  let code;
  if (argv[0] === 'run') code = await runTrackedCommand(argv);
  else if (argv[0] === 'progress') code = await reportJobProgress(argv);
  else {
    console.error(USAGE);
    code = 2;
  }
  process.exitCode = code;
}
