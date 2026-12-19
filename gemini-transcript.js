import { readFileSync } from 'node:fs';
import { getTranscriptFileFingerprint as getGeminiTranscriptFingerprint } from './transcript.js';

export { getGeminiTranscriptFingerprint };

const MESSAGE_TYPES = new Set(['user', 'gemini', 'info', 'error', 'warning']);
const TERMINAL_TOOL_STATES = new Set(['success', 'error', 'cancelled']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMessage(value) {
  return isObject(value) && typeof value.id === 'string' && MESSAGE_TYPES.has(value.type);
}

function isoTime(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  try { return new Date(time).toISOString(); } catch { return undefined; }
}

function printable(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return ''; }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(contentText).join('');
  if (!isObject(content)) return '';
  return typeof content.text === 'string' && !content.thought ? content.text : '';
}

function isInjectedContext(text) {
  return /^<(session_context|hook_context)>[\s\S]*<\/\1>$/.test(text.trim());
}

function toolResultText(result) {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.map(toolResultText).filter(Boolean).join('\n');
  if (!isObject(result)) return printable(result);
  if (typeof result.text === 'string') return result.text;
  if (isObject(result.functionResponse)) return printable(result.functionResponse.response);
  // Avoid displaying encoded attachment contents as tool output.
  if (result.inlineData || result.fileData) return '[Attachment]';
  return printable(result);
}

function toolSummary(input) {
  if (!isObject(input)) return printable(input).slice(0, 120);
  const preferred = input.file_path ?? input.path ?? input.command ?? input.query ?? input.pattern ?? input.url;
  return (preferred == null ? printable(input).replace(/\s+/g, ' ') : String(preferred)).slice(0, 120);
}

function emptySnapshot() {
  return { entries: [], hasMore: false, turnComplete: true, model: null, startedAt: null, totalTokens: null };
}

/**
 * Replay Gemini's native recording log, not its separate headless stream-json
 * protocol. Repeated IDs replace messages without moving them. Rewinds remove
 * the named message inclusively, matching the CLI's recording service.
 */
function loadConversation(filePath) {
  if (!getGeminiTranscriptFingerprint(filePath)) return null;
  let source;
  try { source = readFileSync(filePath, 'utf8'); } catch { return null; }

  let metadata = {};
  let revision = 0;
  let messages = new Map();

  const setMessage = (message) => {
    if (!isMessage(message)) return;
    const previous = messages.get(message.id);
    messages.set(message.id, {
      message,
      contentRevision: previous && printable(previous.message.content) === printable(message.content)
        ? previous.contentRevision : revision,
      toolsRevision: previous && printable(previous.message.toolCalls) === printable(message.toolCalls)
        ? previous.toolsRevision : revision,
    });
  };

  const patchMessage = (patch) => {
    if (!isObject(patch)) return;
    const state = messages.get(patch.id);
    if (!state) return;
    if (patch.content !== undefined) {
      if (printable(state.message.content) !== printable(patch.content)) state.contentRevision = revision;
      state.message.content = patch.content;
    }
    if (state.message.type !== 'gemini' || !Array.isArray(state.message.toolCalls) || !Array.isArray(patch.toolCalls)) return;
    const tools = new Map(state.message.toolCalls.filter(isObject).map(tool => [tool.id, tool]));
    for (const toolPatch of patch.toolCalls) {
      if (!isObject(toolPatch) || !Object.hasOwn(toolPatch, 'result')) continue;
      const tool = tools.get(toolPatch.id);
      if (!tool) continue;
      if (printable(tool.result) !== printable(toolPatch.result)) state.toolsRevision = revision;
      tool.result = toolPatch.result;
    }
  };

  const applyRecord = (record) => {
    if (!isObject(record)) return;
    revision++;
    if (typeof record.$rewindTo === 'string') {
      let found = false;
      for (const id of messages.keys()) {
        if (id === record.$rewindTo) found = true;
        if (found) messages.delete(id);
      }
      if (!found) messages.clear();
    } else if (isObject(record.$patch)) {
      const patch = record.$patch;
      patchMessage(patch);
      if (Array.isArray(patch.updates)) for (const update of patch.updates) patchMessage(update);
      if (Array.isArray(patch.removeIds)) for (const id of patch.removeIds) messages.delete(id);
      if (Array.isArray(patch.orderIds)) {
        const orderedIds = new Set(patch.orderIds.filter(id => typeof id === 'string' && messages.has(id)));
        const reordered = new Map([...messages].filter(([id]) => !orderedIds.has(id)));
        for (const id of orderedIds) reordered.set(id, messages.get(id));
        messages = reordered;
      }
    } else if (isMessage(record)) {
      setMessage(record);
    } else if (isObject(record.$set)) {
      if (Array.isArray(record.$set.messages)) {
        messages.clear();
        for (const message of record.$set.messages) setMessage(message);
      }
      metadata = { ...metadata, ...record.$set };
    } else if (typeof record.sessionId === 'string' && typeof record.projectHash === 'string') {
      metadata = { ...metadata, ...record };
      if (Array.isArray(record.messages)) for (const message of record.messages) setMessage(message);
    }
  };

  // Legacy recordings are a single, often pretty-printed ConversationRecord.
  // Parse these before JSONL so partially written JSON cannot expose stray rows.
  try {
    const legacy = JSON.parse(source);
    if (isObject(legacy) && typeof legacy.sessionId === 'string' && Array.isArray(legacy.messages)) {
      metadata = legacy;
      revision++;
      for (const message of legacy.messages) setMessage(message);
      return { metadata, states: [...messages.values()] };
    }
  } catch { /* JSONL or a transient partial legacy snapshot */ }

  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    try { applyRecord(JSON.parse(line)); } catch { /* incomplete append or malformed row */ }
  }
  if (typeof metadata.sessionId !== 'string' || typeof metadata.projectHash !== 'string') return null;
  return { metadata, states: [...messages.values()] };
}

