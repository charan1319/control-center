import { readFileSync } from 'node:fs';
import { getTranscriptFileFingerprint as getAntigravityTranscriptFingerprint } from './transcript.js';

export { getAntigravityTranscriptFingerprint };

// Native trajectory logs, not the separate `agy -p --output-format stream-json`
// wire protocol. The public hook contract identifies the log path; observed CLI
// fixtures establish the row schema:
// https://antigravity.google/docs/hooks/
// https://github.com/srjn45/warden/blob/main/docs/agent-backends/antigravity.md
// https://github.com/rimio-ai/rimz/blob/main/docs/externals/agent-adapter/antigravity-reference.md
// There is no published complete schema or transcript turn-end event. Keep
// unknown rows out of Chat, and defer authoritative idle state to native hooks.
const TOOL_RESULT_TYPES = new Set(['GENERIC', 'CODE_ACTION', 'RUN_COMMAND']);
const CONTEXT_TYPES = new Set(['CONVERSATION_HISTORY', 'CHECKPOINT']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isoTime(value) {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  try { return new Date(time).toISOString(); } catch { return undefined; }
}

function emptySnapshot() {
  return { entries: [], hasMore: false, turnComplete: true, startedAt: null, model: null };
}

function loadRows(filePath) {
  if (!getAntigravityTranscriptFingerprint(filePath)) return [];
  let text;
  try { text = readFileSync(filePath, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // Interrupted append or malformed row.
    if (!isObject(row) || !Number.isInteger(row.step_index) || row.step_index < 0
      || typeof row.source !== 'string' || typeof row.type !== 'string'
      || typeof row.status !== 'string' || !isoTime(row.created_at)) continue;
    rows.push(row);
  }
  return rows.sort((a, b) => a.step_index - b.step_index);
}

function userText(content) {
  if (typeof content !== 'string') return '';
  // The harness appends metadata outside the request wrapper. Leave unwrapped
  // prompts verbatim and remove only the wrapper's own boundary newlines.
  const wrapped = content.match(/^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*|\s*)$/);
  return wrapped ? wrapped[1].replace(/^\r?\n/, '').replace(/\r?\n$/, '') : content;
}

function toolsFor(row) {
  if (!Array.isArray(row.tool_calls)) return [];
  return row.tool_calls.filter(tool => isObject(tool) && typeof tool.name === 'string' && tool.name.trim());
}

function printable(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return ''; }
}

function displayArgument(value) {
  // Older compact transcripts JSON-encode individual argument values. Decode
  // quoted text for the one-line preview while retaining native args in full.
  if (typeof value !== 'string') return printable(value);
  try {
    const decoded = JSON.parse(value);
    if (typeof decoded === 'string') return decoded;
  } catch { /* Already a plain string. */ }
  return value;
}

function toolSummary(args) {
  if (!isObject(args)) return printable(args).slice(0, 120);
  const preferred = args.CommandLine ?? args.TargetFile ?? args.AbsolutePath
    ?? args.file_path ?? args.path ?? args.command ?? args.query ?? args.pattern ?? args.url;
  return (preferred == null ? printable(args).replace(/\s+/g, ' ') : displayArgument(preferred)).slice(0, 120);
}

function noToolResponse(row) {
  // DONE completes a planner step, not the whole conversation. A tool call
  // (including an unrecognized tool shape) always needs a continuation.
  return row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && row.status === 'DONE'
    && typeof row.content === 'string' && !!row.content.trim()
    && !(Array.isArray(row.truncated_fields) && row.truncated_fields.includes('tool_calls'))
    && (row.tool_calls === undefined || (Array.isArray(row.tool_calls) && row.tool_calls.length === 0));
}

function terminalTurnState(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.source === 'SYSTEM' && CONTEXT_TYPES.has(row.type)) continue;
    if (row.source === 'SYSTEM' && row.type === 'ERROR_MESSAGE') return row.status === 'DONE';
    // A no-tool reply can still park background tasks. Stop.fullyIdle and
    // continuationActive are stronger evidence and must override this estimate.
    return noToolResponse(row);
  }
  return true;
}

