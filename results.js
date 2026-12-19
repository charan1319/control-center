import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const INDEX_CHUNK_BYTES = 256 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_RESULT_PATH = 8192;

export class ResultsError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ResultsError';
    this.statusCode = statusCode;
  }
}

function unwrapPath(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value.at(-1);
    if ((first === '`' && last === '`') || (first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = value.slice(1, -1).trim();
    }
  }
  return value;
}

/** Resolve one named result exactly as the existing download endpoints do. */
export function canonicalResultPath(session, rawPath, options = {}) {
  let value = unwrapPath(rawPath);
  if (!value || value.length > MAX_RESULT_PATH || value.includes('\0')) {
    throw new ResultsError('A non-empty file path is required');
  }
  // Template/example markers are not real file names and should never become
  // durable offers merely because an assistant explained the convention.
  if (/[<>]/.test(value)) throw new ResultsError('The result path is not a concrete file path');
  const userHome = options.homeDir ?? homedir();
  if (value === '~' || value.startsWith('~/')) value = join(userHome, value.slice(1));
  const cwd = session?.cwd || options.defaultCwd || process.cwd();
  return resolve(cwd, value);
}

// An offer has to occupy its own assistant-text line. Fenced examples remain
// ordinary prose. Both Markdown fence forms are accepted, including longer
// closing fences.
export function extractDownloadMarkers(text) {
  if (typeof text !== 'string' || !text) return [];
  const paths = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const token = fenceMatch[1];
      if (!fence) fence = { char: token[0], length: token.length };
      else if (token[0] === fence.char && token.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const marker = line.match(/^[ \t]*Download:[ \t]+(\S.*?)[ \t]*$/);
    if (!marker) continue;
    const path = unwrapPath(marker[1]);
    if (!path || path.length > MAX_RESULT_PATH || path.includes('\0') || /[<>]/.test(path)) continue;
    paths.push(path);
  }
  return paths;
}

/** Return only model-authored assistant text from one Claude or Codex record. */
export function assistantTextFromRecord(record) {
  if (!record || typeof record !== 'object') return [];
  if (record.isSidechain === true) return [];
  if (record.type === 'assistant' && record.message?.role === 'assistant') {
    const content = record.message?.content;
    if (!Array.isArray(content)) return [];
    return content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text);
  }
  if (record.type === 'response_item'
      && record.payload?.type === 'message'
      && record.payload?.role === 'assistant'
      && Array.isArray(record.payload.content)) {
    return record.payload.content
      .filter(block => (block?.type === 'output_text' || block?.type === 'text') && typeof block.text === 'string')
      .map(block => block.text);
  }
  return [];
}

function readRange(filePath, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function sourceIdentity(filePath) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const stat = fstatSync(fd);
      return {
        dev: String(stat.dev),
        ino: String(stat.ino),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseLine(line, onRecord) {
  if (!line.length || line.length > MAX_RECORD_BYTES) return;
  try { onRecord(JSON.parse(line.toString('utf8'))); } catch { /* a partial or malformed JSONL record is not evidence */ }
}

function consumeChunk(previous, dropping, chunk, onRecord) {
  let buffer = previous.length ? Buffer.concat([previous, chunk]) : chunk;
  let start = 0;

  if (dropping) {
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) return { remainder: Buffer.alloc(0), dropping: true };
    start = newline + 1;
    dropping = false;
  }

  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline < 0) break;
    let end = newline;
    if (end > start && buffer[end - 1] === 0x0d) end -= 1;
    parseLine(buffer.subarray(start, end), onRecord);
    start = newline + 1;
  }

  const remainder = buffer.subarray(start);
  if (remainder.length > MAX_RECORD_BYTES) return { remainder: Buffer.alloc(0), dropping: true };
  return { remainder: Buffer.from(remainder), dropping };
}

function parseCompleteRemainder(remainder, onRecord) {
  // A stopped transcript is occasionally missing its final newline. JSON.parse
  // is the completeness test; the bytes stay buffered so a later newline or
  // append remains harmless through the catalog's primary key.
  parseLine(remainder, onRecord);
}

function timestampOrNow(value) {
  if (typeof value === 'string' && value.trim()) return value;
  return new Date().toISOString();
}

