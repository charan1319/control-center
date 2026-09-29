import { openSync, closeSync, readSync, fstatSync, existsSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/**
 * Read the last `maxBytes` of a JSONL transcript and return parsed user/assistant turns.
 * Reads from the end of the file — avoids loading large transcripts into memory.
 */
export function readTranscriptTail(filePath, maxBytes = 32768) {
  const turns = [];
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return turns;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      const startIdx = size > maxBytes ? 1 : 0; // skip potentially incomplete first line
      const parsed = [];
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try { parsed.push(JSON.parse(line)); } catch { /* malformed line */ }
      }
      // For Codex transcripts, synthesize Claude-like turn objects from structured entries
      if (isCodexFormat(parsed)) {
        for (const obj of parsed) {
          if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') {
            turns.push({ type: 'user', message: { content: obj.payload.message }, timestamp: obj.timestamp });
          } else if (obj.type === 'response_item' && obj.payload?.type === 'message' && obj.payload?.role === 'assistant') {
            const text = (obj.payload.content || [])
              .filter(c => c.type === 'output_text' || c.type === 'text')
              .map(c => c.text || '').join('');
            if (text) {
              turns.push({ type: 'assistant', message: { content: [{ type: 'text', text }] }, timestamp: obj.timestamp });
            }
          }
        }
      } else {
        for (const obj of parsed) {
          if (obj.type === 'user' || obj.type === 'assistant') turns.push(obj);
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch { /* file may not exist yet */ }
  return turns;
}

/**
 * Summarize tool input for display — returns a short human-readable string.
 * Works for both Claude and Codex tool names.
 */
function summarizeToolInput(toolName, input) {
  if (!input) return '';
  try {
    const obj = typeof input === 'string' ? JSON.parse(input) : input;
    switch (toolName) {
      case 'Edit':
      case 'Write':
      case 'MultiEdit':
      case 'NotebookEdit':
        return obj.file_path || obj.path || '';
      case 'Bash':
        return (obj.command || '').slice(0, 80);
      case 'Read':
        return obj.file_path || obj.path || '';
      case 'Glob':
        return obj.pattern || '';
      case 'Grep':
        return [obj.pattern, obj.path].filter(Boolean).join(' ');
      case 'WebFetch':
        return obj.url || '';
      // Codex tool names
      case 'exec_command':
        return (obj.cmd || '').slice(0, 80);
      case 'apply_patch':
        return input ? String(input).slice(0, 80) : '';
      case 'read_file':
        return obj.file_path || obj.path || '';
      default:
        return JSON.stringify(obj).slice(0, 80);
    }
  } catch {
    return String(input).slice(0, 80);
  }
}

/**
 * Detect system-injected content masquerading as user messages.
 * Returns a system entry object if matched, or null for real user input.
 */
export function classifySystemInjection(text, timestamp, record = null) {
  const trimmed = text.trim();

  // Claude Code's peer/subagent hand-backs are deliberately stored as a
  // top-level `user` record because they are fed back into the model. They are
  // not user-authored, however: current releases mark them with both
  // promptSource:"system" and origin.kind:"peer" (and usually isMeta:true).
  // Trust the structured provenance rather than a display-text prefix, which
  // also keeps future wording changes from turning model output into a user
  // bubble.
  if (record?.origin?.kind === 'peer') {
    const from = record.origin.from || record.origin.senderTaskId || 'another agent';
    return {
      type: 'system',
      subtype: 'agent_message',
      content: `Message from ${from}`,
      detail: typeof record.origin.body === 'string' ? record.origin.body.trim() : trimmed,
      timestamp,
    };
  }

  // Task/subagent notifications: <task-notification>...<summary>X</summary>...<result>Y</result>...</task-notification>
  if (trimmed.startsWith('<task-notification>')) {
    const summaryMatch = trimmed.match(/<summary>([\s\S]*?)<\/summary>/);
    const resultMatch = trimmed.match(/<result>([\s\S]*?)<\/result>/);
    const statusMatch = trimmed.match(/<status>([\s\S]*?)<\/status>/);
    return {
      type: 'system',
      subtype: 'task_notification',
      content: summaryMatch ? summaryMatch[1].trim() : 'Task completed',
      detail: resultMatch ? resultMatch[1].trim() : '',
      status: statusMatch ? statusMatch[1].trim() : '',
      timestamp,
    };
  }

  // Compact continuation: "This session is being continued from a previous conversation..."
  if (trimmed.startsWith('This session is being continued from a previous conversation')) {
    // Extract the summary portion after "Summary:"
    const summaryIdx = trimmed.indexOf('Summary:');
    const detail = summaryIdx !== -1 ? trimmed.slice(summaryIdx + 'Summary:'.length).trim() : '';
    return {
      type: 'system',
      subtype: 'compact',
      content: 'Context compacted',
      detail,
      timestamp,
    };
  }

  // Local command infrastructure — not useful to display
  if (trimmed.startsWith('<local-command-caveat>') ||
      trimmed.startsWith('<command-name>') ||
      trimmed.startsWith('<local-command-stdout>')) {
    return { type: 'system', subtype: 'local_command', content: '', timestamp };
  }

  // Project context pulse injection
  if (trimmed.startsWith('[Project context')) {
    return { type: 'system', subtype: 'local_command', content: '', timestamp };
  }

  // Other metadata prompts belong to Claude Code itself. Keep them visibly
  // separate from human input; isSidechain records are internal branches and
  // are filtered before this classifier is called.
  if (record?.isMeta === true || record?.promptSource === 'system') {
    return {
      type: 'system', subtype: 'meta', content: 'Claude Code notice',
      detail: trimmed, timestamp,
    };
  }

  return null;
}

/** Parse Claude JSONL objects into frontend transcript entries. */
export function parseClaudeEntries(parsedLines) {
  const entries = [];
  for (const obj of parsedLines) {
    // Sidechains are hidden model-internal branches. Their prompts can carry a
    // user role for API compatibility, but were not typed by the user.
    if (obj.isSidechain === true) continue;
    const timestamp = obj.timestamp || undefined;

    if (obj.type === 'user') {
      const content = obj.message?.content;
      if (Array.isArray(content)) {
        const textParts = [];
        for (const block of content) {
          if (block.type === 'tool_result') {
            const rawContent = block.content;
            let text = '';
            if (typeof rawContent === 'string') text = rawContent;
            else if (Array.isArray(rawContent)) text = rawContent.map(x => x.text || '').join(' ');
            entries.push({
              type: 'tool_result', content: text.slice(0, 500),
              is_error: block.is_error || false, timestamp,
            });
          } else if (block.type === 'text') {
            textParts.push(block.text || '');
          }
        }
        const userText = textParts.join('\n');
        if (userText) {
          const systemEntry = classifySystemInjection(userText, timestamp, obj);
          entries.push(systemEntry || { type: 'user', content: userText, timestamp });
        }
      } else if (typeof content === 'string' && content) {
        const systemEntry = classifySystemInjection(content, timestamp, obj);
        entries.push(systemEntry || { type: 'user', content, timestamp });
      }
    } else if (obj.type === 'assistant') {
      const content = obj.message?.content;
      if (!Array.isArray(content)) continue;
      const stopReason = obj.message?.stop_reason || undefined;
      for (const block of content) {
        if (block.type === 'thinking') {
          entries.push({ type: 'thinking', content: block.thinking || '', timestamp, stop_reason: stopReason });
        } else if (block.type === 'text') {
          entries.push({ type: 'assistant', content: block.text || '', timestamp, stop_reason: stopReason });
        } else if (block.type === 'tool_use') {
          const summary = summarizeToolInput(block.name, block.input);
          entries.push({
            type: 'tool_use', content: summary, tool_name: block.name || '',
            tool_input_summary: summary,
            tool_input_full: typeof block.input === 'string' ? block.input : JSON.stringify(block.input, null, 2),
            timestamp, stop_reason: stopReason,
          });
        }
      }
    } else if (obj.type === 'tool_result') {
      const rawContent = obj.content;
      let text = '';
      if (typeof rawContent === 'string') text = rawContent;
      else if (Array.isArray(rawContent)) text = rawContent.map(x => x.text || '').join(' ');
      entries.push({ type: 'tool_result', content: text.slice(0, 500), is_error: obj.is_error || false, timestamp });
    } else if (obj.type === 'queue-operation' && obj.operation === 'enqueue' && obj.content) {
      // Peer hand-backs are first queued as a bare <agent-message>, then
      // materialized as a provenance-rich origin.kind=peer record. Rendering
      // this transport copy would both duplicate the notice and mislabel it.
      if (obj.content.trimStart().startsWith('<agent-message')) continue;
      const systemEntry = classifySystemInjection(obj.content, timestamp, obj);
      entries.push(systemEntry || { type: 'user', content: obj.content, timestamp });
    }
  }
  return entries;
}

/**
 * Detect whether a set of parsed JSONL objects are in Codex format.
 * Codex entries use { type: 'event_msg' | 'response_item' | 'session_meta' | 'turn_context' }.
 */
export function isCodexFormat(parsedLines) {
  for (const obj of parsedLines) {
    if (obj.type === 'event_msg' || obj.type === 'response_item' || obj.type === 'session_meta' || obj.type === 'turn_context') {
      return true;
    }
    // Claude format uses top-level type: 'user' | 'assistant' | 'tool_result'
    if (obj.type === 'user' || obj.type === 'assistant' || obj.type === 'tool_result') {
      return false;
    }
  }
  return false;
}

/**
 * Parse Codex JSONL objects into the same TranscriptEntry format used by the frontend.
 * Codex format: event_msg (user_message, agent_message, task_started, task_complete, token_count),
 *               response_item (message, function_call, function_call_output, custom_tool_call,
 *                              custom_tool_call_output, reasoning)
 */
export function parseCodexEntries(parsedLines) {
  const entries = [];
  // Track user messages from event_msg to deduplicate against response_item user context
  const seenUserContent = new Set();

  for (const obj of parsedLines) {
    const timestamp = obj.timestamp || undefined;
    const payload = obj.payload;
    if (!payload) continue;

    if (obj.type === 'event_msg') {
      if (payload.type === 'user_message' && payload.message) {
        seenUserContent.add(payload.message.trim().slice(0, 200));
        entries.push({ type: 'user', content: payload.message, timestamp });
      }
      // agent_message is a duplicate of response_item message — skip to avoid doubling
    } else if (obj.type === 'response_item') {
      const subtype = payload.type;

      if (subtype === 'message' && payload.role === 'assistant') {
        const content = payload.content;
        if (Array.isArray(content)) {
          const text = content
            .filter(c => c.type === 'output_text' || c.type === 'text')
            .map(c => c.text || '')
            .join('');
          if (text) {
            entries.push({ type: 'assistant', content: text, timestamp });
          }
        }
      } else if (subtype === 'message' && payload.role === 'user') {
        // User context messages (input_text blocks) — usually the initial prompt.
        // Skip if already seen via event_msg user_message (avoids duplicate display).
        const content = payload.content;
        if (Array.isArray(content)) {
          const text = content
            .filter(c => c.type === 'input_text' || c.type === 'text')
            .map(c => c.text || '')
            .join('\n');
          if (text && !seenUserContent.has(text.trim().slice(0, 200))) {
            seenUserContent.add(text.trim().slice(0, 200));
            entries.push({ type: 'user', content: text, timestamp });
          }
        }
      } else if (subtype === 'reasoning') {
        // Codex reasoning (summary is visible, content may be encrypted)
        const summaryParts = payload.summary;
        if (Array.isArray(summaryParts)) {
          const text = summaryParts.map(s => s.text || '').join('');
          if (text) {
            entries.push({ type: 'thinking', content: text, timestamp });
          }
        }
      } else if (subtype === 'function_call') {
        const toolName = payload.name || '';
        let argsObj = {};
        try { argsObj = JSON.parse(payload.arguments || '{}'); } catch { /* ignore */ }
        const summary = summarizeToolInput(toolName, argsObj);
        entries.push({
          type: 'tool_use',
          content: summary,
          tool_name: toolName,
          tool_input_summary: summary,
          tool_input_full: JSON.stringify(argsObj, null, 2),
          timestamp,
        });
      } else if (subtype === 'function_call_output') {
        const output = payload.output || '';
        entries.push({
          type: 'tool_result',
          content: output.slice(0, 500),
          is_error: false,
          timestamp,
        });
      } else if (subtype === 'custom_tool_call') {
        const toolName = payload.name || '';
        const input = payload.input || '';
        const summary = toolName === 'apply_patch'
          ? (input.match(/\*\*\* (?:Add|Update|Delete) File: (.+)/)?.[1] || input.slice(0, 80))
          : String(input).slice(0, 80);
        entries.push({
          type: 'tool_use',
          content: summary,
          tool_name: toolName,
          tool_input_summary: summary,
          tool_input_full: input,
          timestamp,
        });
      } else if (subtype === 'custom_tool_call_output') {
        let output = payload.output || '';
        if (typeof output === 'object') {
          output = output.output || JSON.stringify(output);
        }
        entries.push({
          type: 'tool_result',
          content: String(output).slice(0, 500),
          is_error: false,
          timestamp,
        });
      }
    }
  }
  return entries;
}

/**
 * Read the tail of a JSONL transcript file and return a structured array of entries.
 * Auto-detects Claude vs Codex transcript format.
 *
 * Each entry has: { type, content, tool_name?, tool_input_summary?, tool_input_full?, tool_result?, is_error?, timestamp? }
 *
 * Types: 'user', 'assistant', 'thinking', 'tool_use', 'tool_result'
 */
export function readTranscriptStructured(filePath, maxBytes = 65536) {
  const entries = [];
  if (!filePath || !existsSync(filePath)) return entries;

  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return entries;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      const startIdx = size > maxBytes ? 1 : 0; // skip potentially incomplete first line

      // Parse all lines first, then detect format
      const parsedLines = [];
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try { parsedLines.push(JSON.parse(line)); } catch { continue; }
      }

      // Codex uses a different transcript format — dispatch to its parser
      if (isCodexFormat(parsedLines)) {
        return parseCodexEntries(parsedLines);
      }

      entries.push(...parseClaudeEntries(parsedLines));
    } finally {
      closeSync(fd);
    }
  } catch { /* file read error */ }
  return entries;
}

