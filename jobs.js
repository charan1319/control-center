import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const JOB_MANIFEST_VERSION = 1;
export const MAX_JOB_TITLE_LENGTH = 256;
export const MAX_JOB_OUTPUTS = 32;
export const MAX_JOB_LOG_BYTES = 128 * 1024;
export const MAX_JOB_PROGRESS_VALUE = 1_000_000_000_000;

const DEFAULT_JOB_LOG_BYTES = 32 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PROGRESS_UNIT_LENGTH = 64;
const MAX_PROGRESS_MESSAGE_LENGTH = 512;
const STARTING_GRACE_MS = 5 * 60 * 1000;
const JOB_ID_RE = /^job-[0-9a-f]{8}-[0-9a-f-]{27,}$/i;
const JOB_STATUSES = new Set(['starting', 'running', 'completed', 'failed', 'interrupted', 'unknown']);

export class JobError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'JobError';
    this.statusCode = statusCode;
  }
}

function isoNow() {
  return new Date().toISOString();
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value, max, { empty = false } = {}) {
  return typeof value === 'string'
    && value.length <= max
    && !value.includes('\0')
    && (empty || value.length > 0);
}

function validateSessionId(value) {
  if (!boundedString(value, 512)) throw new JobError('Invalid session id');
  return value;
}

function validateTitle(value) {
  if (!boundedString(value, MAX_JOB_TITLE_LENGTH)) throw new JobError(`Title must be 1-${MAX_JOB_TITLE_LENGTH} characters`);
  const title = value.trim();
  if (!title) throw new JobError('Title cannot be blank');
  return title;
}

