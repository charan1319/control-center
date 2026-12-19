import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  listSubagentTranscripts,
  readSubagentActivity,
  readSubagentMeta,
  readSubagentTask,
} from './transcript.js';

const DEFAULT_CACHE_TTL_MS = 750;
const DEFAULT_META_BYTES = 1024 * 1024;
const DEFAULT_TAIL_BYTES = 512 * 1024;
const MISSING_CLAUDE_FILE_RESCAN_MS = 5_000;
const CODEX_RUNNING_TURN = 'inProgress';
const CODEX_TERMINAL_TURNS = new Set(['completed', 'failed', 'interrupted']);
const CODEX_LOG_RECEIPT_LIMIT = 32;

function databaseColumns(database, table) {
  try { return new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)); }
  catch { return new Set(); }
}

function sqliteTimeMs(value) {
  if (!Number.isFinite(value)) return NaN;
  return value > 10_000_000_000 ? value : value * 1000;
}

function readFirstLine(filePath, maxBytes = DEFAULT_META_BYTES) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const chunks = [];
    let offset = 0;
    while (offset < maxBytes) {
      const size = Math.min(64 * 1024, maxBytes - offset);
      const buffer = Buffer.allocUnsafe(size);
      const read = readSync(fd, buffer, 0, size, offset);
      if (read === 0) break;
      const chunk = buffer.subarray(0, read);
      const newline = chunk.indexOf(0x0a);
      chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
      if (newline !== -1) return Buffer.concat(chunks).toString('utf8');
      offset += read;
    }
  } catch { /* unavailable */ }
  finally { try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ } }
  return null;
}

/** Read only the safe identity/linkage fields from a Codex rollout header. */
export function readCodexSessionMeta(filePath, maxBytes = DEFAULT_META_BYTES) {
  if (!filePath) return null;
  try {
    const record = JSON.parse(readFirstLine(filePath, maxBytes));
    if (record?.type !== 'session_meta' || typeof record.payload?.id !== 'string') return null;
    const source = record.payload.source;
    return {
      id: record.payload.id,
      isSubagent: source === 'subagent'
        || (source && typeof source === 'object' && source.subagent != null),
    };
  } catch { return null; }
}

/**
 * Preserve the boundary's turn identity and position so a stale projection
 * cannot hide a completion or revive an earlier turn after a child resumes.
 */
function readCodexTurnBoundary(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!filePath) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return null;
    const readSize = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);
    const read = readSync(fd, buffer, 0, readSize, size - readSize);
    const tail = buffer.subarray(0, read);
    const offset = size - readSize;
    let end = tail.length;
    while (end > 0) {
      const newline = tail.lastIndexOf(0x0a, end - 1);
      const start = newline + 1;
      const lineEnd = end;
      end = newline < 0 ? 0 : newline;
      // The first line may be a partial JSON record in a bounded tail.
      if (newline < 0 && offset > 0) break;
      const line = tail.subarray(start, lineEnd).toString('utf8');
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.type !== 'event_msg') continue;
      const payload = record.payload;
      const status = payload?.type === 'task_started' ? CODEX_RUNNING_TURN
        : payload?.type === 'task_complete' ? (payload.error ? 'failed' : 'completed')
          : payload?.type === 'turn_aborted' ? 'interrupted' : null;
      if (!status) continue;
      const timestamp = Date.parse(record.timestamp);
      return {
        status,
        turn_id: payload.turn_id || payload.turn_attribution?.turn_id || null,
        started_at_ms: status === CODEX_RUNNING_TURN && Number.isFinite(timestamp)
          ? timestamp : sqliteTimeMs(payload.started_at),
        start_precision_ms: status === CODEX_RUNNING_TURN && Number.isFinite(timestamp) ? 1 : 1000,
        at_ms: Number.isFinite(timestamp) ? timestamp
          : sqliteTimeMs(payload.completed_at ?? payload.started_at),
        byte_offset: offset + start,
        end_byte_offset: offset + lineEnd + (tail[lineEnd] === 0x0a ? 1 : 0),
        ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
      };
    }
  } catch { /* unavailable */ }
  finally { try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ } }
  return null;
}