/**
 * Sum all token usage across a full transcript JSONL file.
 * Reads in 512KB chunks to handle large files.
 * Returns { inputTokens, outputTokens } or null if no usage data found.
 */
export function sumTranscriptTokens(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const u = claudeUsage(filePath); // same reader as the cost view: one count per message
  if (!u) return null;
  const inputTokens = u.uncachedInput + u.cacheRead + u.cacheWrite + u.cacheWrite1h;
  if (inputTokens === 0 && u.output === 0) return null;
  return { inputTokens, outputTokens: u.output };
}

/**
 * Sum token usage across a transcript into disjoint billing buckets, so a
 * cost can be computed with per-bucket rates. Returns:
 *   { uncachedInput, cacheRead, cacheWrite, output, totalTokens }
 * or null when the file has no usage data.
 *
 * The two providers account for cached input differently:
 *  - Claude records one usage block PER assistant message, with input_tokens
 *    (fresh), cache_creation_input_tokens and cache_read_input_tokens all
 *    DISJOINT — so they are summed across messages.
 *  - Codex/OpenAI records a CUMULATIVE total_token_usage per token_count event,
 *    where input_tokens INCLUDES cached_input_tokens — so the last event is
 *    taken and the cached part subtracted out to get fresh input.
 */
export function sumTranscriptUsage(filePath, cliType = 'claude') {
  if (!filePath || !existsSync(filePath)) return null;
  return cliType === 'codex' ? codexUsage(filePath) : claudeUsage(filePath);
}

