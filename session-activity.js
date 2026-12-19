import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { isCodexFormat, parseClaudeEntries } from './transcript.js';
import { voiceComposerDecision } from './voice-input.js';

export const ACTIVITY_RUNNING = 'running';
export const ACTIVITY_IDLE = 'idle';
export const ACTIVITY_UNKNOWN = 'unknown';

const DEFAULT_TAIL_BYTES = 512 * 1024;
const DEFAULT_PANE_TTL_MS = 5_000;
const DEFAULT_TURN_OBSERVATION_TTL_MS = 5_000;

/**
 * Presentation-only Codex pane state. Native busy UI can sit well above the
 * composer, so inspect a wider tail than the auto-compact state machine. A
 * quoted marker is not trusted: the busy line must have Codex's anchored
 * bullet/elapsed-time shape, and idle requires the existing strict empty
 * composer decision.
 */
export function activityFromCodexPane(screen) {
  const lines = String(screen || '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .split('\n')
    .slice(-20);
  const nativeBusy = lines.some(line =>
    /^•\s+\S.*\([^()\n]*\besc to interrupt\b[^()\n]*\)\s*$/i.test(line),
  );
  if (nativeBusy) return ACTIVITY_RUNNING;
  return voiceComposerDecision({ cliType: 'codex', screen }).ok
    ? ACTIVITY_IDLE
    : ACTIVITY_UNKNOWN;
}

function codexActivity(objects) {
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i];
    const payload = obj?.payload;
    if (!payload) continue;

    if (obj.type === 'event_msg') {
      if (payload.type === 'task_complete' || payload.type === 'turn_aborted') return ACTIVITY_IDLE;
      if (payload.type === 'task_started' || payload.type === 'user_message') return ACTIVITY_RUNNING;
      // Agent output is written while a task is still open. The terminal
      // task_complete/turn_aborted event, when present, follows it.
      if (payload.type === 'agent_message') return ACTIVITY_RUNNING;
      continue;
    }

    if (obj.type === 'response_item') {
      if ([
        'message', 'reasoning', 'function_call', 'function_call_output',
        'custom_tool_call', 'custom_tool_call_output',
      ].includes(payload.type)) return ACTIVITY_RUNNING;
    }
  }
  return ACTIVITY_UNKNOWN;
}

function claudeActivity(objects) {
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i];
    // Sidechains and queued peer/user transport records are not evidence that
    // the root CLI started a new model turn.
    if (obj?.isSidechain === true || obj?.type === 'queue-operation') continue;
    if (obj?.type === 'user') {
      const content = obj.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
          : '';
      if (/^\[Request interrupted by user/.test(text.trim())) return ACTIVITY_IDLE;
    }

    // Parsing one record at a time lets unknown metadata after a meaningful
    // record fall through, while preserving the shared system-injection rules.
    const entries = parseClaudeEntries([obj]);
    for (let j = entries.length - 1; j >= 0; j--) {
      const entry = entries[j];
      if (entry.type === 'system') continue;
      if (entry.type === 'user' || entry.type === 'tool_result') return ACTIVITY_RUNNING;
      if (entry.type === 'assistant' || entry.type === 'thinking' || entry.type === 'tool_use') {
        const stopReason = entry.stop_reason;
        return stopReason && stopReason !== 'tool_use' ? ACTIVITY_IDLE : ACTIVITY_RUNNING;
      }
    }
  }
  return ACTIVITY_UNKNOWN;
}

/** Determine activity from a bounded, already-parsed JSONL tail. */
export function activityFromJsonlObjects(objects) {
  if (!Array.isArray(objects) || objects.length === 0) return ACTIVITY_UNKNOWN;
  return isCodexFormat(objects) ? codexActivity(objects) : claudeActivity(objects);
}

/**
 * Read at most maxBytes from the transcript tail. Missing, empty, malformed,
 * or semantically ambiguous input is unknown; absence is never proof of idle.
 */
export function readJsonlActivity(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!filePath) return ACTIVITY_UNKNOWN;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    if (size === 0) return ACTIVITY_UNKNOWN;
    const readSize = Math.min(maxBytes, size);
    const buffer = Buffer.allocUnsafe(readSize);
    readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n');
    const start = size > readSize ? 1 : 0;
    const objects = [];
    for (let i = start; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try { objects.push(JSON.parse(line)); } catch { /* partial write */ }
    }
    return activityFromJsonlObjects(objects);
  } catch {
    return ACTIVITY_UNKNOWN;
  } finally {
    try { if (fd !== undefined) closeSync(fd); } catch { /* already closed */ }
  }
}