export function readCodexTurnState(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  return readCodexTurnBoundary(filePath, maxBytes)?.status || null;
}

function reconcileCodexTurn(indexed, boundary) {
  if (!indexed) return boundary;
  if (!boundary) return indexed;
  if (indexed.turn_id && indexed.turn_id === boundary.turn_id) {
    // A terminal receipt for this exact turn defeats a lagged running receipt.
    return CODEX_TERMINAL_TURNS.has(indexed.status) ? indexed
      : CODEX_TERMINAL_TURNS.has(boundary.status) ? boundary
        : {
            ...indexed, ...boundary,
            started_at_ms: Number.isFinite(boundary.started_at_ms)
              ? boundary.started_at_ms : indexed.started_at_ms,
            start_precision_ms: Number.isFinite(boundary.started_at_ms)
              ? boundary.start_precision_ms : indexed.start_precision_ms,
          };
  }
  const indexedOffset = CODEX_TERMINAL_TURNS.has(indexed.status)
    ? indexed.end_byte_offset ?? indexed.byte_offset : indexed.byte_offset;
  const boundaryOffset = boundary.end_byte_offset;
  if (Number.isFinite(indexedOffset) && Number.isFinite(boundaryOffset)) {
    return boundaryOffset > indexedOffset ? boundary : indexed;
  }
  if (Number.isFinite(indexed.ordinal) && Number.isFinite(boundary.ordinal)) {
    return boundary.ordinal > indexed.ordinal ? boundary : indexed;
  }
  if (Number.isFinite(indexed.at_ms) && Number.isFinite(boundary.at_ms)) {
    // Indexed timestamps are whole seconds. A receipt inside that same second
    // does not establish a new turn unless an identity/position does so.
    if (boundary.at_ms >= indexed.at_ms + 1000) return boundary;
    if (indexed.at_ms > boundary.at_ms) return indexed;
  }
  // Legacy rows lack epoch ordering. Do not turn a terminal receipt into work
  // merely because the other source still has an unidentifiable start.
  if (CODEX_TERMINAL_TURNS.has(boundary.status)) return boundary;
  return indexed;
}

let linuxClockTicks;

/** A boot cutoff is authoritative only in the visible Linux host PID space. */
export function readCodexHostBoot({ platform = process.platform, readFile = readFileSync } = {}) {
  if (platform !== 'linux') return null;
  try {
    if (!['systemd', 'init'].includes(readFile('/proc/1/comm', 'utf8').trim())) return null;
    const seconds = Number(readFile('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1]);
    return Number.isFinite(seconds) && seconds > 0
      ? { startedAtMs: seconds * 1000, precisionMs: 1000 } : null;
  } catch { return null; }
}

/** A missing process is authoritative only when the host PID space is visible. */
function readCodexProcess(pid) {
  if (process.platform !== 'linux') return { state: 'unknown' };
  let hostVisible = false;
  try {
    if (!['systemd', 'init'].includes(readFileSync('/proc/1/comm', 'utf8').trim())) {
      return { state: 'unknown' };
    }
    hostVisible = true;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    const command = stat.slice(stat.indexOf('(') + 1, close);
    if (fields[0] === 'Z' || fields[0] === 'X' || command !== 'codex') return { state: 'dead' };
    if (linuxClockTicks === undefined) {
      try {
        linuxClockTicks = Number(execFileSync('getconf', ['CLK_TCK'], {
          encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
        }).trim()) || null;
      } catch { linuxClockTicks = null; }
    }
    const boot = Number(readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1]);
    const ticks = Number(fields[19]); // /proc stat field 22, after pid and comm.
    return {
      state: 'alive',
      startedAtMs: linuxClockTicks && Number.isFinite(boot) && Number.isFinite(ticks)
        ? (boot + ticks / linuxClockTicks) * 1000 : null,
      // btime is whole seconds and the start tick is itself a time interval.
      startedAtPrecisionMs: linuxClockTicks ? 1000 + 1000 / linuxClockTicks : null,
    };
  } catch (error) {
    return { state: hostVisible && (error.code === 'ENOENT' || error.code === 'ESRCH') ? 'dead' : 'unknown' };
  }
}

/**
 * Claude child transcripts are sidechains by design, so the root transcript
 * parser cannot classify them. Read only the newest meaningful child turn
 * boundary. A later user/tool result or assistant stream means a resumed child
 * is working again; an explicit final stop or interruption means it finished.
 */
export function readClaudeSubagentTurnState(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!filePath) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return null;
    const readSize = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);
    readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n');
    const start = size > readSize ? 1 : 0;
    for (let i = lines.length - 1; i >= start; i--) {
      if (!lines[i].trim()) continue;
      let record;
      try { record = JSON.parse(lines[i]); } catch { continue; }
      if (record?.type === 'queue-operation') continue;
      if (record?.type === 'user') {
        const content = record.message?.content;
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
            : '';
        return /^\[Request interrupted by user/.test(text.trim()) ? 'completed' : CODEX_RUNNING_TURN;
      }
      if (record?.type === 'tool_result') return CODEX_RUNNING_TURN;
      if (record?.type !== 'assistant' || !Array.isArray(record.message?.content)) continue;
      const stopReason = record.message.stop_reason;
      if (stopReason && stopReason !== 'tool_use') return 'completed';
      return CODEX_RUNNING_TURN;
    }
  } catch { /* unavailable */ }
  finally { try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ } }
  return null;
}