// Claude Code writes one JSONL line per content block of a response (text,
// tool_use, thinking), and every line of the same response repeats the SAME
// message.id and the SAME usage block (checked on 4,780 duplicated messages
// across 30 real transcripts: identical every time). A message is therefore
// counted once, keyed by message.id; `lastId` carries that key across
// incremental reads so a response split by the read boundary is not counted twice.
//
// Tokens are accumulated PER MODEL: a long session can switch models (a real
// one here ran 47M tokens on one and 489M on another), and billing the whole
// session at the model it started on was 86% out on that session.
export const EMPTY_BUCKETS = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 };

// `last` = {id, output} of the message counted last, carried across incremental
// reads so a response split by a read boundary is neither counted twice nor
// left with a partial output count.
function newClaudeAcc(last = null) {
  const seenIds = new Map();
  if (last?.id) seenIds.set(last.id, last.output || 0);
  return { byModel: {}, seen: false, seenIds, last: last || null };
}

function addClaudeUsage(acc, obj) {
  if (obj.type !== 'assistant' || !obj.message?.usage) return;
  if (obj.message.model === '<synthetic>') return; // Claude Code's own error notices
  const u = obj.message.usage;
  const model = obj.message.model || 'unknown';
  const b = acc.byModel[model] || (acc.byModel[model] = { ...EMPTY_BUCKETS });
  const output = u.output_tokens || 0;
  const id = obj.message.id;

  // Every content-block line of a response repeats the same input/cache counts,
  // so those are taken once. Output, though, is written as the response streams
  // (7, 7, … then the final total in subagent transcripts), so the largest
  // value wins and later lines only top up the difference.
  if (typeof id === 'string' && acc.seenIds.has(id)) {
    const counted = acc.seenIds.get(id);
    if (output > counted) {
      b.output += output - counted;
      acc.seenIds.set(id, output);
      if (acc.last?.id === id) acc.last = { id, output };
    }
    return;
  }
  if (typeof id === 'string') {
    acc.seenIds.set(id, output);
    acc.last = { id, output };
  }
  // Anthropic charges a 1-hour cache write at 2x base input and a 5-minute one
  // at 1.25x. cache_creation_input_tokens is the authoritative total; the
  // cache_creation object says how much of it used the 1-hour TTL.
  const writeTotal = u.cache_creation_input_tokens || 0;
  const write1h = Math.min(writeTotal, u.cache_creation?.ephemeral_1h_input_tokens || 0);
  b.uncachedInput += u.input_tokens || 0;
  b.cacheRead += u.cache_read_input_tokens || 0;
  b.cacheWrite += writeTotal - write1h;
  b.cacheWrite1h += write1h;
  b.output += output;
  acc.seen = true;
}