function defaultTranscriptIdentity(filePath) {
  if (!filePath) return null;
  try {
    const stat = statSync(filePath);
    return `${filePath}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function lifecycleActivity(status) {
  if (status === 'stopped' || status === 'paused' || status === 'waiting_permission') return ACTIVITY_IDLE;
  if (status === 'starting' || status === 'pausing') return ACTIVITY_UNKNOWN;
  return null;
}

/**
 * Per-server activity resolver. Transcript reads are cached by source identity,
 * size, and mtime. Pane observations and hook turn boundaries never mutate the
 * database lifecycle status.
 */
export class SessionActivityTracker {
  constructor({
    transcriptIdentity = defaultTranscriptIdentity,
    readTranscript = readJsonlActivity,
    openCodeIdentity = () => null,
    readOpenCode = () => ACTIVITY_UNKNOWN,
    now = () => Date.now(),
    paneTtlMs = DEFAULT_PANE_TTL_MS,
    turnObservationTtlMs = DEFAULT_TURN_OBSERVATION_TTL_MS,
  } = {}) {
    this.transcriptIdentity = transcriptIdentity;
    this.readTranscript = readTranscript;
    this.openCodeIdentity = openCodeIdentity;
    this.readOpenCode = readOpenCode;
    this.now = now;
    this.paneTtlMs = paneTtlMs;
    this.turnObservationTtlMs = turnObservationTtlMs;
    this.sourceCache = new Map();
    this.turnObservations = new Map();
    this.paneObservations = new Map();
  }

  sourceIdentity(session) {
    if (!session || session.parent_session_id) return null;
    if (session.cli_type === 'opencode' || session.cli_type === 'opencode-cloud') {
      try {
        const identity = this.openCodeIdentity(session);
        return identity ? `opencode:${session.local_session_dir || session.session_id}:${identity}` : null;
      } catch {
        return null;
      }
    }
    const identity = this.transcriptIdentity(session.transcript);
    return identity ? `jsonl:${identity}` : null;
  }

  sourceActivity(session, identity) {
    if (!identity) return ACTIVITY_UNKNOWN;
    const key = (session.cli_type === 'opencode' || session.cli_type === 'opencode-cloud')
      ? `opencode:${session.local_session_dir || session.session_id}`
      : `jsonl:${session.transcript}`;
    const cached = this.sourceCache.get(key);
    if (cached?.identity === identity) return cached.state;
    let state = ACTIVITY_UNKNOWN;
    try {
      state = (session.cli_type === 'opencode' || session.cli_type === 'opencode-cloud')
        ? this.readOpenCode(session)
        : this.readTranscript(session.transcript);
    } catch { /* unavailable stays unknown */ }
    if (![ACTIVITY_RUNNING, ACTIVITY_IDLE, ACTIVITY_UNKNOWN].includes(state)) state = ACTIVITY_UNKNOWN;
    this.sourceCache.set(key, { identity, state });
    return state;
  }

  observePane(sessionId, state) {
    if (!sessionId) return;
    if (state !== ACTIVITY_RUNNING && state !== ACTIVITY_IDLE) {
      this.paneObservations.delete(sessionId);
      return;
    }
    this.paneObservations.set(sessionId, { state, at: this.now() });
  }

  observeTurnBoundary(session, state) {
    if (!session?.session_id || (state !== ACTIVITY_RUNNING && state !== ACTIVITY_IDLE)) return;
    this.turnObservations.set(session.session_id, {
      state,
      identity: this.sourceIdentity(session),
      at: this.now(),
    });
  }

  stateFor(session) {
    if (!session) return ACTIVITY_UNKNOWN;
    const lifecycle = lifecycleActivity(session.status);
    if (lifecycle) return lifecycle;
    if (session.parent_session_id) return ACTIVITY_UNKNOWN;

    const pane = this.paneObservations.get(session.session_id);
    if (pane) {
      if (this.now() - pane.at <= this.paneTtlMs) return pane.state;
      this.paneObservations.delete(session.session_id);
    }

    const identity = this.sourceIdentity(session);
    const turn = this.turnObservations.get(session.session_id);
    if (turn) {
      if (turn.identity === identity && this.now() - turn.at <= this.turnObservationTtlMs) return turn.state;
      this.turnObservations.delete(session.session_id);
    }
    return this.sourceActivity(session, identity);
  }

  delete(sessionId) {
    this.turnObservations.delete(sessionId);
    this.paneObservations.delete(sessionId);
  }
}