function entriesFromRows(rows) {
  const entries = [];
  let userStep = null;
  let pendingTools = [];
  for (const row of rows) {
    const timestamp = isoTime(row.created_at);
    const content = typeof row.content === 'string' ? row.content : '';
    if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') {
      userStep = row.step_index;
      pendingTools = [];
      const text = userText(content);
      if (text.trim()) entries.push({ type: 'user', content: text, timestamp });
    } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
      const group_id = `antigravity:${userStep ?? row.step_index}`;
      // Preserve unknown slots when matching subsequent result rows. Filtering
      // here could attach an unknown call's result to the next recognized call.
      pendingTools = Array.isArray(row.tool_calls) ? [...row.tool_calls] : [];
      if (typeof row.thinking === 'string' && row.thinking.trim()) {
        entries.push({ type: 'thinking', content: row.thinking, timestamp });
      }
      if (content.trim()) entries.push({
        type: 'assistant', content, timestamp, group_id,
        ...(noToolResponse(row) ? { stop_reason: 'end_turn' } : {}),
      });
      for (const tool of toolsFor(row)) {
        const summary = toolSummary(tool.args);
        entries.push({
          type: 'tool_use', content: summary, tool_name: tool.name,
          tool_input_summary: summary, tool_input_full: printable(tool.args), timestamp,
        });
      }
    } else if (row.source === 'MODEL' && TOOL_RESULT_TYPES.has(row.type)) {
      // Native result rows carry no call ID. Captures associate the following
      // result steps with a planner's calls in order; never fabricate an ID.
      const candidate = pendingTools.shift();
      const tool = isObject(candidate) && typeof candidate.name === 'string' && candidate.name.trim() ? candidate : null;
      const error = typeof row.error === 'string' ? row.error : '';
      const text = content || error;
      if (text.trim()) entries.push({
        type: 'tool_result', content: text.slice(0, 500), timestamp,
        is_error: row.status === 'ERROR' || !!error,
        ...(tool ? { tool_name: tool.name } : {}),
        status: row.status,
      });
    } else if (row.source === 'SYSTEM' && (row.type === 'SYSTEM_MESSAGE' || row.type === 'ERROR_MESSAGE')) {
      const text = content || (typeof row.error === 'string' ? row.error : '');
      if (text.trim()) entries.push({ type: 'system', subtype: 'meta', content: text, timestamp });
    }

    if (Array.isArray(row.truncated_fields)) {
      const fields = row.truncated_fields.filter(field => typeof field === 'string' && field.trim());
      if (fields.length) entries.push({
        type: 'system', subtype: 'meta', timestamp,
        content: `Antigravity truncated recorded fields: ${fields.join(', ')}.`,
      });
    }
  }
  return entries;
}

/**
 * Read the hook-provided native transcript path, including transcript_full.jsonl.
 * Reread the entire file: transcript rewriting is documented across CLI builds,
 * while a stable append-only or rewind contract is not. Compact logs retain
 * their recorded text and explicitly report truncation rather than claiming it
 * is complete. Unknown step types and non-native protocols produce no entries.
 */
export function readAntigravityTranscript(filePath, { limit, before, skip = 0 } = {}) {
  const rows = loadRows(filePath);
  if (!rows.length) return emptySnapshot();
  let candidates = entriesFromRows(rows);
  const boundary = isoTime(before);
  if (boundary) {
    const skipped = Number.isFinite(skip) ? Math.max(0, Math.floor(skip)) : 0;
    const lastBoundary = candidates.findLastIndex(entry => entry.timestamp === boundary);
    if (lastBoundary !== -1) {
      // Native timestamps may share one-second precision across many entries.
      // Page by rendered position so all entries at the boundary remain reachable.
      let end = lastBoundary + 1;
      for (let i = lastBoundary, drop = skipped; i >= 0 && drop > 0; i--) {
        if (candidates[i].timestamp === boundary) {
          end = i;
          drop--;
        }
      }
      candidates = candidates.slice(0, end);
    } else {
      candidates = candidates.filter(entry => entry.timestamp <= boundary);
    }
  }
  let startedAt = null;
  let model = null;
  for (const row of rows) {
    if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT' && userText(row.content).trim()) {
      startedAt = isoTime(row.created_at) ?? null;
    }
    if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && typeof row.model === 'string' && row.model.trim()) {
      model = row.model;
    }
  }
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : null;
  return {
    entries: count == null ? candidates : candidates.slice(-count),
    hasMore: count != null && candidates.length > count,
    turnComplete: terminalTurnState(rows), startedAt, model,
  };
}

export function getAntigravityPreview(filePath) {
  const rows = loadRows(filePath);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.source !== 'MODEL' || row.type !== 'PLANNER_RESPONSE') continue;
    if (typeof row.content === 'string' && row.content.trim()) return row.content.trim();
  }
  return null;
}