// Flatten {model: buckets} to one set of totals for display/storage.
export function sumBuckets(byModel) {
  const t = { ...EMPTY_BUCKETS };
  for (const b of Object.values(byModel || {})) {
    t.uncachedInput += b.uncachedInput || 0;
    t.cacheRead += b.cacheRead || 0;
    t.cacheWrite += b.cacheWrite || 0;
    t.cacheWrite1h += b.cacheWrite1h || 0;
    t.output += b.output || 0;
  }
  return { ...t, totalTokens: t.uncachedInput + t.cacheRead + t.cacheWrite + t.cacheWrite1h + t.output };
}

// Add `from` into `into` in place, per model.
export function mergeByModel(into, from) {
  for (const [model, b] of Object.entries(from || {})) {
    const t = into[model] || (into[model] = { ...EMPTY_BUCKETS });
    t.uncachedInput += b.uncachedInput || 0;
    t.cacheRead += b.cacheRead || 0;
    t.cacheWrite += b.cacheWrite || 0;
    t.cacheWrite1h += b.cacheWrite1h || 0;
    t.output += b.output || 0;
  }
  return into;
}

function claudeUsage(filePath) {
  const acc = newClaudeAcc();
  eachJsonl(filePath, (obj) => addClaudeUsage(acc, obj));
  if (!acc.seen) return null;
  return { ...sumBuckets(acc.byModel), byModel: acc.byModel };
}

function codexTotalToBuckets(total) {
  const input = total.input_tokens || 0;
  const cached = total.cached_input_tokens || 0;
  const uncachedInput = Math.max(0, input - cached); // input_tokens includes the cached portion
  return {
    uncachedInput,
    cacheRead: cached,
    cacheWrite: total.cache_write_input_tokens || 0,
    cacheWrite1h: 0, // OpenAI has no separate 1-hour cache tier
    output: total.output_tokens || 0, // already includes reasoning_output_tokens
    totalTokens: total.total_tokens || (uncachedInput + cached + (total.output_tokens || 0)),
  };
}

function lastCodexTotal(obj, prev) {
  let t = null;
  if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') t = obj.payload.info?.total_token_usage;
  else if (obj.type === 'token_usage_record') t = obj.payload?.total_token_usage;
  // A "ran out of room in the context window" error emits a zeroed usage block
  // (seen in a real rollout): keep the last real total rather than adopt it.
  if (t && ((t.input_tokens || 0) + (t.output_tokens || 0)) > 0) return t;
  return prev;
}

function codexUsage(filePath) {
  let total = null;
  eachJsonl(filePath, (obj) => { total = lastCodexTotal(obj, total); });
  return total ? codexTotalToBuckets(total) : null;
}

// ── Incremental usage, so the cost sweep never re-reads a whole transcript ──
// Transcripts are append-only. Claude usage is additive per line, so we read
// only the bytes after a stored offset and add to running totals. Codex totals
// are cumulative, so only the tail matters — we read the end of the file.

const CODEX_TAIL_BYTES = 2 * 1024 * 1024;

// Read Claude usage from `fromOffset` to EOF. Returns running buckets for the
// NEW region plus `offset` advanced to the last complete newline (so a
// half-written final line is left for next time), `size` (the file size) and
// `lastId`, the message.id counted last — pass it back on the next call so the
// remaining content-block lines of that message are not counted again.
export function readClaudeUsageDelta(filePath, fromOffset = 0, last = null) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size <= fromOffset) return { byModel: {}, offset: fromOffset, size, last };
      const len = size - fromOffset;
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, fromOffset);
      const lastNl = buf.lastIndexOf(0x0a); // byte-accurate newline boundary (UTF-8 safe)
      if (lastNl === -1) return { byModel: {}, offset: fromOffset, size, last }; // no complete line yet
      const acc = newClaudeAcc(last);
      for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
        const t = line.trim();
        if (t) { try { addClaudeUsage(acc, JSON.parse(t)); } catch { /* skip */ } }
      }
      return { byModel: acc.byModel, offset: fromOffset + lastNl + 1, size, last: acc.last };
    } finally { closeSync(fd); }
  } catch { return null; }
}

