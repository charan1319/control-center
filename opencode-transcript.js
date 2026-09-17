import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const OPEN_CODE_DB = ['data', 'opencode', 'opencode.db'];

function dbPathFor(stateDir) {
  return stateDir ? join(stateDir, ...OPEN_CODE_DB) : null;
}

function parseJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function isoTime(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return undefined;
  try { return new Date(ms).toISOString(); } catch { return undefined; }
}

function printable(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function toolSummary(input) {
  if (input == null) return '';
  const obj = typeof input === 'object' ? input : parseJson(input);
  if (!obj || typeof obj !== 'object') return String(input).slice(0, 120);
  const preferred = obj.file_path || obj.path || obj.command || obj.query || obj.pattern || obj.url;
  return preferred ? String(preferred).slice(0, 120) : printable(obj).replace(/\s+/g, ' ').slice(0, 120);
}

function errorDetail(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return error.data?.message || error.message || printable(error);
}

function openDatabase(stateDir) {
  const dbPath = dbPathFor(stateDir);
  if (!dbPath || !existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  db.pragma('busy_timeout = 1000');
  return db;
}

function emptySnapshot() {
  return { entries: [], hasMore: false, turnComplete: true, contextUsage: null, fingerprint: null };
}

function newestRootMessage(db) {
  const row = db.prepare(`
    SELECT m.data
    FROM message m
    JOIN session s ON s.id = m.session_id
    WHERE s.parent_id IS NULL
    ORDER BY s.time_created DESC, s.id DESC, m.time_created DESC, m.id DESC
    LIMIT 1
  `).get();
  return parseJson(row?.data);
}

function terminalTurnState(db) {
  const data = newestRootMessage(db);
  if (!data) return true;
  if (data.role === 'user') return false;
  if (data.role !== 'assistant' || !Number.isFinite(data.time?.completed)) return false;
  if (data.error) return true;
  return !!data.finish && data.finish !== 'tool-calls' && data.finish !== 'unknown';
}

function latestContextUsage(db) {
  const rows = db.prepare(`
    WITH newest_root AS (
      SELECT id FROM session
      WHERE parent_id IS NULL
      ORDER BY time_created DESC, id DESC
      LIMIT 1
    )
    SELECT m.data
    FROM message m
    WHERE m.session_id = (SELECT id FROM newest_root)
      AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'assistant'
    ORDER BY m.time_created DESC, m.id DESC
    LIMIT 25
  `).all();
  for (const row of rows) {
    const data = parseJson(row.data);
    if (!data?.tokens) continue;
    const cache = data.tokens.cache || {};
    const used = Number(data.tokens.input || 0) + Number(cache.read || 0) + Number(cache.write || 0);
    const output = Number(data.tokens.output || 0);
    // Provider errors commonly carry an all-zero synthetic usage record.
    if (used === 0 && output === 0) continue;
    return { used, output, contextWindow: null };
  }
  return null;
}

function fileStamp(path) {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return '-';
  }
}

// OpenCode writes through SQLite WAL. File identity catches committed
// mutations, including same-length updates to older rows.
export function getOpenCodeTranscriptFingerprint(stateDir) {
  const dbPath = dbPathFor(stateDir);
  if (!dbPath || !existsSync(dbPath)) return null;
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(fileStamp).join('|');
}

function readEventRows(db, { before = null, maxRows = null } = {}) {
  const beforeMs = before ? Date.parse(before) : null;
  return db.prepare(`
    SELECT source, event_id, time_created, payload, message_data, root_id
    FROM (
      SELECT 'part' AS source, p.id AS event_id, p.time_created,
             p.data AS payload, m.data AS message_data,
             s.time_created AS root_created, s.id AS root_id
      FROM part p
      JOIN message m ON m.id = p.message_id
      JOIN session s ON s.id = p.session_id
      WHERE s.parent_id IS NULL
        AND (@before IS NULL OR p.time_created <= @before)
        AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END IN ('text', 'tool')
        AND (
          CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'tool'
          OR COALESCE(CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.text') END, '') <> ''
        )
      UNION ALL

      SELECT 'error' AS source, m.id AS event_id, COALESCE(m.time_updated, m.time_created) AS time_created,
             NULL AS payload, m.data AS message_data,
             s.time_created AS root_created, s.id AS root_id
      FROM message m
      JOIN session s ON s.id = m.session_id
      WHERE s.parent_id IS NULL
        AND (@before IS NULL OR COALESCE(m.time_updated, m.time_created) <= @before)
        AND CASE WHEN json_valid(m.data) THEN json_type(m.data, '$.error') END IS NOT NULL
    )
    ORDER BY root_created DESC, root_id DESC, time_created DESC, event_id DESC, source DESC
    LIMIT @maxRows
  `).all({
    before: Number.isFinite(beforeMs) ? beforeMs : null,
    maxRows: Number.isFinite(maxRows) ? maxRows : -1,
  });
}

function entriesFromRows(rows) {
  const entries = [];
  // SQL returns a newest-first bounded tail; Chat consumes oldest-first.
  for (const row of [...rows].reverse()) {
    const message = parseJson(row.message_data);
    if (!message) continue;
    const timestamp = isoTime(row.time_created);

    if (row.source === 'error') {
      entries.push({
        type: 'system',
        subtype: 'meta',
        content: 'OpenCode error',
        detail: errorDetail(message.error),
        timestamp,
      });
      continue;
    }

    const part = parseJson(row.payload);
    if (!part) continue;
    if (part.type === 'text') {
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      entries.push({
        type: message.role,
        content: part.text,
        timestamp,
        ...(message.role === 'assistant' && message.parentID
          ? { group_id: `opencode:${row.root_id || ''}:${message.parentID}` }
          : {}),
        ...(message.role === 'assistant' && message.finish
          ? { stop_reason: message.finish === 'stop' ? 'end_turn' : message.finish }
          : {}),
      });
      continue;
    }

    if (part.type !== 'tool' || message.role !== 'assistant') continue;
    const state = part.state || {};
    const name = part.tool || '';
    const input = state.input ?? state.raw ?? {};
    const summary = toolSummary(input);
    entries.push({
      type: 'tool_use',
      content: summary,
      tool_name: name,
      tool_input_summary: summary,
      tool_input_full: printable(input),
      timestamp,
      ...(message.finish ? { stop_reason: message.finish } : {}),
    });
    if (state.status === 'completed' || state.status === 'error') {
      const failed = state.status === 'error';
      const result = failed ? errorDetail(state.error) : printable(state.output ?? state.metadata?.output);
      entries.push({ type: 'tool_result', content: result.slice(0, 500), is_error: failed, timestamp });
    }
  }
  return entries;
}

/**
 * Read an isolated OpenCode conversation database into Control Center's
 * TranscriptEntry shape. All `/new` roots are retained; child/subagent roots
 * are excluded. Passing a finite limit keeps request work bounded in SQL.
 */
export function readOpenCodeTranscript(stateDir, _cwd = null, options = {}) {
  let db;
  try {
    db = openDatabase(stateDir);
    if (!db) return emptySnapshot();
    const requestedLimit = Number.isFinite(options.limit) ? Math.max(1, options.limit) : null;
    const skip = Number.isFinite(options.skip) ? Math.max(0, options.skip) : 0;
    // One visible DB row creates at least one entry and a tool row can create
    // two. The extra row tells us whether an older page exists.
    const maxRows = requestedLimit == null ? null : requestedLimit + skip + 1;
    const rows = readEventRows(db, { before: options.before, maxRows });
    let candidates = entriesFromRows(rows);

    if (options.before) {
      const before = options.before;
      candidates = candidates.filter(entry => entry.timestamp && entry.timestamp <= before);
      let end = candidates.length;
      for (let drop = skip; drop > 0 && end > 0 && candidates[end - 1].timestamp === before; drop--) end--;
      candidates = candidates.slice(0, end);
    }

    const entries = requestedLimit == null ? candidates : candidates.slice(-requestedLimit);
    const hasMore = requestedLimit != null && (candidates.length > requestedLimit || rows.length === maxRows);
    return {
      entries,
      hasMore,
      turnComplete: terminalTurnState(db),
      contextUsage: latestContextUsage(db),
      fingerprint: getOpenCodeTranscriptFingerprint(stateDir),
    };
  } catch {
    // A missing/partially-created DB and a brief WAL lock are normal during
    // startup or streaming. The poller will retry without breaking Chat.
    return emptySnapshot();
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

export function getOpenCodePreview(stateDir, _cwd = null) {
  let db;
  try {
    db = openDatabase(stateDir);
    if (!db) return null;
    const row = db.prepare(`
      SELECT p.data
      FROM part p
      JOIN message m ON m.id = p.message_id
      JOIN session s ON s.id = p.session_id
      WHERE s.parent_id IS NULL
        AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'assistant'
        AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'text'
        AND COALESCE(CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.text') END, '') <> ''
      ORDER BY s.time_created DESC, s.id DESC, p.time_created DESC, p.id DESC
      LIMIT 1
    `).get();
    const text = parseJson(row?.data)?.text;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}
