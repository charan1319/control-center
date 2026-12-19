import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { classifySystemInjection } from './transcript.js';

const DEFAULT_MAX_BYTES = 1024 * 1024;

function withOptionalFields(state, resolvedIds, cancelled, cancelledAt) {
  if (resolvedIds.length > 0) state.resolvedIds = resolvedIds;
  if (cancelled) state.cancelled = true;
  if (cancelledAt !== undefined) state.cancelledAt = cancelledAt;
  return state;
}

function resultText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && typeof part === 'object' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
}

// AskUserQuestion results have stable harness-authored envelopes. Recognizing
// those envelopes lets a tail report the result ID even when the corresponding
// tool_use fell just outside the byte window. Arbitrary prose containing a
// question is deliberately not evidence.
function isStandaloneQuestionResult(block) {
  const text = resultText(block?.content);
  return /^Your questions have been answered:/i.test(text) ||
    /^(?:The )?user (?:has )?(?:declined|cancelled|canceled)(?: to answer)?(?: the)? questions\b/i.test(text);
}

function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function isInterrupt(record) {
  return /^\[Request interrupted by user\b/i.test(userText(record?.message?.content).trim());
}

function isHumanUserRecord(record) {
  if (record?.type !== 'user') return false;

  // Interrupt records are explicit turn boundaries, including releases that
  // attach tool provenance to the synthetic interrupt record.
  if (isInterrupt(record)) return true;

  if (record.isMeta === true || record.promptSource === 'system' || record.sourceToolAssistantUUID) {
    return false;
  }
  if (record.origin?.kind === 'peer' || record.origin?.kind === 'task-notification') return false;

  const content = record.message?.content;
  if (typeof content === 'string') {
    return content.trim().length > 0 && !classifySystemInjection(content, record.timestamp, record);
  }
  return Array.isArray(content) && content.some(
    block => block?.type === 'text' && typeof block.text === 'string' &&
      block.text.trim().length > 0 && !classifySystemInjection(block.text, record.timestamp, record),
  );
}

function userToolResults(record) {
  if (record?.type !== 'user' || !Array.isArray(record.message?.content)) return [];
  return record.message.content.filter(block => block?.type === 'tool_result');
}

function readTailObjects(filePath, maxBytes) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return null;

  let fd;
  try {
    // Reject directories, devices, FIFOs, and symlinks before opening. The
    // post-open identity check closes the replacement race between lstat/open.
    const before = lstatSync(filePath);
    if (!before.isFile()) return null;
    fd = openSync(filePath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) return null;
    if (stat.size === 0) return [];

    const readSize = Math.min(Math.floor(maxBytes), stat.size);
    if (readSize <= 0) return null;
    const buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, buffer, 0, readSize, stat.size - readSize);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');

    // A tail that starts inside a JSONL record must never parse a coincidental
    // JSON fragment as a complete event.
    if (stat.size > readSize) lines.shift();

    const objects = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      try {
        objects.push(JSON.parse(line));
      } catch {
        // The writer may currently be appending the last line. Other malformed
        // records are also non-evidence and are skipped conservatively.
      }
    }
    return objects;
  } catch {
    return null;
  } finally {
    try { if (fd !== undefined) closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * Inspect a bounded Claude JSONL tail for an unresolved AskUserQuestion call.
 *
 * `cancelled` is emitted when a human message or interrupt establishes a turn
 * boundary. Callers can use it to clear a remembered question whose tool_use
 * is older than this tail window.
 */
export function readClaudeQuestionState(filePath, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const records = readTailObjects(filePath, maxBytes);
  if (!records || records.length === 0) return { state: 'unknown' };

  const unresolved = new Map();
  const resolvedIds = [];
  const resolvedIdSet = new Set();
  let sawQuestionEvidence = false;
  let sawResolution = false;
  let cancelled = false;
  let cancelledAt;

  const markResolved = id => {
    if (!resolvedIdSet.has(id)) {
      resolvedIdSet.add(id);
      resolvedIds.push(id);
    }
    unresolved.delete(id);
    sawResolution = true;
  };

  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.isSidechain === true || record.type === 'queue-operation') continue;

    if (record.type === 'assistant' && Array.isArray(record.message?.content)) {
      for (const block of record.message.content) {
        if (block?.type !== 'tool_use' || block.name !== 'AskUserQuestion') continue;
        if (typeof block.id !== 'string' || block.id.length === 0) continue;
        sawQuestionEvidence = true;
        if (resolvedIdSet.has(block.id)) continue;
        // Re-insertion makes a repeated ID the latest observed occurrence.
        unresolved.delete(block.id);
        unresolved.set(block.id, {
          id: block.id,
          tool_name: 'AskUserQuestion',
          tool_input: block.input,
          timestamp: record.timestamp,
        });
      }
      continue;
    }

    if (record.type !== 'user') continue;

    for (const block of userToolResults(record)) {
      const id = block?.tool_use_id;
      if (typeof id !== 'string' || id.length === 0) continue;
      if (unresolved.has(id)) {
        sawQuestionEvidence = true;
        markResolved(id);
      } else if (isStandaloneQuestionResult(block)) {
        // The Ask tool_use can legitimately be before the bounded tail.
        sawQuestionEvidence = true;
        markResolved(id);
      }
      // Results for Bash, Read, or another parallel tool are intentionally not
      // turn boundaries and do not affect an AskUserQuestion call.
    }

    if (isHumanUserRecord(record)) {
      if (unresolved.size > 0) sawQuestionEvidence = true;
      for (const id of Array.from(unresolved.keys())) markResolved(id);
      sawResolution = true;
      cancelled = true;
      cancelledAt = typeof record.timestamp === 'string' ? record.timestamp : undefined;
    }
  }

  if (unresolved.size > 0) {
    const question = Array.from(unresolved.values()).at(-1);
    return withOptionalFields({ state: 'pending', question }, resolvedIds, cancelled, cancelledAt);
  }
  if (sawQuestionEvidence || sawResolution) {
    return withOptionalFields({ state: 'resolved' }, resolvedIds, cancelled, cancelledAt);
  }
  return { state: 'unknown' };
}