// A Codex rollout names its model in the first turn_context record; session_meta
// does not carry it. A session registered without a model (the launcher did not
// record one) is otherwise unpriceable, which on this machine left hundreds of
// millions of tokens costed at zero. Reads only the head of the file.
export function readCodexModel(filePath, maxBytes = 512 * 1024) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return null;
      const len = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, 0);
      for (const line of buf.toString('utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.indexOf('turn_context') === -1) continue;
        try {
          const obj = JSON.parse(t);
          if (obj.type === 'turn_context' && typeof obj.payload?.model === 'string') return obj.payload.model;
        } catch { /* a truncated final line */ }
      }
      return null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

// The directory a Claude conversation was started in: the cwd on the first
// record that carries one. Claude files a conversation under that directory's
// project folder, so `claude --resume` has to run there. Resumed from a
// subdirectory the agent had since moved into, Claude keeps appending to the
// original file but reports a transcript_path built from the new directory —
// one that never exists — and the chat view goes blank. Reads only the head.
export function readClaudeStartCwd(filePath, maxBytes = 65536) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return null;
      const len = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, 0);
      for (const line of buf.toString('utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.indexOf('"cwd"') === -1) continue;
        try {
          const obj = JSON.parse(t);
          if (typeof obj.cwd === 'string' && obj.cwd) return obj.cwd;
        } catch { /* a truncated final line */ }
      }
      return null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

// The directory to resume a Claude conversation from. Claude names the project
// folder a transcript lives in after the directory the conversation started in,
// with every character that is not a letter or digit replaced by '-'; checked
// against all 31 transcripts here, including 8 whose cwd later drifted. So the
// right candidate is the one that maps to that folder: the transcript's first
// cwd, else the row's cwd or a directory above it. Failing all of those (a
// folder name Claude shortened, say), the first cwd, else nothing.
export function claudeResumeDir(transcriptPath, rowCwd) {
  const folder = basename(dirname(transcriptPath || ''));
  const first = readClaudeStartCwd(transcriptPath);
  const candidates = [first];
  for (let d = rowCwd; d && d !== dirname(d); d = dirname(d)) candidates.push(d);
  const match = candidates.find(c => c && c.replace(/[^a-zA-Z0-9]/g, '-') === folder && existsSync(c));
  return match ?? (first && existsSync(first) ? first : null);
}

// Whether a Claude session still had background work going when its transcript
// stops, though its last turn had ended. A turn can finish with `end_turn`
// while an Agent or Bash it launched with run_in_background carries on, and a
// host restart kills that silently; isLastTurnComplete reads it as idle.
//
// A launch counts once its result says it started ("Command running in
// background with ID: <task>", "Async agent launched successfully … agentId:
// <task>"); a denied one never ran. It is finished by a completion notification
// naming its `<tool-use-id>`, or by a TaskStop/KillShell naming its task id.
// Checked against every background launch in the transcripts here: 242 of 255
// are matched by the tag, and the rest were denied, stopped, or never reported
// back. Also pending: a notification delivered after the last finished reply,
// which the agent was in the middle of answering.
//
// Only a record that delivers a notification counts, never text that merely
// mentions one: a system-prompt snapshot describes `<task-notification>`, users
// ask about it, and an agent grepping a transcript quotes a `<tool-use-id>` —
// any of which, matched as raw text, called an idle session busy or a running
// launch finished.
const COMPLETION_TAG = /<tool-use-id>(toolu_[A-Za-z0-9_]+)<\/tool-use-id>/g;
function deliveredNotification(obj) {
  const notice = (t) => (typeof t === 'string' && t.trimStart().startsWith('<task-notification>') ? t : null);
  const fromBlocks = (c) => (Array.isArray(c) ? c.map(b => (b?.type === 'text' ? notice(b.text) : null)).find(Boolean) ?? null : notice(c));
  if (obj.type === 'queue-operation' && obj.operation === 'enqueue') return notice(obj.content);
  if (obj.type === 'attachment' && obj.attachment?.type === 'queued_command') return fromBlocks(obj.attachment.prompt);
  if (obj.type === 'user') return fromBlocks(obj.message?.content);
  return null;
}
export function hasPendingBackgroundWork(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  const launches = new Map();          // tool_use id -> task id once it started, else null
  const finished = new Set();          // tool_use ids with a completion notification
  const stoppedTasks = new Set();      // task ids stopped by the agent
  let index = 0;
  let lastReply = -1;
  let lastNotification = -1;
  eachJsonl(filePath, (obj) => {
    index++;
    const notification = deliveredNotification(obj);
    if (notification) {
      lastNotification = index;
      for (const [, id] of notification.matchAll(COMPLETION_TAG)) finished.add(id);
    }
    const content = obj.message?.content;
    if (obj.type === 'assistant') {
      const sr = obj.message?.stop_reason;
      if (sr && sr !== 'tool_use') lastReply = index;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type === 'tool_use') {
        if (b.input?.run_in_background === true) launches.set(b.id, null);
        const stopped = b.input?.task_id ?? b.input?.shell_id;
        if (['TaskStop', 'KillShell', 'KillBash'].includes(b.name) && typeof stopped === 'string') stoppedTasks.add(stopped);
      } else if (b?.type === 'tool_result' && launches.has(b.tool_use_id)) {
        const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
        const task = /running in background with ID: ([A-Za-z0-9_-]+)/.exec(text)?.[1]
          ?? (/Async agent launched/.test(text) ? (/agentId: ([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? '') : undefined);
        if (task === undefined) launches.delete(b.tool_use_id); // denied or failed: it never ran
        else launches.set(b.tool_use_id, task);
      }
    }
  });
  if (lastNotification > lastReply) return true;
  for (const [id, task] of launches) {
    if (task === null) continue; // no result recorded: the launch itself was cut off
    if (!finished.has(id) && !stoppedTasks.has(task)) return true;
  }
  return false;
}

// A Claude session's subagents get their own transcripts, in a directory named
// after the parent session: "<transcript-without-.jsonl>/subagents/**/agent-*.jsonl".
// Their usage is NOT in the parent file (checked on a real session: 1,547 parent
// message ids vs 4,310 subagent ids, zero overlap), so a session that delegates
// work reads far too cheap until its ledger appears. Returns [{path, size}].
// ─── What a running subagent is working on ───

// A subagent's opening prompt is the task it was given, but a delegating agent
// usually repeats the same preamble to every subagent it spawns ("You are a
// bounded implementation delegate in a … project with strict evidence
// discipline: …"). Truncating the prompt would therefore show identical,
// useless text for every agent. Skip a leading "You are …" paragraph, skip
// markdown headings and label lines, and take the first line that is actually
// about this piece of work.
export function summarizeSubagentTask(text, limit = 150) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const paras = text.split(/\n\s*\n/);
  let i = 0;
  // The role preamble, however many sentences it runs to.
  if (/^\s*you are\b/i.test(paras[0] || '')) i = 1;
  for (; i < paras.length; i++) {
    const lines = paras[i].split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^#{1,6}\s/.test(line)) continue;            // "## Context"
      if (/^[-*+]\s*$/.test(line)) continue;            // an empty bullet
      const clean = line.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '').trim();
      if (clean.length < 12) continue;                  // "Facts only.", a stray word
      return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '…' : clean;
    }
  }
  // Nothing but preamble: better the preamble than nothing.
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > limit ? flat.slice(0, limit - 1) + '…' : flat;
}