/**
 * Read the model that the child itself most recently reported. A registration
 * or spawn request is only intent; an assistant record is evidence of the
 * model that actually handled the turn.
 */
export function readClaudeReportedModel(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  return readLatestJsonlValue(filePath, maxBytes, record => {
    if (record?.type !== 'assistant') return null;
    const model = record.message?.model;
    return typeof model === 'string' && model.trim() && model !== '<synthetic>'
      ? model.trim()
      : null;
  });
}

/** The newest turn context is the Codex child's own actual model receipt. */
export function readCodexReportedModel(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  return readLatestJsonlValue(filePath, maxBytes, record => {
    if (record?.type !== 'turn_context') return null;
    const model = record.payload?.model;
    return typeof model === 'string' && model.trim() ? model.trim() : null;
  });
}

function readLatestJsonlValue(filePath, maxBytes, select) {
  if (!filePath) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return null;
    const readSize = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);
    readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n');
    // A bounded tail can begin in the middle of a JSON record.
    const start = size > readSize ? 1 : 0;
    for (let i = lines.length - 1; i >= start; i--) {
      if (!lines[i].trim()) continue;
      let record;
      try { record = JSON.parse(lines[i]); } catch { continue; }
      const value = select(record);
      if (value != null) return value;
    }
  } catch { /* unavailable */ }
  finally { try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ } }
  return null;
}

function readCodexTool(filePath, maxBytes = 128 * 1024) {
  if (!filePath) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return null;
    const readSize = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(readSize);
    readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n');
    const start = size > readSize ? 1 : 0;
    for (let i = lines.length - 1; i >= start; i--) {
      let record;
      try { record = JSON.parse(lines[i]); } catch { continue; }
      if (record?.type === 'event_msg' && [
        'task_started', 'task_complete', 'turn_aborted',
      ].includes(record.payload?.type)) return null;
      if (record?.type !== 'response_item') continue;
      const payload = record.payload;
      if ((payload?.type === 'function_call' || payload?.type === 'custom_tool_call')
          && typeof payload.name === 'string') {
        return { tool: payload.name, detail: '' };
      }
    }
  } catch { /* unavailable */ }
  finally { try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ } }
  return null;
}