function toolsFor(message) {
  const tools = Array.isArray(message.toolCalls) ? message.toolCalls.filter(isObject) : [];
  const recorded = new Set(tools.map(tool => tool.id));
  const parts = Array.isArray(message.content) ? message.content : [message.content];
  for (const part of parts) {
    const call = part?.functionCall;
    if (isObject(call) && (!call.id || !recorded.has(call.id))) {
      tools.push(call);
      recorded.add(call.id);
    }
  }
  return tools;
}

function messageComplete(state) {
  const { message } = state;
  if (!contentText(message.content).trim()) return false;
  const tools = toolsFor(message);
  if (!tools.length) return true;
  if (tools.some(tool => !TERMINAL_TOOL_STATES.has(tool.status))) return false;
  // A successful tool is followed by another model step. Some CLI versions
  // update the same Gemini message with that answer instead of adding a row.
  // Only text recorded after the tools supplies evidence of that continuation.
  if (state.contentRevision > state.toolsRevision) return true;
  const messageTime = isoTime(message.timestamp);
  return !!messageTime && tools.every(tool => {
    const toolTime = isoTime(tool.timestamp);
    return !!toolTime && messageTime > toolTime;
  });
}

function terminalTurnState(states) {
  for (let i = states.length - 1; i >= 0; i--) {
    const { type } = states[i].message;
    if (type === 'error') return true;
    if (type === 'user') {
      if (isInjectedContext(contentText(states[i].message.content))) continue;
      return false;
    }
    if (type === 'gemini') return messageComplete(states[i]);
  }
  return true;
}