// Claude Code writes agent-<id>.meta.json beside each subagent transcript:
//   { agentType, description, toolUseId, spawnDepth, model }
// `description` is the short label the delegating agent wrote for the job
// ("Preserve M2 acceptance and reduction evidence"), which is better than
// anything that can be recovered from the prompt. Preferred when present.
export function readSubagentMeta(filePath) {
  if (!filePath || !filePath.endsWith('.jsonl')) return null;
  try {
    const raw = readFileSync(filePath.slice(0, -'.jsonl'.length) + '.meta.json', 'utf8');
    const meta = JSON.parse(raw);
    return {
      description: typeof meta?.description === 'string' ? meta.description.trim() : '',
      agentType: typeof meta?.agentType === 'string' ? meta.agentType : null,
      model: typeof meta?.model === 'string' ? meta.model : null,
    };
  } catch { return null; } // older Claude Code, or not written yet
}

// The task a subagent was handed, from the head of its transcript — its first
// user message. Bounded, because these files reach hundreds of KB. Used only
// when there is no meta file to read the description from.
export function readSubagentTask(filePath, maxBytes = 65536) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return '';
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, 0);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; } // last line may be cut
        const msg = obj?.message;
        if (obj?.type !== 'user' || msg?.role !== 'user') continue;
        const c = msg.content;
        const text = typeof c === 'string'
          ? c
          : Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text || '').join('\n') : '';
        if (text.trim()) return summarizeSubagentTask(text);
      }
    } finally { closeSync(fd); }
  } catch { /* unreadable */ }
  return '';
}

// What it is doing at this moment: its most recent tool call, else its most
// recent words. Read from the tail, so file size does not matter.
export function readSubagentActivity(filePath, maxBytes = 131072) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return null;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      const start = size > maxBytes ? 1 : 0; // first line may be partial
      let tool = null;
      let words = null;
      for (let i = start; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        let obj;
        try { obj = JSON.parse(lines[i]); } catch { continue; }
        const content = obj?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const b of content) {
          if (b?.type === 'tool_use') {
            // Collapsed to one line: a heredoc or a multi-line command would
            // otherwise break the one-line strip this feeds.
            const summary = summarizeToolInput(b.name, b.input);
            const flat = summary ? String(summary).replace(/\s+/g, ' ').trim() : '';
            tool = { tool: b.name || '', detail: flat.slice(0, 120) };
          } else if (b?.type === 'text' && (b.text || '').trim()) {
            words = b.text.trim().replace(/\s+/g, ' ').slice(0, 160);
          }
        }
      }
      if (tool) return tool;
      if (words) return { tool: '', detail: words };
    } finally { closeSync(fd); }
  } catch { /* unreadable */ }
  return null;
}

export function listSubagentTranscripts(parentPath) {
  if (!parentPath || !parentPath.endsWith('.jsonl')) return [];
  const root = parentPath.slice(0, -'.jsonl'.length) + '/subagents';
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith('agent-') && e.name.endsWith('.jsonl')) {
        try { out.push({ path: p, size: statSync(p).size }); } catch { /* vanished */ }
      }
    }
  };
  walk(root, 0);
  return out;
}

