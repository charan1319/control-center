import { execFile as execFileCallback } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

const execFile = promisify(execFileCallback);

export const LOCAL_SESSION_STATES = new Set(['active', 'paused']);

export function isWithinDirectory(path, root) {
  if (typeof path !== 'string' || typeof root !== 'string') return false;
  const remainder = relative(resolve(root), resolve(path));
  return remainder === '' || (!remainder.startsWith('..') && !remainder.includes(`..${sep}`));
}

// OpenCode persists the assistant's completion timestamp into its SQLite
// message document. A missing DB is normal while the TUI is still starting;
// it is deliberately not treated as idle, because stopping the model then
// would make a launch race look like a safe pause.
export function openCodeTurnState(stateDir) {
  const dbPath = join(stateDir || '', 'data', 'opencode', 'opencode.db');
  if (!stateDir || !existsSync(dbPath)) return 'unknown';
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT data FROM message ORDER BY time_updated DESC, id DESC LIMIT 1').get();
    if (!row) return 'idle';
    const data = JSON.parse(row.data);
    if (data?.role === 'assistant') {
      return Number.isFinite(data?.time?.completed) ? 'idle' : 'busy';
    }
    // A user message without its completed assistant reply means the agent is
    // still working (or recovering a just-interrupted turn).
    return data?.role === 'user' ? 'busy' : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    try { db?.close(); } catch { /* read-only handle already closed */ }
  }
}

// The wrapper creates the XDG directories before OpenCode has made a
// conversation, so directory existence alone cannot select `--continue`.
export function hasOpenCodeConversation(stateDir) {
  const dbPath = join(stateDir || '', 'data', 'opencode', 'opencode.db');
  if (!stateDir || !existsSync(dbPath)) return false;
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return !!db.prepare('SELECT 1 FROM message LIMIT 1').get();
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* read-only handle already closed */ }
  }
}

export function localPauseDecision({ session, turnState, activeOwnerId }) {
  if (!session || session.cli_type !== 'opencode') return { ok: false, error: 'Only local OpenCode sessions can pause the GPU' };
  if (session.status !== 'active') return { ok: false, error: 'This local session is not running' };
  if (activeOwnerId && activeOwnerId !== session.session_id) return { ok: false, error: 'Another local session owns the GPU' };
  if (turnState !== 'idle') {
    return { ok: false, error: turnState === 'busy'
      ? 'Wait for the current OpenCode turn to finish before pausing the GPU'
      : 'OpenCode state is still starting or unavailable; wait for the session to become idle before pausing' };
  }
  return { ok: true };
}

export function localResumeDecision({ session, activeOwnerId }) {
  if (!session || session.cli_type !== 'opencode') return { ok: false, error: 'Only local OpenCode sessions can resume the GPU' };
  if (session.status !== 'paused') return { ok: false, error: 'This local session is not paused' };
  if (activeOwnerId && activeOwnerId !== session.session_id) return { ok: false, error: 'Another local session owns the GPU; pause it before resuming this one' };
  return { ok: true };
}

export class LocalModelManager {
  constructor({ service, healthUrl, openCodeUrl, startupTimeoutMs = 120_000, pollMs = 1_000, exec = execFile, fetchFn = fetch } = {}) {
    this.service = service;
    this.healthUrl = healthUrl;
    this.openCodeUrl = openCodeUrl?.replace(/\/$/, '');
    this.startupTimeoutMs = startupTimeoutMs;
    this.pollMs = pollMs;
    this.exec = exec;
    this.fetchFn = fetchFn;
  }

  async serviceAction(action) {
    if (!this.service) throw new Error('Local model service is not configured');
    await this.exec('systemctl', ['--user', action, this.service], { timeout: 30_000 });
  }

  async serviceIsActive() {
    try {
      await this.exec('systemctl', ['--user', 'is-active', '--quiet', this.service], { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  async healthy() {
    if (!this.healthUrl) return false;
    try {
      const response = await this.fetchFn(this.healthUrl, { signal: AbortSignal.timeout(5_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async fetchJson(url) {
    const response = await this.fetchFn(url, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`Local control request failed (${response.status})`);
    return response.json();
  }

  // The OpenCode TUI's local API is authoritative about an agent loop. Its
  // history DB is not: an assistant can persist a completed tool-call message
  // in the moment before the next tool starts. llama.cpp slots are checked as
  // a second, independent safety gate before stopping its process.
  async pauseReadiness(directory) {
    if (!this.openCodeUrl || !this.healthUrl || !directory) return { idle: false, reason: 'control API is unavailable' };
    try {
      const [health, status, slots] = await Promise.all([
        this.fetchJson(`${this.openCodeUrl}/global/health`),
        this.fetchJson(`${this.openCodeUrl}/session/status?directory=${encodeURIComponent(directory)}`),
        this.fetchJson(new URL('/slots', this.healthUrl).toString()),
      ]);
      if (!health) return { idle: false, reason: 'OpenCode control API is unavailable' };
      const states = Array.isArray(status)
        ? status
        : (Array.isArray(status?.data)
          ? status.data
          : Object.values(status || {}).filter(value => value && typeof value === 'object' && 'type' in value));
      if (!states.length || states.some(state => state?.type !== 'idle')) {
        return { idle: false, reason: 'OpenCode is still working' };
      }
      const slotList = Array.isArray(slots) ? slots : (Array.isArray(slots?.slots) ? slots.slots : []);
      if (!slotList.length || slotList.some(slot => slot?.is_processing)) {
        return { idle: false, reason: 'The local model is still processing' };
      }
      return { idle: true };
    } catch {
      // A lost control server is never evidence of a completed turn.
      return { idle: false, reason: 'Unable to verify that OpenCode and the local model are idle' };
    }
  }

  async openCodeHealthy() {
    if (!this.openCodeUrl) return false;
    try {
      const health = await this.fetchJson(`${this.openCodeUrl}/global/health`);
      return health?.healthy === true;
    } catch {
      return false;
    }
  }

  async waitForOpenCode() {
    const deadline = Date.now() + Math.min(this.startupTimeoutMs, 30_000);
    while (Date.now() <= deadline) {
      if (await this.openCodeHealthy()) return;
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
    }
    throw new Error('OpenCode TUI control server did not become ready');
  }

  async waitForOpenCodeExit(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      if (!await this.openCodeHealthy()) return;
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
    }
    throw new Error('OpenCode did not exit cleanly; the GPU was left running');
  }

  async ensureReady() {
    const wasActive = await this.serviceIsActive();
    if (!wasActive) await this.serviceAction('start');
    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() <= deadline) {
      if (await this.healthy()) return { started: !wasActive };
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
    }
    // Do not leak GPU memory when a model this manager just started never
    // becomes ready. An already-running process is deliberately left alone.
    if (!wasActive) {
      try { await this.stop(); } catch { /* original readiness error is clearer */ }
    }
    throw new Error(`Local model service did not become healthy within ${Math.round(this.startupTimeoutMs / 1000)} seconds`);
  }

  async stop() {
    await this.serviceAction('stop');
  }
}