function sourceIdentity(filePath) {
  if (!filePath) return null;
  try {
    const s = statSync(filePath);
    return `${filePath}:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch { return null; }
}

function derivedCodexHome(transcript) {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  const normalized = String(transcript || '').replaceAll('\\', '/');
  const index = normalized.lastIndexOf('/sessions/');
  if (index !== -1) return normalized.slice(0, index);
  return join(process.env.HOME || '/tmp', '.codex');
}

function versionedSqliteCandidates(codexHome, prefix) {
  let names;
  try { names = readdirSync(codexHome); } catch { return []; }
  return names
    .map(name => ({ name, match: new RegExp(`^${prefix}_(\\d+)\\.sqlite$`).exec(name) }))
    .filter(item => item.match)
    .sort((a, b) => Number(b.match[1]) - Number(a.match[1]))
    .map(item => join(codexHome, item.name));
}

function openReadonly(path) {
  if (!path) return null;
  try { return new Database(path, { readonly: true, fileMustExist: true }); }
  catch { return null; }
}

function hasColumns(database, table, required) {
  if (!database) return false;
  try {
    const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    return required.every(column => columns.has(column));
  } catch { return false; }
}

function directAndNestedRows(rows, rootId) {
  const byParent = new Map();
  for (const row of rows) {
    if (!row.parent_session_id) continue;
    const bucket = byParent.get(row.parent_session_id) || [];
    bucket.push(row);
    byParent.set(row.parent_session_id, bucket);
  }
  const out = [];
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const row of byParent.get(parent) || []) {
      if (seen.has(row.session_id)) continue;
      seen.add(row.session_id);
      out.push(row);
      queue.push(row.session_id);
    }
  }
  return out;
}

/** Presentation-only aggregation. It never writes either application DB. */
export class SubagentTracker {
  constructor({
    now = () => Date.now(),
    staleAfterMs = 30 * 60_000,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    getSessions = () => [],
    codexStatePath = null,
    codexHistoryPath = null,
    codexLogsPath = null,
    readCodexProcess: processReader = readCodexProcess,
    readCodexBoot: bootReader = readCodexHostBoot,
  } = {}) {
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.cacheTtlMs = cacheTtlMs;
    this.getSessions = getSessions;
    this.codexStatePath = codexStatePath;
    this.codexHistoryPath = codexHistoryPath;
    this.codexLogsPath = codexLogsPath;
    this.readCodexProcess = processReader;
    this.readCodexBoot = bootReader;
    this.cache = new Map();
    this.metaCache = new Map();
    this.codexDatabases = new Map();
    this.sessionsCache = null;
    this.claudeFileMaps = new Map();
    this.claudeChildCache = new Map();
    this.codexDetailCache = new Map();
  }

  invalidate(sessionId) {
    if (!sessionId) return;
    this.cache.delete(sessionId);
    this.claudeFileMaps.delete(sessionId);
    this.sessionsCache = null;
  }

  close() {
    for (const pair of this.codexDatabases.values()) {
      try { pair.state?.close(); } catch { /* already closed */ }
      try { pair.history?.close(); } catch { /* already closed */ }
      try { pair.logs?.close(); } catch { /* already closed */ }
    }
    this.codexDatabases.clear();
    this.cache.clear();
    this.metaCache.clear();
    this.claudeFileMaps.clear();
    this.claudeChildCache.clear();
    this.codexDetailCache.clear();
    this.sessionsCache = null;
  }

  snapshot(session) {
    if (!session || session.parent_session_id) return { subagents: [], stalled: 0, count: 0 };
    const cached = this.cache.get(session.session_id);
    if (cached && this.now() - cached.at < this.cacheTtlMs) return cached.value;
    let value;
    if (session.cli_type === 'codex') value = this.codexSnapshot(session);
    else if (!session.cli_type || session.cli_type === 'claude') value = this.claudeSnapshot(session);
    else value = { subagents: [], stalled: 0, count: 0 };
    this.cache.set(session.session_id, { at: this.now(), value });
    return value;
  }

  claudeSnapshot(session) {
    let rows = [];
    try {
      if (!this.sessionsCache || this.now() - this.sessionsCache.at >= this.cacheTtlMs) {
        this.sessionsCache = { at: this.now(), rows: this.getSessions() };
      }
      rows = directAndNestedRows(this.sessionsCache.rows, session.session_id);
    } catch { /* unavailable */ }
    rows = rows.filter(row => row.status !== 'stopped');
    if (rows.length === 0) return { subagents: [], stalled: 0, count: 0 };

    // Always resolve files from the root's own transcript tree. A child DB row
    // points at its parent transcript, which is not the child's activity source.
    const now = this.now();
    let fileEntry = this.claudeFileMaps.get(session.session_id);
    const hasMissingFile = fileEntry && rows.some(row => !fileEntry.files.has(`agent-${row.session_id}.jsonl`));
    if (!fileEntry || (hasMissingFile && now - fileEntry.at >= MISSING_CLAUDE_FILE_RESCAN_MS)) {
      const files = new Map();
      for (const { path } of listSubagentTranscripts(session.transcript)) files.set(basename(path), path);
      fileEntry = { files, at: now };
      this.claudeFileMaps.set(session.session_id, fileEntry);
    }
    const files = fileEntry.files;
    const agents = rows.map(row => {
      const file = files.get(`agent-${row.session_id}.jsonl`) || null;
      const startedMs = Date.parse(String(row.created_at || '').replace(' ', 'T') + 'Z');
      let mtimeMs = NaN;
      if (file) { try { mtimeMs = statSync(file).mtimeMs; } catch { /* vanished */ } }
      const lastSign = Number.isFinite(mtimeMs) ? mtimeMs : startedMs;
      const quietMs = Number.isFinite(lastSign) ? Math.max(0, now - lastSign) : 0;
      let details = { turnState: null, meta: null, task: '', activity: null, reportedModel: null };
      if (file) {
        const metaPath = file.endsWith('.jsonl') ? file.slice(0, -6) + '.meta.json' : '';
        const identity = `${sourceIdentity(file) || ''}:${sourceIdentity(metaPath) || ''}`;
        const cached = this.claudeChildCache.get(file);
        if (cached?.identity === identity) {
          details = cached.details;
        } else {
          const meta = readSubagentMeta(file);
          details = {
            turnState: readClaudeSubagentTurnState(file),
            meta,
            task: meta?.description || readSubagentTask(file),
            activity: readSubagentActivity(file),
            reportedModel: readClaudeReportedModel(file),
          };
          this.claudeChildCache.set(file, { identity, details });
        }
      }
      const liveByAge = !Number.isFinite(lastSign) || quietMs < this.staleAfterMs;
      const running = details.turnState !== 'completed' && liveByAge;
      const model = details.reportedModel || details.meta?.model || row.model || null;
      const modelSource = details.reportedModel
        ? 'transcript'
        : details.meta?.model
          ? 'metadata'
          : row.model
            ? 'registration'
            : null;
      return {
        session_id: row.session_id,
        model,
        model_source: modelSource,
        agent_type: details.meta?.agentType || null,
        started_at: row.created_at || null,
        running_seconds: Number.isFinite(startedMs) ? Math.max(0, Math.round((now - startedMs) / 1000)) : null,
        task: details.task,
        activity: details.activity,
        running,
        completed: details.turnState === 'completed',
        quiet_seconds: Math.round(quietMs / 1000),
      };
    });
    const subagents = agents.filter(agent => agent.running);
    return {
      subagents,
      stalled: agents.filter(agent => !agent.running && !agent.completed).length,
      count: subagents.length,
    };
  }

  rootMeta(session) {
    const identity = sourceIdentity(session.transcript);
    const cached = this.metaCache.get(session.transcript);
    if (cached?.identity === identity) return cached.meta;
    const meta = identity ? readCodexSessionMeta(session.transcript) : null;
    this.metaCache.set(session.transcript, { identity, meta });
    return meta;
  }

  databasePair(session) {
    const codexHome = derivedCodexHome(session.transcript);
    const key = `${codexHome}\n${this.codexStatePath || ''}\n${this.codexHistoryPath || ''}\n${this.codexLogsPath || ''}`;
    if (this.codexDatabases.has(key)) return this.codexDatabases.get(key);
    let state = null;
    for (const path of this.codexStatePath ? [this.codexStatePath] : versionedSqliteCandidates(codexHome, 'state')) {
      const candidate = openReadonly(path);
      if (hasColumns(candidate, 'thread_spawn_edges', ['parent_thread_id', 'child_thread_id', 'status'])
          && hasColumns(candidate, 'threads', ['id', 'rollout_path'])) {
        state = candidate;
        break;
      }
      try { candidate?.close(); } catch { /* unavailable */ }
    }
    let history = null;
    for (const path of this.codexHistoryPath ? [this.codexHistoryPath] : versionedSqliteCandidates(codexHome, 'thread_history')) {
      const candidate = openReadonly(path);
      if (hasColumns(candidate, 'thread_turns', ['thread_id', 'rollout_ordinal', 'status'])) {
        history = candidate;
        break;
      }
      try { candidate?.close(); } catch { /* unavailable */ }
    }
    let logs = null;
    for (const path of this.codexLogsPath ? [this.codexLogsPath] : versionedSqliteCandidates(codexHome, 'logs')) {
      const candidate = openReadonly(path);
      if (hasColumns(candidate, 'logs', [
        'id', 'ts', 'ts_nanos', 'target', 'thread_id', 'process_uuid', 'feedback_log_body',
      ])) {
        // The native per-thread time index keeps reads bounded even in a very
        // large log database. An incompatible installation has unknown owners.
        try {
          const columns = candidate.prepare('PRAGMA index_info(idx_logs_thread_id_ts)').all().map(row => row.name);
          if (columns[0] === 'thread_id' && columns[1] === 'ts' && columns[2] === 'ts_nanos') {
            logs = candidate;
            break;
          }
        } catch { /* incompatible index */ }
      }
      try { candidate?.close(); } catch { /* unavailable */ }
    }
    const pair = {
      state, history, logs,
      threadColumns: databaseColumns(state, 'threads'),
      historyColumns: databaseColumns(history, 'thread_turns'),
    };
    this.codexDatabases.set(key, pair);
    return pair;
  }

  codexRows({ state, threadColumns }, parentId) {
    if (!state) return [];
    const column = name => threadColumns.has(name) ? `threads.${name}` : `NULL AS ${name}`;
    try {
      return state.prepare(`
        WITH RECURSIVE descendants(id, edge_status, depth) AS (
          SELECT child_thread_id, status, 1
          FROM thread_spawn_edges WHERE parent_thread_id = ?
          UNION ALL
          SELECT edge.child_thread_id, edge.status, descendants.depth + 1
          FROM thread_spawn_edges edge
          JOIN descendants ON edge.parent_thread_id = descendants.id
          WHERE descendants.depth < 32
        )
        SELECT descendants.id, descendants.edge_status, descendants.depth,
               threads.rollout_path, ${column('agent_path')}, ${column('agent_nickname')},
               ${column('agent_role')}, ${column('model')}, ${column('created_at_ms')},
               ${column('updated_at_ms')}
        FROM descendants JOIN threads ON threads.id = descendants.id
        ORDER BY ${threadColumns.has('created_at_ms') ? 'threads.created_at_ms' : 'descendants.depth'} ASC, descendants.id ASC
        LIMIT 1000
      `).all(parentId);
    } catch { return []; }
  }

  latestTurns({ history, historyColumns }, ids) {
    const out = new Map();
    if (!history) return out;
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(',');
      const column = name => historyColumns.has(name) ? `turns.${name}` : `NULL AS ${name}`;
      try {
        const rows = history.prepare(`
          SELECT turns.thread_id, turns.status, turns.rollout_ordinal,
                 ${column('turn_id')}, ${column('started_at')}, ${column('completed_at')},
                 ${column('rollout_byte_offset')}, ${column('rollout_end_byte_offset')},
                 ${column('rollout_end_ordinal')}
          FROM thread_turns turns
          JOIN (
            SELECT thread_id, MAX(rollout_ordinal) AS ordinal
            FROM thread_turns WHERE thread_id IN (${placeholders}) GROUP BY thread_id
          ) latest ON latest.thread_id = turns.thread_id AND latest.ordinal = turns.rollout_ordinal
        `).all(...chunk);
        for (const row of rows) out.set(row.thread_id, {
          status: row.status,
          turn_id: row.turn_id,
          started_at_ms: sqliteTimeMs(row.started_at),
          start_precision_ms: 1000,
          at_ms: sqliteTimeMs(row.completed_at ?? row.started_at),
          byte_offset: row.rollout_byte_offset,
          end_byte_offset: row.rollout_end_byte_offset,
          ordinal: CODEX_TERMINAL_TURNS.has(row.status)
            ? row.rollout_end_ordinal ?? row.rollout_ordinal : row.rollout_ordinal,
        });
      } catch { return new Map(); }
    }
    return out;
  }

  codexRuntimeOwner(logs, threadId, turn, processCache) {
    if (!logs) return { state: 'unknown' };
    let rows;
    try {
      rows = logs.prepare(`
        SELECT ts, ts_nanos, target, process_uuid,
               substr(feedback_log_body, 1, 16384) AS body
        FROM logs INDEXED BY idx_logs_thread_id_ts WHERE thread_id = ?
        ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT ?
      `).all(threadId, CODEX_LOG_RECEIPT_LIMIT);
    } catch { return { state: 'unknown' }; }
    for (const row of rows) {
      const receiptMs = sqliteTimeMs(row.ts) + (row.ts_nanos || 0) / 1_000_000;
      if (!Number.isFinite(receiptMs)) continue;
      if (Number.isFinite(turn.started_at_ms) && receiptMs < turn.started_at_ms) break;
      const body = row.body || '';
      // These are native handler lifecycle messages, not assistant text. Only
      // a shutdown newer than the current epoch can stop a reused child.
      if (row.target === 'codex_core::session::handlers'
          && /(?:^|:\s*)(?:Agent loop exited|Shutting down Codex instance)\s*$/.test(body)
          && Number.isFinite(turn.started_at_ms)
          && receiptMs >= turn.started_at_ms + (turn.start_precision_ms || 1000)) return { state: 'closed' };
      const loggedTurn = /\bturn\.id="?([^\s"}:]+)/.exec(body)?.[1]
        || /\bturn_id="?([^\s"}:]+)/.exec(body)?.[1];
      if (turn.turn_id ? loggedTurn !== turn.turn_id : !Number.isFinite(turn.started_at_ms)) continue;
      const pid = /^pid:(\d+):[^:]+$/.exec(row.process_uuid || '')?.[1];
      if (!pid) continue;
      const key = Number(pid);
      if (!processCache.has(key)) {
        let owner;
        try { owner = this.readCodexProcess(key); } catch { owner = { state: 'unknown' }; }
        processCache.set(key, owner);
      }
      const owner = processCache.get(key);
      if (owner?.state === 'dead') return { state: 'dead' };
      if (owner?.state !== 'alive') return { state: 'unknown' };
      // Native log nanoseconds and process birth time distinguish a live PID
      // from a replacement process that inherited an old owner's number.
      if (Number.isFinite(owner.startedAtMs) && owner.startedAtMs > receiptMs) return { state: 'dead' };
      return {
        state: 'alive', receiptAtMs: receiptMs, startedAtMs: owner.startedAtMs,
        startedAtPrecisionMs: owner.startedAtPrecisionMs,
        exactTurn: Boolean(turn.turn_id && loggedTurn === turn.turn_id),
      };
    }
    return { state: 'unknown' };
  }

  codexSnapshot(session) {
    const root = this.rootMeta(session);
    if (!root || root.isSubagent) return { subagents: [], stalled: 0, count: 0 };
    const databases = this.databasePair(session);
    const rows = this.codexRows(databases, root.id);
    if (rows.length === 0) return { subagents: [], stalled: 0, count: 0 };
    const turns = this.latestTurns(databases, rows.map(row => row.id));
    const now = this.now();
    let boot;
    try { boot = this.readCodexBoot(); } catch { /* unknown boot */ }
    if (!Number.isFinite(boot?.startedAtMs) || boot.startedAtMs <= 0 || boot.startedAtMs > now
        || !Number.isFinite(boot.precisionMs) || boot.precisionMs <= 0) boot = null;
    // Recheck process liveness on each snapshot cache miss, even when a crashed
    // process left both its rollout and its log receipts unchanged.
    const processCache = new Map();
    const agents = [];
    let stalled = 0;
    for (const row of rows) {
      const detailIdentity = sourceIdentity(row.rollout_path);
      const cachedDetail = this.codexDetailCache.get(row.rollout_path);
      const detail = cachedDetail?.identity === detailIdentity
        ? cachedDetail
        : {
            identity: detailIdentity,
            boundary: readCodexTurnBoundary(row.rollout_path),
          };
      if (cachedDetail?.identity !== detailIdentity) this.codexDetailCache.set(row.rollout_path, detail);
      const turn = reconcileCodexTurn(turns.get(row.id), detail.boundary);
      const turnStatus = turn?.status || null;
      const owner = row.edge_status === 'open' && turnStatus === CODEX_RUNNING_TURN
        ? this.codexRuntimeOwner(databases.logs, row.id, turn, processCache) : { state: 'unknown' };
      // A surviving open turn from before this host boot cannot still be
      // executing. Whole-second indexed starts are intervals, so overlapping
      // starts and unknown epochs retain the existing compatibility fallback.
      const preboot = boot && Number.isFinite(turn?.started_at_ms)
        && turn.started_at_ms + (turn.start_precision_ms || 1000) <= boot.startedAtMs;
      // Resuming this exact child/turn can supersede a preboot start. The root
      // process, old creation time, file mtime and unrelated turn logs cannot.
      const birthPrecisionMs = owner.startedAtPrecisionMs === undefined ? 0 : owner.startedAtPrecisionMs;
      const resumedAfterBoot = preboot && owner.state === 'alive' && owner.exactTurn
        && owner.receiptAtMs >= boot.startedAtMs + boot.precisionMs
        && Number.isFinite(owner.startedAtMs) && owner.startedAtMs >= boot.startedAtMs
        && Number.isFinite(birthPrecisionMs) && birthPrecisionMs >= 0
        && owner.startedAtMs + birthPrecisionMs <= owner.receiptAtMs;
      const running = row.edge_status === 'open' && turnStatus === CODEX_RUNNING_TURN
        && owner.state !== 'dead' && owner.state !== 'closed' && (!preboot || resumedAfterBoot);
      if (!running) {
        // Explicit terminal evidence is counted as completed, not stalled.
        // Unknown open edges are stalled because no running receipt exists.
        if (row.edge_status === 'open' && owner.state !== 'closed' && !CODEX_TERMINAL_TURNS.has(turnStatus)) stalled++;
        continue;
      }
      const startedMs = Number.isFinite(turn?.started_at_ms) ? turn.started_at_ms : sqliteTimeMs(row.created_at_ms);
      const task = row.agent_path ? row.agent_path.replace(/^\/root\//, '') : (row.agent_nickname || '');
      if (detail.reportedModel === undefined) {
        detail.activity = readCodexTool(row.rollout_path);
        detail.reportedModel = readCodexReportedModel(row.rollout_path);
      }
      let lastSign = NaN;
      try { lastSign = statSync(row.rollout_path).mtimeMs; } catch { /* unavailable */ }
      agents.push({
        session_id: row.id,
        model: detail.reportedModel || row.model || null,
        model_source: detail.reportedModel ? 'transcript' : (row.model ? 'index' : null),
        agent_type: row.agent_role || null,
        started_at: Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null,
        running_seconds: Number.isFinite(startedMs) ? Math.max(0, Math.round((now - startedMs) / 1000)) : null,
        task,
        nickname: row.agent_nickname || null,
        activity: detail.activity,
        running: true,
        quiet_seconds: Number.isFinite(lastSign) ? Math.max(0, Math.round((now - lastSign) / 1000)) : null,
        depth: row.depth,
      });
    }
    return { subagents: agents, stalled, count: agents.length };
  }
}