// Claude Code writes its own cost ledger as the last line of a transcript when
// a session ends: {"type":"cost-state", totalCostUSD, modelUsage:{model:{…}}}.
// That is the tool's own accounting — it uses the right cache-write tier, bills
// each model separately, and includes both the subagent transcripts (which live
// in a sibling directory) and the small Haiku side calls that appear in no
// transcript at all. Prefer it whenever it is there; only a live session lacks it.
export function readClaudeCostState(filePath, maxBytes = 256 * 1024) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return null;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const text = buf.toString('utf8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= (size > readSize ? 1 : 0); i--) {
        const t = lines[i].trim();
        if (!t || t.indexOf('"cost-state"') === -1) continue;
        let obj;
        try { obj = JSON.parse(t); } catch { continue; }
        if (obj.type !== 'cost-state' || typeof obj.totalCostUSD !== 'number') continue;
        const byModel = {};
        for (const [model, m] of Object.entries(obj.modelUsage || {})) {
          byModel[model] = {
            uncachedInput: m.inputTokens || 0,
            cacheRead: m.cacheReadInputTokens || 0,
            cacheWrite: 0,
            cacheWrite1h: m.cacheCreationInputTokens || 0,
            output: m.outputTokens || 0,
            costUsd: typeof m.costUSD === 'number' ? m.costUSD : null,
          };
        }
        return { costUsd: obj.totalCostUSD, byModel, hasUnknownModelCost: !!obj.hasUnknownModelCost };
      }
      return null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

// Read the last cumulative Codex total from the file tail. Falls back to a full
// scan only if the tail holds no token_count event.
export function readCodexUsageAbsolute(filePath) {
  try {
    const fd = openSync(filePath, 'r');
    let size;
    try {
      size = fstatSync(fd).size;
      if (size === 0) return null;
      const start = Math.max(0, size - CODEX_TAIL_BYTES);
      const buf = Buffer.allocUnsafe(size - start);
      readSync(fd, buf, 0, size - start, start);
      let text = buf.toString('utf8');
      if (start > 0) { const nl = text.indexOf('\n'); if (nl !== -1) text = text.slice(nl + 1); } // drop partial first line
      let total = null;
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try { total = lastCodexTotal(JSON.parse(t), total); } catch { /* skip */ }
      }
      if (total) return { buckets: codexTotalToBuckets(total), size };
    } finally { closeSync(fd); }
    // Tail had no token_count (rare): fall back to a full scan.
    const full = codexUsage(filePath);
    return full ? { buckets: full, size } : null;
  } catch { return null; }
}

// Stream a JSONL file in 512KB chunks, calling fn(obj) for each parseable line.
function eachJsonl(filePath, fn) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return;
      const CHUNK = 512 * 1024;
      let leftover = '';
      for (let offset = 0; offset < size; offset += CHUNK) {
        const readSize = Math.min(CHUNK, size - offset);
        const buf = Buffer.allocUnsafe(readSize);
        readSync(fd, buf, 0, readSize, offset);
        const lines = (leftover + buf.toString('utf8')).split('\n');
        leftover = lines.pop() || '';
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          try { fn(JSON.parse(t)); } catch { /* skip malformed */ }
        }
      }
      if (leftover.trim()) { try { fn(JSON.parse(leftover.trim())); } catch { /* skip */ } }
    } finally {
      closeSync(fd);
    }
  } catch { /* unreadable */ }
}

/**
 * Timestamp of the most recent real user prompt, or null.
 *
 * This is when the turn that is ending actually began. Measuring instead from
 * the previous turn's end would count the hours a session sat idle waiting for
 * you, and announce a thirty-second reply as a five-hour run. System-injected
 * text is classified as 'system', not 'user', so it cannot be mistaken for one.
 */
export function lastUserPromptTime(filePath, maxBytes = 8 * 1024 * 1024) {
  if (!filePath) return null;
  let fileSize = 0;
  try { fileSize = statSync(filePath).size; } catch { return null; }
  // A turn's tool traffic dwarfs its prompt: measured on two live transcripts,
  // 128KB of tail held no user message at all while 512KB reached one. Widen
  // until a prompt is found (each step costs a few ms and stops as soon as it
  // does), and stop once the window covers the file or hits the cap.
  for (const window of [128 * 1024, 512 * 1024, 2 * 1024 * 1024, maxBytes]) {
    const entries = readTranscriptStructured(filePath, window);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].type === 'user' && entries[i].timestamp) return entries[i].timestamp;
    }
    if (window >= fileSize) break; // the whole file held no prompt
  }
  return null;
}

/**
 * Return the byte size of a transcript file, or 0 if it doesn't exist.
 */