function canonicalDirectory(value) {
  if (!boundedString(value, MAX_PATH_LENGTH) || !isAbsolute(value)) {
    throw new JobError('cwd must be an absolute directory path');
  }
  let canonical;
  try {
    canonical = realpathSync(value);
    if (!statSync(canonical).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new JobError('cwd must name an existing directory');
  }
  return canonical;
}

function normalizeOutputs(outputs, cwd) {
  if (outputs === undefined) return [];
  if (!Array.isArray(outputs) || outputs.length > MAX_JOB_OUTPUTS) {
    throw new JobError(`outputs must be an array of at most ${MAX_JOB_OUTPUTS} paths`);
  }
  const normalized = [];
  const seen = new Set();
  for (const output of outputs) {
    if (!boundedString(output, MAX_PATH_LENGTH)) throw new JobError('Each output must be a non-empty bounded path');
    const value = output.trim();
    if (!value) throw new JobError('Each output must be a non-empty bounded path');
    const expanded = value === '~' ? homedir() : (value.startsWith('~/') ? join(homedir(), value.slice(2)) : value);
    const path = resolve(cwd, expanded);
    if (path.length > MAX_PATH_LENGTH) throw new JobError('An output path is too long');
    if (!seen.has(path)) {
      seen.add(path);
      normalized.push(path);
    }
  }
  return normalized;
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function parseProcStatStart(stat) {
  const close = stat.lastIndexOf(')');
  const fields = close === -1 ? [] : stat.slice(close + 1).trim().split(/\s+/);
  const processStart = fields[19]; // Linux /proc/<pid>/stat field 22
  if (!/^\d+$/.test(processStart || '')) throw new JobError('Process start fingerprint is unavailable', 409);
  return processStart;
}

/** Read-only Linux identity used to distinguish a live process from PID reuse. */
export function readProcessIdentity(pid, { procRoot = '/proc' } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) throw new JobError('pid must be a positive integer');
  try {
    const processStart = parseProcStatStart(readFileSync(join(procRoot, String(pid), 'stat'), 'utf8'));
    const bootId = readFileSync(join(procRoot, 'sys/kernel/random/boot_id'), 'utf8').trim();
    if (!boundedString(bootId, 128)) throw new Error('bad boot id');
    const cwd = realpathSync(readlinkSync(join(procRoot, String(pid), 'cwd')));
    return { pid, processStart, bootId, cwd };
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('Process identity is unavailable', 409);
  }
}

export function processIdentityMatches(identity, { procRoot = '/proc' } = {}) {
  if (!identity || !identity.processStart || !identity.bootId) return false;
  try {
    const current = readProcessIdentity(Number(identity.pid), { procRoot });
    return current.processStart === String(identity.processStart) && current.bootId === identity.bootId;
  } catch {
    return false;
  }
}

/** Atomic same-directory replace: terminal receipts survive a Control Center restart. */
export function writeJobManifestAtomic(manifestPath, manifest) {
  if (!isAbsolute(manifestPath) || !plainObject(manifest)) throw new JobError('Invalid manifest write');
  const serialized = `${JSON.stringify(manifest)}\n`;
  if (Buffer.byteLength(serialized) > MAX_MANIFEST_BYTES) throw new JobError('Job manifest is too large');
  const temp = join(dirname(manifestPath), `.${basename(manifestPath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, manifestPath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function strictManifest(row) {
  if (!row.manifest_path) return null;
  try {
    const info = lstatSync(row.manifest_path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MANIFEST_BYTES) return null;
    const value = JSON.parse(readFileSync(row.manifest_path, 'utf8'));
    if (!plainObject(value) || value.version !== JOB_MANIFEST_VERSION || value.jobId !== row.id || value.sessionId !== row.session_id) return null;
    if (!['registered', 'starting', 'running', 'terminal'].includes(value.phase)) return null;
    if (value.source !== 'wrapped' || value.title !== row.title || value.cwd !== row.cwd) return null;
    if (JSON.stringify(value.outputs) !== JSON.stringify(parseOutputs(row.outputs_json))) return null;
    if (!boundedString(value.registeredAt, 64) || !Number.isFinite(Date.parse(value.registeredAt))) return null;
    if (value.phase === 'starting') {
      if (!Number.isInteger(value.wrapperPid) || value.wrapperPid <= 0) return null;
      if (value.wrapperProcessStart !== null && !/^\d+$/.test(value.wrapperProcessStart || '')) return null;
      if (value.wrapperBootId !== null && !boundedString(value.wrapperBootId, 128)) return null;
    }
    if (value.phase === 'running') {
      if (!Number.isInteger(value.pid) || value.pid <= 0 || !/^\d+$/.test(value.processStart || '')) return null;
      if (!boundedString(value.bootId, 128) || !boundedString(value.startedAt, 64) || !Number.isFinite(Date.parse(value.startedAt))) return null;
    }
    if (value.phase === 'terminal') {
      const codeValid = Number.isInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255;
      const signalValid = typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal);
      if (codeValid === signalValid) return null;
      if (!boundedString(value.startedAt, 64) || !Number.isFinite(Date.parse(value.startedAt))) return null;
      if (!boundedString(value.finishedAt, 64) || !Number.isFinite(Date.parse(value.finishedAt))) return null;
      if (value.pid !== null && (!Number.isInteger(value.pid) || value.pid <= 0)) return null;
      if (value.processStart !== null && !/^\d+$/.test(value.processStart || '')) return null;
      if (value.bootId !== null && !boundedString(value.bootId, 128)) return null;
    }
    return value;
  } catch {
    return null;
  }
}

function parseOutputs(value) {
  try {
    const outputs = JSON.parse(value);
    return Array.isArray(outputs) ? outputs.filter(path => boundedString(path, MAX_PATH_LENGTH)) : [];
  } catch {
    return [];
  }
}

function runtimeSeconds(startedAt, finishedAt) {
  if (!startedAt) return 0;
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, Math.floor((end - start) / 1000));
}

function safeLogUpdatedAt(row) {
  if (!row.log_path || row.log_dev === null || row.log_ino === null) return null;
  let fd;
  try {
    const before = lstatSync(row.log_path);
    if (!before.isFile() || before.isSymbolicLink()
        || String(before.dev) !== row.log_dev || String(before.ino) !== row.log_ino) return null;
    fd = openSync(row.log_path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile() || String(opened.dev) !== row.log_dev || String(opened.ino) !== row.log_ino) return null;
    const value = opened.mtime.toISOString();
    return Number.isFinite(Date.parse(value)) ? value : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function presentRow(row) {
  return {
    id: row.id,
    title: row.title,
    session_id: row.session_id,
    source: row.source,
    status: row.status,
    cwd: row.cwd,
    pid: row.pid ?? null,
    process_start: row.process_start ?? null,
    boot_id: row.boot_id ?? null,
    started_at: row.started_at,
    tracked_since: row.created_at,
    finished_at: row.finished_at ?? null,
    runtime_seconds: runtimeSeconds(row.started_at, row.finished_at),
    exit_code: row.exit_code ?? null,
    signal: row.signal ?? null,
    log_path: row.log_path ?? null,
    log_updated_at: safeLogUpdatedAt(row),
    outputs: parseOutputs(row.outputs_json),
    progress: Number.isSafeInteger(row.progress_completed) && Number.isSafeInteger(row.progress_total)
      ? {
          completed: row.progress_completed,
          total: row.progress_total,
          unit: row.progress_unit ?? null,
          message: row.progress_message ?? null,
          reported_at: row.progress_reported_at,
        }
      : null,
  };
}

function normalizeProgress({ completed, total, unit, message }) {
  if (!Number.isSafeInteger(completed) || completed < 0 || completed > MAX_JOB_PROGRESS_VALUE) {
    throw new JobError(`completed must be an integer from 0 to ${MAX_JOB_PROGRESS_VALUE}`);
  }
  if (!Number.isSafeInteger(total) || total < 1 || total > MAX_JOB_PROGRESS_VALUE) {
    throw new JobError(`total must be an integer from 1 to ${MAX_JOB_PROGRESS_VALUE}`);
  }
  if (completed > total) throw new JobError('completed cannot exceed total');
  if (unit !== undefined && !boundedString(unit, MAX_PROGRESS_UNIT_LENGTH, { empty: true })) {
    throw new JobError(`unit must be at most ${MAX_PROGRESS_UNIT_LENGTH} characters`);
  }
  if (message !== undefined && !boundedString(message, MAX_PROGRESS_MESSAGE_LENGTH, { empty: true })) {
    throw new JobError(`message must be at most ${MAX_PROGRESS_MESSAGE_LENGTH} characters`);
  }
  return {
    completed,
    total,
    unit: unit?.trim() || null,
    message: message?.trim() || null,
  };
}

function canonicalExistingLog(logPath) {
  if (!boundedString(logPath, MAX_PATH_LENGTH) || !isAbsolute(logPath)) {
    throw new JobError('logPath must be an absolute path to an existing regular file');
  }
  try {
    const canonical = realpathSync(logPath);
    const info = lstatSync(canonical);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('not a regular file');
    return { path: canonical, dev: String(info.dev), ino: String(info.ino) };
  } catch {
    throw new JobError('logPath must be an existing regular file');
  }
}

export class JobStore {
  constructor(database, { jobsRoot, procRoot = '/proc' }) {
    if (!database?.prepare || !database?.exec) throw new TypeError('JobStore requires a better-sqlite3 database');
    if (!boundedString(jobsRoot, MAX_PATH_LENGTH) || !isAbsolute(jobsRoot)) throw new TypeError('jobsRoot must be an absolute path');
    this.database = database;
    this.procRoot = procRoot;
    mkdirSync(resolve(jobsRoot), { recursive: true, mode: 0o700 });
    this.jobsRoot = realpathSync(resolve(jobsRoot));
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        title         TEXT NOT NULL,
        cwd           TEXT NOT NULL,
        source        TEXT NOT NULL CHECK(source IN ('wrapped','attached')),
        status        TEXT NOT NULL CHECK(status IN ('starting','running','completed','failed','interrupted','unknown')),
        pid           INTEGER,
        process_start TEXT,
        boot_id       TEXT,
        started_at    TEXT NOT NULL,
        finished_at   TEXT,
        exit_code     INTEGER,
        signal        TEXT,
        log_path      TEXT,
        log_dev       TEXT,
        log_ino       TEXT,
        manifest_path TEXT,
        outputs_json  TEXT NOT NULL DEFAULT '[]',
        progress_completed INTEGER,
        progress_total INTEGER,
        progress_unit TEXT,
        progress_message TEXT,
        progress_reported_at TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_session_started ON jobs(session_id, started_at DESC);
    `);
    // Existing installations receive only additive nullable columns. Each
    // ALTER is independent so an interrupted prior migration is safe.
    for (const definition of [
      'progress_completed INTEGER',
      'progress_total INTEGER',
      'progress_unit TEXT',
      'progress_message TEXT',
      'progress_reported_at TEXT',
    ]) {
      try { this.database.exec(`ALTER TABLE jobs ADD COLUMN ${definition}`); } catch { /* already present */ }
    }
    this.insert = this.database.prepare(`
      INSERT INTO jobs (id,session_id,title,cwd,source,status,pid,process_start,boot_id,
        started_at,finished_at,exit_code,signal,log_path,log_dev,log_ino,manifest_path,
        outputs_json,created_at,updated_at)
      VALUES (@id,@session_id,@title,@cwd,@source,@status,@pid,@process_start,@boot_id,
        @started_at,@finished_at,@exit_code,@signal,@log_path,@log_dev,@log_ino,@manifest_path,
        @outputs_json,@created_at,@updated_at)
    `);
    this.selectSession = this.database.prepare('SELECT * FROM jobs WHERE session_id=? ORDER BY started_at DESC, id DESC');
    this.selectOne = this.database.prepare('SELECT * FROM jobs WHERE session_id=? AND id=?');
    this.selectAttachedIdentity = this.database.prepare(`
      SELECT * FROM jobs WHERE session_id=? AND source='attached' AND pid=?
        AND process_start=? AND boot_id=? ORDER BY created_at DESC LIMIT 1
    `);
    this.updateLifecycle = this.database.prepare(`
      UPDATE jobs SET status=@status, pid=@pid, process_start=@process_start, boot_id=@boot_id,
        started_at=@started_at, finished_at=@finished_at, exit_code=@exit_code, signal=@signal,
        updated_at=@updated_at WHERE id=@id
    `);
    this.updateProgress = this.database.prepare(`
      UPDATE jobs SET progress_completed=@completed, progress_total=@total,
        progress_unit=@unit, progress_message=@message, progress_reported_at=@reported_at,
        updated_at=@reported_at
      WHERE session_id=@session_id AND id=@id
    `);
    this.deleteOne = this.database.prepare('DELETE FROM jobs WHERE session_id=? AND id=?');
  }

  registerWrapped({ sessionId, title, cwd, outputs = [] }) {
    validateSessionId(sessionId);
    const cleanTitle = validateTitle(title);
    const cleanCwd = canonicalDirectory(cwd);
    const cleanOutputs = normalizeOutputs(outputs, cleanCwd);
    const id = `job-${randomUUID()}`;
    const jobDir = join(this.jobsRoot, id);
    const logPath = join(jobDir, 'job.log');
    const manifestPath = join(jobDir, 'receipt.json');
    const now = isoNow();
    mkdirSync(jobDir, { mode: 0o700 });
    let logFd;
    try {
      logFd = openSync(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const logInfo = fstatSync(logFd);
      closeSync(logFd);
      logFd = undefined;
      writeJobManifestAtomic(manifestPath, {
        version: JOB_MANIFEST_VERSION,
        jobId: id,
        sessionId,
        phase: 'registered',
        source: 'wrapped',
        title: cleanTitle,
        cwd: cleanCwd,
        outputs: cleanOutputs,
        registeredAt: now,
      });
      this.insert.run({
        id, session_id: sessionId, title: cleanTitle, cwd: cleanCwd, source: 'wrapped', status: 'starting',
        pid: null, process_start: null, boot_id: null, started_at: now, finished_at: null,
        exit_code: null, signal: null, log_path: logPath, log_dev: String(logInfo.dev),
        log_ino: String(logInfo.ino), manifest_path: manifestPath, outputs_json: JSON.stringify(cleanOutputs),
        created_at: now, updated_at: now,
      });
    } catch (error) {
      if (logFd !== undefined) {
        try { closeSync(logFd); } catch { /* best effort */ }
      }
      try { rmSync(jobDir, { recursive: true, force: true }); } catch { /* best effort */ }
      throw error;
    }
    return { job: this.get(sessionId, id), manifest_path: manifestPath, log_path: logPath };
  }

  attach({ sessionId, title, pid, outputs = [], logPath = null }) {
    validateSessionId(sessionId);
    const cleanTitle = validateTitle(title);
    const identity = readProcessIdentity(pid, { procRoot: this.procRoot });
    const cleanCwd = canonicalDirectory(identity.cwd);
    const cleanOutputs = normalizeOutputs(outputs, cleanCwd);
    const log = logPath === null || logPath === undefined ? null : canonicalExistingLog(logPath);
    const existing = this.selectAttachedIdentity.get(sessionId, identity.pid, identity.processStart, identity.bootId);
    if (existing) return presentRow(this.reconcile(existing));
    const id = `job-${randomUUID()}`;
    const now = isoNow();
    this.insert.run({
      id, session_id: sessionId, title: cleanTitle, cwd: cleanCwd, source: 'attached', status: 'running',
      pid: identity.pid, process_start: identity.processStart, boot_id: identity.bootId,
      started_at: now, finished_at: null, exit_code: null, signal: null,
      log_path: log?.path ?? null, log_dev: log?.dev ?? null, log_ino: log?.ino ?? null,
      manifest_path: null, outputs_json: JSON.stringify(cleanOutputs), created_at: now, updated_at: now,
    });
    return this.get(sessionId, id);
  }

  reconcile(row) {
    if (!row) return null;
    if (row.source === 'attached') {
      const alive = processIdentityMatches({ pid: row.pid, processStart: row.process_start, bootId: row.boot_id }, { procRoot: this.procRoot });
      const status = alive ? 'running' : 'unknown';
      if (row.status !== status) {
        const next = {
          ...row,
          status,
          finished_at: alive ? null : (row.finished_at || isoNow()),
          updated_at: isoNow(),
        };
        this.updateLifecycle.run(next);
        return this.selectOne.get(row.session_id, row.id);
      }
      return row;
    }

    // A recorded terminal receipt is authoritative even if the receipt file is
    // later unavailable. It proves only how the OS process ended.
    if (row.status === 'completed' || row.status === 'failed') return row;
    const manifest = row.manifest_path && inside(this.jobsRoot, row.manifest_path) ? strictManifest(row) : null;
    let changes = null;
    if (manifest?.phase === 'terminal') {
      const exitCode = Number.isInteger(manifest.exitCode) ? manifest.exitCode : null;
      const signal = boundedString(manifest.signal, 32) ? manifest.signal : null;
      if ((exitCode === null) === (signal === null)) {
        changes = { status: 'unknown', finished_at: row.finished_at || isoNow() };
      } else {
        changes = {
          status: exitCode === 0 ? 'completed' : 'failed',
          pid: Number.isInteger(manifest.pid) ? manifest.pid : row.pid,
          process_start: boundedString(manifest.processStart, 64) ? manifest.processStart : row.process_start,
          boot_id: boundedString(manifest.bootId, 128) ? manifest.bootId : row.boot_id,
          started_at: boundedString(manifest.startedAt, 64) ? manifest.startedAt : row.started_at,
          finished_at: boundedString(manifest.finishedAt, 64) ? manifest.finishedAt : isoNow(),
          exit_code: exitCode,
          signal,
        };
      }
    } else if (manifest?.phase === 'running') {
      const identity = {
        pid: manifest.pid,
        processStart: manifest.processStart,
        bootId: manifest.bootId,
      };
      const alive = processIdentityMatches(identity, { procRoot: this.procRoot });
      changes = {
        status: alive ? 'running' : 'interrupted',
        pid: Number.isInteger(identity.pid) ? identity.pid : row.pid,
        process_start: boundedString(identity.processStart, 64) ? identity.processStart : row.process_start,
        boot_id: boundedString(identity.bootId, 128) ? identity.bootId : row.boot_id,
        started_at: boundedString(manifest.startedAt, 64) ? manifest.startedAt : row.started_at,
        finished_at: alive ? null : (row.finished_at || isoNow()),
      };
    } else if (manifest?.phase === 'starting') {
      const wrapperAlive = processIdentityMatches({
        pid: manifest.wrapperPid,
        processStart: manifest.wrapperProcessStart,
        bootId: manifest.wrapperBootId,
      }, { procRoot: this.procRoot });
      changes = { status: wrapperAlive ? 'starting' : 'interrupted', finished_at: wrapperAlive ? null : (row.finished_at || isoNow()) };
    } else if (!manifest || Date.now() - Date.parse(row.created_at) > STARTING_GRACE_MS) {
      changes = { status: 'unknown', finished_at: row.finished_at || isoNow() };
    }

    if (changes) {
      const next = { ...row, ...changes, updated_at: isoNow() };
      if (!JOB_STATUSES.has(next.status)) next.status = 'unknown';
      this.updateLifecycle.run(next);
      return this.selectOne.get(row.session_id, row.id);
    }
    return row;
  }

  list(sessionId) {
    validateSessionId(sessionId);
    return this.selectSession.all(sessionId).map(row => presentRow(this.reconcile(row)));
  }

  get(sessionId, jobId) {
    validateSessionId(sessionId);
    if (!JOB_ID_RE.test(jobId || '')) return null;
    const row = this.selectOne.get(sessionId, jobId);
    return row ? presentRow(this.reconcile(row)) : null;
  }

  listOutputPaths(sessionId) {
    return this.list(sessionId).flatMap(job => job.outputs.map(path => ({ path, jobId: job.id, label: job.title })));
  }

  readLog(sessionId, jobId, { bytes = DEFAULT_JOB_LOG_BYTES } = {}) {
    validateSessionId(sessionId);
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_JOB_LOG_BYTES) {
      throw new JobError(`bytes must be an integer from 1 to ${MAX_JOB_LOG_BYTES}`);
    }
    if (!JOB_ID_RE.test(jobId || '')) throw new JobError('Job not found', 404);
    const row = this.selectOne.get(sessionId, jobId);
    if (!row) throw new JobError('Job not found', 404);
    if (!row.log_path) throw new JobError('This job has no registered log', 404);
    if (row.source === 'wrapped' && !inside(this.jobsRoot, row.log_path)) throw new JobError('Registered log path is invalid', 409);

    let fd;
    try {
      const before = lstatSync(row.log_path);
      if (!before.isFile() || before.isSymbolicLink()) throw new JobError('Registered log is not a regular file', 409);
      if (String(before.dev) !== row.log_dev || String(before.ino) !== row.log_ino) {
        throw new JobError('Registered log file identity changed', 409);
      }
      fd = openSync(row.log_path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || String(info.dev) !== row.log_dev || String(info.ino) !== row.log_ino) {
        throw new JobError('Registered log file identity changed', 409);
      }
      const length = Math.min(bytes, info.size);
      const buffer = Buffer.alloc(length);
      if (length > 0) readSync(fd, buffer, 0, length, info.size - length);
      return { text: buffer.toString('utf8'), truncated: info.size > length, total_bytes: info.size };
    } catch (error) {
      if (error instanceof JobError) throw error;
      throw new JobError('Registered log is unavailable', 404);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  reportProgress(sessionId, jobId, value) {
    validateSessionId(sessionId);
    if (!JOB_ID_RE.test(jobId || '')) throw new JobError('Job not found', 404);
    const progress = normalizeProgress(value);
    const reportedAt = isoNow();
    const result = this.updateProgress.run({
      ...progress,
      reported_at: reportedAt,
      session_id: sessionId,
      id: jobId,
    });
    if (result.changes !== 1) throw new JobError('Job not found', 404);
    return this.get(sessionId, jobId);
  }

  remove(sessionId, jobId) {
    validateSessionId(sessionId);
    if (!JOB_ID_RE.test(jobId || '')) return false;
    // Deliberately leaves the process, log, receipt, and declared outputs alone.
    return this.deleteOne.run(sessionId, jobId).changes === 1;
  }
}

function exactBody(body, allowed) {
  if (!plainObject(body)) throw new JobError('Request body must be an object');
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new JobError(`Unexpected field: ${key}`);
  }
  return body;
}

function routeError(reply, error) {
  const status = error instanceof JobError ? error.statusCode : 500;
  return reply.status(status).send({ error: status === 500 ? 'Job tracking failed' : error.message });
}

/** Register only tracking/read routes. No endpoint launches, stops, or retries commands. */
export function registerJobRoutes(fastify, { store, getSession }) {
  if (!(store instanceof JobStore) || typeof getSession !== 'function') throw new TypeError('registerJobRoutes requires store and getSession');
  const requireSession = (id, reply) => {
    const session = getSession(id);
    if (!session) reply.status(404).send({ error: 'Session not found' });
    return session;
  };

  fastify.get('/api/sessions/:id/jobs', async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try { return { jobs: store.list(request.params.id) }; }
    catch (error) { return routeError(reply, error); }
  });

  fastify.get('/api/sessions/:id/jobs/:jobId/log', async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try {
      const query = request.query || {};
      for (const key of Object.keys(query)) if (key !== 'bytes') throw new JobError(`Unexpected query field: ${key}`);
      const bytes = query.bytes === undefined ? DEFAULT_JOB_LOG_BYTES : Number(query.bytes);
      return store.readLog(request.params.id, request.params.jobId, { bytes });
    } catch (error) { return routeError(reply, error); }
  });

  fastify.post('/api/sessions/:id/jobs/register', { bodyLimit: 65_536 }, async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try {
      const body = exactBody(request.body, new Set(['title', 'cwd', 'outputs']));
      const registered = store.registerWrapped({ sessionId: request.params.id, ...body });
      return reply.status(201).send(registered);
    } catch (error) { return routeError(reply, error); }
  });

  fastify.post('/api/sessions/:id/jobs/attach', { bodyLimit: 65_536 }, async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try {
      const body = exactBody(request.body, new Set(['title', 'pid', 'outputs', 'logPath']));
      const job = store.attach({ sessionId: request.params.id, ...body });
      return reply.status(201).send(job);
    } catch (error) { return routeError(reply, error); }
  });

  fastify.post('/api/sessions/:id/jobs/:jobId/progress', { bodyLimit: 4_096 }, async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try {
      const body = exactBody(request.body, new Set(['completed', 'total', 'unit', 'message']));
      return { job: store.reportProgress(request.params.id, request.params.jobId, body) };
    } catch (error) { return routeError(reply, error); }
  });

  fastify.delete('/api/sessions/:id/jobs/:jobId', async (request, reply) => {
    if (!requireSession(request.params.id, reply)) return;
    try {
      if (!store.remove(request.params.id, request.params.jobId)) return reply.status(404).send({ error: 'Job not found' });
      return { ok: true };
    } catch (error) { return routeError(reply, error); }
  });
}