export function createResultsStore(database, options = {}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.exec !== 'function') {
    throw new TypeError('createResultsStore requires an open better-sqlite3 Database');
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS session_results (
      session_id      TEXT NOT NULL,
      path            TEXT NOT NULL,
      offered         INTEGER NOT NULL DEFAULT 0 CHECK (offered IN (0, 1)),
      pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      job_output      INTEGER NOT NULL DEFAULT 0 CHECK (job_output IN (0, 1)),
      offered_at      TEXT,
      pinned_at       TEXT,
      job_id          TEXT,
      job_label       TEXT,
      discovered_at   TEXT NOT NULL,
      PRIMARY KEY (session_id, path),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_session_results_order
      ON session_results(session_id, pinned DESC, discovered_at DESC, path);
  `);

  const insertOffered = database.prepare(`
    INSERT INTO session_results
      (session_id, path, offered, pinned, job_output, offered_at, discovered_at)
    VALUES (@session_id, @path, 1, 0, 0, @offered_at, @discovered_at)
    ON CONFLICT(session_id, path) DO UPDATE SET
      offered = 1,
      offered_at = COALESCE(session_results.offered_at, excluded.offered_at)
  `);
  const insertPinned = database.prepare(`
    INSERT INTO session_results
      (session_id, path, offered, pinned, job_output, pinned_at, discovered_at)
    VALUES (@session_id, @path, 0, 1, 0, @pinned_at, @discovered_at)
    ON CONFLICT(session_id, path) DO UPDATE SET
      pinned = 1,
      pinned_at = COALESCE(session_results.pinned_at, excluded.pinned_at)
  `);
  const insertJob = database.prepare(`
    INSERT INTO session_results
      (session_id, path, offered, pinned, job_output, job_id, job_label, discovered_at)
    VALUES (@session_id, @path, 0, 0, 1, @job_id, @job_label, @discovered_at)
    ON CONFLICT(session_id, path) DO UPDATE SET
      job_output = 1,
      job_id = COALESCE(excluded.job_id, session_results.job_id),
      job_label = COALESCE(excluded.job_label, session_results.job_label)
  `);
  const clearPin = database.prepare(`
    UPDATE session_results SET pinned = 0, pinned_at = NULL
    WHERE session_id = ? AND path = ?
  `);
  const deleteUnreferenced = database.prepare(`
    DELETE FROM session_results
    WHERE session_id = ? AND path = ? AND offered = 0 AND pinned = 0 AND job_output = 0
  `);
  const listRows = database.prepare(`
    SELECT session_id, path, offered, pinned, job_output, offered_at, pinned_at,
           job_id, job_label, discovered_at
    FROM session_results
    WHERE session_id = ?
    ORDER BY pinned DESC, discovered_at DESC, path COLLATE NOCASE ASC
  `);
  const getRow = database.prepare(`
    SELECT session_id, path, offered, pinned, job_output, offered_at, pinned_at,
           job_id, job_label, discovered_at
    FROM session_results WHERE session_id = ? AND path = ?
  `);

  const indexStates = new Map();
  const now = options.now ?? (() => new Date().toISOString());
  const statFile = options.statSync ?? statSync;
  const accessFile = options.accessSync ?? accessSync;
  const homeDir = options.homeDir ?? homedir();
  const chunkBytes = Math.max(1024, options.indexChunkBytes ?? INDEX_CHUNK_BYTES);

  function canonicalPath(session, rawPath) {
    return canonicalResultPath(session, rawPath, { homeDir, defaultCwd: options.defaultCwd });
  }

  function rowToResult(row) {
    const sources = [];
    if (row.offered) sources.push('offered');
    if (row.pinned) sources.push('pinned');
    if (row.job_output) sources.push('job');
    return {
      sessionId: row.session_id,
      path: row.path,
      name: basename(row.path),
      sources,
      pinned: !!row.pinned,
      offeredAt: row.offered_at,
      pinnedAt: row.pinned_at,
      jobId: row.job_id,
      label: row.job_label,
      discoveredAt: row.discovered_at,
    };
  }

  function recordOffered(session, rawPath, offeredAt) {
    const path = canonicalPath(session, rawPath);
    const discoveredAt = timestampOrNow(offeredAt || now());
    insertOffered.run({ session_id: session.session_id, path, offered_at: discoveredAt, discovered_at: discoveredAt });
    return rowToResult(getRow.get(session.session_id, path));
  }

  function validatePinnable(path) {
    try {
      const stat = statFile(path);
      if (stat.isDirectory()) throw new ResultsError('That path is a directory, not a file');
      if (!stat.isFile()) throw new ResultsError('That path is not a regular file');
      accessFile(path, fsConstants.R_OK);
    } catch (error) {
      if (error instanceof ResultsError) throw error;
      if (error?.code === 'EACCES' || error?.code === 'EPERM') throw new ResultsError('That file is not readable by the server', 403);
      throw new ResultsError('File not found', 404);
    }
  }

  function pin(session, rawPath) {
    const path = canonicalPath(session, rawPath);
    validatePinnable(path);
    const pinnedAt = now();
    insertPinned.run({ session_id: session.session_id, path, pinned_at: pinnedAt, discovered_at: pinnedAt });
    return rowToResult(getRow.get(session.session_id, path));
  }

  function unpin(session, rawPath) {
    const path = canonicalPath(session, rawPath);
    clearPin.run(session.session_id, path);
    deleteUnreferenced.run(session.session_id, path);
    const row = getRow.get(session.session_id, path);
    return row ? rowToResult(row) : null;
  }

  function recordJobOutput(session, output) {
    const rawPath = typeof output === 'string' ? output : output?.path;
    const path = canonicalPath(session, rawPath);
    const discoveredAt = now();
    insertJob.run({
      session_id: session.session_id,
      path,
      job_id: typeof output?.jobId === 'string' ? output.jobId : null,
      job_label: typeof output?.label === 'string' ? output.label : null,
      discovered_at: discoveredAt,
    });
    return rowToResult(getRow.get(session.session_id, path));
  }

  function recordFromTranscript(session, record) {
    for (const text of assistantTextFromRecord(record)) {
      for (const path of extractDownloadMarkers(text)) {
        try { recordOffered(session, path, record.timestamp); } catch { /* malformed marker paths are ignored */ }
      }
    }
  }

  function initializeIndex(session, identity) {
    const filePath = session.transcript;
    const desiredStart = Math.max(0, identity.size - chunkBytes);
    let tailStart = desiredStart;
    let tail = readRange(filePath, desiredStart, identity.size - desiredStart);
    if (desiredStart > 0) {
      const newline = tail.indexOf(0x0a);
      if (newline < 0) {
        tailStart = identity.size;
        tail = Buffer.alloc(0);
      } else {
        tailStart = desiredStart + newline + 1;
        tail = tail.subarray(newline + 1);
      }
    }
    const onRecord = record => recordFromTranscript(session, record);
    const consumed = consumeChunk(Buffer.alloc(0), false, tail, onRecord);
    parseCompleteRemainder(consumed.remainder, onRecord);
    const state = {
      filePath,
      dev: identity.dev,
      ino: identity.ino,
      mtimeMs: identity.mtimeMs,
      appendOffset: identity.size,
      appendCarry: consumed.remainder,
      appendDropping: consumed.dropping,
      tailStart,
      backfillOffset: 0,
      backfillCarry: Buffer.alloc(0),
      backfillDropping: false,
    };
    indexStates.set(session.session_id, state);
    return state;
  }

  function indexSession(session) {
    if (!session?.session_id || !session.transcript) {
      indexStates.delete(session?.session_id);
      return { indexing: false };
    }
    const identity = sourceIdentity(session.transcript);
    if (!identity) {
      indexStates.delete(session.session_id);
      return { indexing: false };
    }

    let state = indexStates.get(session.session_id);
    const identityChanged = !state
      || state.filePath !== session.transcript
      || state.dev !== identity.dev
      || state.ino !== identity.ino
      || identity.size < state.appendOffset
      || (identity.size === state.appendOffset && identity.mtimeMs !== state.mtimeMs);
    if (identityChanged) state = initializeIndex(session, identity);
    else if (identity.size > state.appendOffset) {
      const length = Math.min(chunkBytes, identity.size - state.appendOffset);
      const chunk = readRange(session.transcript, state.appendOffset, length);
      const onRecord = record => recordFromTranscript(session, record);
      const consumed = consumeChunk(state.appendCarry, state.appendDropping, chunk, onRecord);
      state.appendOffset += chunk.length;
      state.appendCarry = consumed.remainder;
      state.appendDropping = consumed.dropping;
      state.mtimeMs = identity.mtimeMs;
      if (state.appendOffset === identity.size) parseCompleteRemainder(state.appendCarry, onRecord);
    }

    if (state.backfillOffset < state.tailStart) {
      const length = Math.min(chunkBytes, state.tailStart - state.backfillOffset);
      const chunk = readRange(session.transcript, state.backfillOffset, length);
      const onRecord = record => recordFromTranscript(session, record);
      const consumed = consumeChunk(state.backfillCarry, state.backfillDropping, chunk, onRecord);
      state.backfillOffset += chunk.length;
      state.backfillCarry = consumed.remainder;
      state.backfillDropping = consumed.dropping;
      if (state.backfillOffset === state.tailStart) parseCompleteRemainder(state.backfillCarry, onRecord);
    }

    state.mtimeMs = identity.mtimeMs;
    return { indexing: state.appendOffset < identity.size || state.backfillOffset < state.tailStart };
  }

  return {
    canonicalPath,
    indexSession,
    list(sessionId) { return listRows.all(sessionId).map(rowToResult); },
    get(sessionId, path) {
      const row = getRow.get(sessionId, path);
      return row ? rowToResult(row) : null;
    },
    recordOffered,
    recordJobOutput,
    pin,
    unpin,
    // The database belongs to the caller. close() only releases incremental
    // transcript cursors and must never close the shared application handle.
    close() { indexStates.clear(); },
  };
}

function requireSession(getSession, id) {
  const session = getSession(id);
  if (!session) throw new ResultsError('Session not found', 404);
  return session;
}

/**
 * Register the Results shelf routes.
 *
 * getJobOutputs(sessionId, session) -> [{ path, jobId?, label? }]
 * getOpenCodeOffers(sessionId, session) -> [{ path, offeredAt? }] | [path]
 */
export function registerResultsRoutes(fastify, {
  store,
  getSession,
  getJobOutputs = () => [],
  getOpenCodeOffers = () => [],
} = {}) {
  if (!fastify || typeof fastify.get !== 'function') throw new TypeError('A Fastify instance is required');
  if (!store || typeof store.list !== 'function') throw new TypeError('A Results store is required');
  if (typeof getSession !== 'function') throw new TypeError('getSession is required');

  fastify.get('/api/sessions/:id/results', async (request, reply) => {
    let session;
    try { session = requireSession(getSession, request.params.id); }
    catch (error) { return reply.status(error.statusCode || 500).send({ error: error.message }); }

    let indexing = false;
    try {
      indexing = !!store.indexSession(session).indexing;
      const [jobOutputs, openCodeOffers] = await Promise.all([
        Promise.resolve(getJobOutputs(session.session_id, session)),
        Promise.resolve(getOpenCodeOffers(session.session_id, session)),
      ]);
      for (const output of Array.isArray(jobOutputs) ? jobOutputs : []) {
        try { store.recordJobOutput(session, output); } catch { /* one bad manifest path cannot hide the shelf */ }
      }
      for (const offer of Array.isArray(openCodeOffers) ? openCodeOffers : []) {
        try {
          store.recordOffered(
            session,
            typeof offer === 'string' ? offer : offer?.path,
            typeof offer === 'object' ? offer?.offeredAt : undefined,
          );
        } catch { /* adapters may return a stale or malformed marker */ }
      }
      return { results: store.list(session.session_id), indexing };
    } catch (error) {
      request.log?.error?.({ err: error }, 'results catalog refresh failed');
      return reply.status(500).send({ error: 'Could not refresh session results' });
    }
  });

  fastify.post('/api/sessions/:id/results/pins', async (request, reply) => {
    let session;
    try {
      session = requireSession(getSession, request.params.id);
      const result = store.pin(session, request.body?.path);
      return reply.status(201).send({ result });
    } catch (error) {
      return reply.status(error.statusCode || 500).send({ error: error.message || 'Could not pin result' });
    }
  });

  fastify.delete('/api/sessions/:id/results/pins', async (request, reply) => {
    try {
      const session = requireSession(getSession, request.params.id);
      const result = store.unpin(session, request.body?.path);
      return { ok: true, result };
    } catch (error) {
      return reply.status(error.statusCode || 500).send({ error: error.message || 'Could not unpin result' });
    }
  });
}