export function getTranscriptSize(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  try {
    const fd = openSync(filePath, 'r');
    try {
      return fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch { return 0; }
}

/**
 * Check whether the model's last turn is complete by scanning the tail of the JSONL.
 * Returns true when the most recent stop_reason:'end_turn' comes AFTER the most recent
 * user/tool_result input — meaning Claude has finished responding.
 * Reads only the last `maxBytes` (default 16KB) so it's lightweight regardless of file size.
 */
export function isLastTurnComplete(filePath, maxBytes = 262144) {
  if (!filePath || !existsSync(filePath)) return true;
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return true;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      const startIdx = size > maxBytes ? 1 : 0;

      const parsed = [];
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try { parsed.push({ idx: i, obj: JSON.parse(line) }); } catch { continue; }
      }

      // Codex format: task_complete means the turn is done, user_message means new input
      if (parsed.length > 0 && isCodexFormat(parsed.map(p => p.obj))) {
        let lastDone = -1;
        let lastInput = -1;
        for (const { idx, obj } of parsed) {
          if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete') lastDone = idx;
          else if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') lastInput = idx;
        }
        if (lastInput === -1) return true;
        if (lastDone === -1) return false;
        return lastDone > lastInput;
      }

      // Claude format: scan for stop_reason and input positions
      let lastDone = -1;
      let lastInput = -1;
      for (const { idx, obj } of parsed) {
        if (obj.type === 'assistant') {
          const sr = obj.message?.stop_reason;
          if (sr && sr !== 'tool_use') lastDone = idx;
        } else if (obj.type === 'user') {
          const content = obj.message?.content;
          if (typeof content === 'string') {
            // An interrupt (Esc) ends the turn: nothing is coming until the next prompt
            if (/^\[Request interrupted by user/.test(content.trim())) lastDone = idx;
            // Skip system-injected entries (local commands, context tags, etc.)
            else if (!classifySystemInjection(content, null)) lastInput = idx;
          } else if (Array.isArray(content)) {
            if (content.some(b => b.type === 'tool_result')) lastInput = idx;
            else if (content.some(b => b.type === 'text')) {
              // Skip if ALL text blocks are system injections
              const texts = content.filter(b => b.type === 'text');
              const allSystem = texts.length > 0 && texts.every(b => classifySystemInjection(b.text || '', null));
              if (!allSystem) lastInput = idx;
            }
          }
        } else if (obj.type === 'tool_result') {
          lastInput = idx;
        }
        // queue-operation intentionally NOT counted as input
      }

      if (lastInput === -1) return true;
      if (lastDone === -1) return false;
      return lastDone > lastInput;
    } finally {
      closeSync(fd);
    }
  } catch { return true; }
}

/**
 * Read the latest context usage from a JSONL transcript file.
 * Supports both Claude (message.usage on assistant entries) and
 * Codex (event_msg with payload.type === 'token_count').
 *
 * Returns { used, output, contextWindow } or null if unavailable.
 *   used = total input tokens (context fill)
 *   output = output tokens for the latest turn
 *   contextWindow = max context size (from model or Codex metadata)
 */
export function readContextUsage(filePath, model) {
  if (!filePath || !existsSync(filePath)) return null;
  // A 32KB tail is usually plenty, but a long final turn (big tool results) can
  // push the last usage-bearing line further back: measured on real files, 11%
  // of Claude transcripts and 3% of Codex rollouts have none in the last 32KB,
  // and the meter then showed nothing at all (and Codex auto-compaction, which
  // reads this, silently stopped). Widen the window until one is found.
  for (const window of [32 * 1024, 128 * 1024, 512 * 1024, 4 * 1024 * 1024]) {
    const r = readContextUsageWindow(filePath, model, window);
    if (r) return r;
    if (r === null && windowCoversFile(filePath, window)) break; // whole file scanned
  }
  return null;
}

function windowCoversFile(filePath, window) {
  try { return statSync(filePath).size <= window; } catch { return true; }
}

function readContextUsageWindow(filePath, model, maxBytes) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return null;
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      const startIdx = size > readSize ? 1 : 0;

      let result = null;

      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }

        // Claude: assistant entries with message.usage. Claude Code's own error
        // notices ("You've hit your session limit") are assistant lines with
        // model "<synthetic>" and an all-zero usage block: not a context reading.
        if (obj.type === 'assistant' && obj.message?.usage && obj.message.model !== '<synthetic>') {
          const u = obj.message.usage;
          const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
          result = {
            used,
            output: u.output_tokens || 0,
            contextWindow: getContextWindow(model),
          };
        }

        // Codex: token_count events with model_context_window
        // Use last_token_usage (current turn) not total_token_usage (cumulative across all turns)
        if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
          const info = obj.payload.info;
          if (info) {
            const tu = info.last_token_usage || info.total_token_usage || {};
            result = {
              used: tu.input_tokens || 0,
              output: tu.output_tokens || 0,
              contextWindow: info.model_context_window || null,
            };
          }
        }
      }

      return result;
    } finally {
      closeSync(fd);
    }
  } catch { return null; }
}

/**
 * Extract context usage from pre-parsed JSONL lines.
 * Used by the WS watcher to avoid re-reading the file.
 */
export function extractContextUsage(parsedLines, model) {
  let result = null;
  for (const obj of parsedLines) {
    if (obj.type === 'assistant' && obj.message?.usage && obj.message.model !== '<synthetic>') {
      const u = obj.message.usage;
      const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      result = { used, output: u.output_tokens || 0, contextWindow: getContextWindow(model) };
    }
    if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
      const info = obj.payload.info;
      if (info) {
        const tu = info.last_token_usage || info.total_token_usage || {};
        result = { used: tu.input_tokens || 0, output: tu.output_tokens || 0, contextWindow: info.model_context_window || null };
      }
    }
  }
  return result;
}

// Claude sessions on this machine run the full 1M window. Claude Code decides
// between 200k and 1M by looking for a "[1m]" marker in the model id, but that
// marker never reaches us: the transcript's message.model and the hook payload
// both carry the plain name. Rather than guess per model, assume the full
// window (a deliberate choice — see the Context meter note in CLAUDE.md).
// Codex is unaffected: it reports its own window in its token_count events.
const CLAUDE_CONTEXT_WINDOW = 1_000_000;

/** Context window in tokens for a Claude-family session, or null if unknown. */
function getContextWindow(model) {
  return model ? CLAUDE_CONTEXT_WINDOW : null;
}

/**
 * Return the last assistant text block from a transcript, or null.
 */
export function getLastAssistantText(filePath, maxBytes = 16384) {
  if (!filePath) return null;
  const turns = readTranscriptTail(filePath, maxBytes);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].type !== 'assistant') continue;
    const content = turns[i].message?.content;
    if (!Array.isArray(content)) continue;
    const textBlock = content.find(b => b.type === 'text');
    if (textBlock?.text?.trim()) return textBlock.text.trim();
  }
  return null;
}