function conversationEntries({ metadata, states }) {
  const entries = [];
  let userId = '';
  for (const state of states) {
    const message = state.message;
    // All children use the owning message's timestamp: tools are rewritten in
    // place, and using their update times would reorder messages across pages.
    const timestamp = isoTime(message.timestamp) ?? isoTime(metadata.startTime);
    const content = contentText(message.displayContent ?? message.content);
    if (message.type === 'user') {
      if (isInjectedContext(content)) {
        entries.push({ type: 'system', subtype: 'meta', content, timestamp });
        continue;
      }
      userId = message.id;
      if (content.trim()) entries.push({ type: 'user', content, timestamp });
      continue;
    }
    if (message.type !== 'gemini') {
      if (content.trim()) entries.push({ type: 'system', subtype: 'meta', content, status: message.type, timestamp });
      continue;
    }

    const group_id = `gemini:${metadata.sessionId}:${userId || message.id}`;
    if (Array.isArray(message.thoughts)) {
      for (const thought of message.thoughts) {
        if (!isObject(thought)) continue;
        const text = [thought.subject, thought.description].filter(value => typeof value === 'string' && value.trim()).join('\n\n');
        if (text) entries.push({ type: 'thinking', content: text, timestamp });
      }
    }
    const tools = toolsFor(message);
    const complete = messageComplete(state);
    const textEntry = content.trim() ? {
      type: 'assistant', content, timestamp, group_id,
      ...(complete ? { stop_reason: 'end_turn' } : {}),
    } : null;
    // Final text that replaces the same message belongs after its tool results.
    if (textEntry && !complete) entries.push(textEntry);
    for (const tool of tools) {
      const summary = toolSummary(tool.args);
      entries.push({
        type: 'tool_use', content: summary,
        tool_name: typeof tool.name === 'string' ? tool.name : '',
        tool_input_summary: summary, tool_input_full: printable(tool.args),
        status: typeof tool.status === 'string' ? tool.status : undefined,
        timestamp,
      });
      if (tool.result != null || TERMINAL_TOOL_STATES.has(tool.status)) {
        const result = toolResultText(tool.result ?? tool.resultDisplay);
        entries.push({
          type: 'tool_result', content: result.slice(0, 500),
          is_error: tool.status === 'error' || tool.status === 'cancelled', timestamp,
        });
      }
    }
    if (textEntry && complete) entries.push(textEntry);
  }
  return entries;
}

/**
 * Read native JSON/JSONL history into Control Center's TranscriptEntry shape.
 * Replaying the complete log is O(file bytes); a bounded tail is insufficient
 * because patches and rewinds can target messages anywhere in the history.
 */
export function readGeminiTranscript(filePath, { limit, before, skip = 0 } = {}) {
  const conversation = loadConversation(filePath);
  if (!conversation) return emptySnapshot();
  const { states } = conversation;
  let candidates = conversationEntries(conversation);
  const boundary = isoTime(before);
  if (boundary) {
    const skipped = Number.isFinite(skip) ? Math.max(0, Math.floor(skip)) : 0;
    const lastBoundary = candidates.findLastIndex(entry => entry.timestamp === boundary);
    if (lastBoundary !== -1) {
      // The client passes its first rendered timestamp plus the number already
      // loaded at that timestamp. Locate that position in conversation order:
      // an explicit orderIds patch can make timestamps nonchronological.
      let end = lastBoundary + 1;
      for (let i = lastBoundary, drop = skipped; i >= 0 && drop > 0; i--) {
        if (candidates[i].timestamp === boundary) {
          end = i;
          drop--;
        }
      }
      candidates = candidates.slice(0, end);
    } else {
      candidates = candidates.filter(entry => entry.timestamp && entry.timestamp <= boundary);
    }
  }
  const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : null;
  let model = null;
  let startedAt = null;
  let totalTokens = null;
  for (const { message } of states) {
    if (message.type === 'user') {
      const text = contentText(message.displayContent ?? message.content).trim();
      if (text && !isInjectedContext(text)) startedAt = isoTime(message.timestamp) ?? null;
    }
    if (message.type !== 'gemini') continue;
    if (typeof message.model === 'string' && message.model.trim()) model = message.model;
    if (typeof message.tokens?.total === 'number' && Number.isFinite(message.tokens.total) && message.tokens.total >= 0) {
      totalTokens = (totalTokens ?? 0) + message.tokens.total;
    }
  }
  return {
    entries: count == null ? candidates : candidates.slice(-count),
    hasMore: count != null && candidates.length > count,
    turnComplete: terminalTurnState(states), model, startedAt, totalTokens,
  };
}

export function getGeminiPreview(filePath) {
  const conversation = loadConversation(filePath);
  if (!conversation) return null;
  for (let i = conversation.states.length - 1; i >= 0; i--) {
    const { message } = conversation.states[i];
    if (message.type !== 'gemini') continue;
    const text = contentText(message.displayContent ?? message.content).trim();
    if (text) return text;
  }
  return null;
}
