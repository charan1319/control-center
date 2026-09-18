// Plan usage limits for both CLIs: how much of the session and weekly windows
// has been consumed, and when each resets.
//
// The two CLIs make this available in completely different ways.
//
// Codex records it itself. Every `token_count` event in a rollout carries a
// `rate_limits` block with `used_percent`, `window_minutes` and `resets_at`, so
// reading the newest rollout that has one is exact and costs nothing.
//
// Claude Code writes no such thing. Its transcripts contain a `quotaLimits`
// record only at the moment a limit is *hit* (`status: "rejected"`), with a
// reset time and no percentage — checked across every transcript on this
// machine. The percentages its own /usage view shows come from
// `GET /api/oauth/usage`, which is what this asks, with the OAuth token the CLI
// already stores. That endpoint is not documented and may change without
// notice, so every failure falls back to the local "limit was hit" record
// rather than breaking the view. The token is read per call, never cached,
// never logged, and never returned to the browser.
//
// A 401 is reported as "sign in again" rather than refreshed here: Claude Code
// rotates that token as it runs, and racing it risks invalidating the session
// the user is working in.

import { readFileSync, readdirSync, statSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { classifySystemInjection } from './transcript.js';

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CACHE_MS = 60_000;

// ─── shared shape ───
// { kind, group, label, percent, severity, resetsAt, scope }

// "session" and "weekly" are what a human calls these; the API's own kinds and
// Codex's window_minutes both map onto them.
export function windowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes <= 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  const days = Math.round(minutes / 1440);
  return days === 7 ? 'weekly' : days === 1 ? 'daily' : `${days}d`;
}

// ─── Claude ───

function claudeToken() {
  const raw = readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8');
  const oauth = JSON.parse(raw)?.claudeAiOauth;
  if (!oauth?.accessToken) throw new Error('no token');
  return { token: oauth.accessToken, expiresAt: oauth.expiresAt || 0, plan: oauth.subscriptionType || null };
}

// The `limits` array is the view the API itself renders from; prefer it, and
// fall back to the older five_hour/seven_day pair if it ever disappears.
export function parseClaudeUsage(body) {
  const out = [];
  if (Array.isArray(body?.limits) && body.limits.length) {
    for (const l of body.limits) {
      if (typeof l?.percent !== 'number') continue;
      const model = l?.scope?.model?.display_name || null;
      out.push({
        kind: l.kind || 'limit',
        group: l.group || null,
        label: l.kind === 'session' ? 'session'
          : l.kind === 'weekly_all' ? 'weekly'
          : model ? `weekly · ${model}`
          : (l.group === 'weekly' ? 'weekly' : l.kind),
        percent: Math.round(l.percent),
        severity: l.severity || 'normal',
        resetsAt: l.resets_at || null,
        scope: model,
      });
    }
    return out;
  }
  for (const [key, label] of [['five_hour', 'session'], ['seven_day', 'weekly']]) {
    const w = body?.[key];
    if (typeof w?.utilization !== 'number') continue;
    out.push({
      kind: key, group: label, label,
      percent: Math.round(w.utilization),
      severity: w.locked_reason ? 'locked' : 'normal',
      resetsAt: w.resets_at || null,
      scope: null,
    });
  }
  return out;
}

// The last thing a transcript said about a limit — used when the API cannot be
// reached. Only ever records a limit being hit, so it is a fact about the past,
// and is reported as such.
export function readLocalClaudeLimit(projectsDir = join(homedir(), '.claude', 'projects'), maxFiles = 40) {
  let best = null;
  let dirs;
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }); } catch { return null; }
  const files = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let entries;
    try { entries = readdirSync(join(projectsDir, d.name)); } catch { continue; }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const p = join(projectsDir, d.name, name);
      try { files.push({ p, m: statSync(p).mtimeMs }); } catch { /* vanished */ }
    }
  }
  files.sort((a, b) => b.m - a.m);
  for (const { p } of files.slice(0, maxFiles)) {
    // Read the tail only: a limit is hit at the end of a turn, and these files
    // reach megabytes.
    for (const line of tailLines(p, 262144)) {
      if (!line.includes('quotaLimits')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const q = obj?.quotaLimits;
      if (!q || typeof q.resetsAt !== 'number') continue;
      if (!best || q.resetsAt > best.resetsAt) {
        best = { resetsAt: q.resetsAt, rateLimitType: q.rateLimitType || null, status: q.status || null };
      }
    }
  }
  if (!best) return null;
  return {
    kind: best.rateLimitType === 'five_hour' ? 'session' : (best.rateLimitType || 'limit'),
    label: best.rateLimitType === 'five_hour' ? 'session' : (best.rateLimitType || 'limit'),
    hit: best.status === 'rejected',
    resetsAt: new Date(best.resetsAt * 1000).toISOString(),
  };
}

// The newest limit rejection in one particular Claude session. Auto-continue
// must use this rather than the account-wide fallback above: a limit reached
// by one pane must never wake every opted-in pane.
export function readClaudeLimitFromTranscript(path, maxBytes = 524288) {
  const lines = tailLines(path, maxBytes);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"quotaLimits"')) continue;
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    const q = obj?.quotaLimits;
    if (q?.status !== 'rejected' || !Number.isFinite(q.resetsAt)) continue;
    return {
      status: q.status,
      rateLimitType: q.rateLimitType || null,
      resetsAt: new Date(q.resetsAt * 1000).toISOString(),
      detectedAt: obj.timestamp || null,
    };
  }
  return null;
}

// True when the target session has genuinely moved on since a rejection. This
// prevents an old reset job from interrupting work that the user already
// resumed manually (or that Claude completed through an alternate allowance).
export function hasClaudeActivityAfter(path, since, options = {}) {
  // Keep accepting the old numeric third argument for callers outside this
  // module, while allowing the scheduler to use a later boundary for human
  // input. A retry before the quota resets cannot have resumed the session;
  // a real assistant response after the rejection can.
  const activityOptions = options && typeof options === 'object' ? options : {};
  const maxBytes = typeof options === 'number'
    ? options
    : activityOptions.maxBytes ?? 2 * 1024 * 1024;
  const sinceMs = Date.parse(since || '');
  if (!Number.isFinite(sinceMs)) return false;
  const requestedHumanSinceMs = Date.parse(activityOptions.humanSince || '');
  const humanSinceMs = Number.isFinite(requestedHumanSinceMs) ? requestedHumanSinceMs : sinceMs;
  for (const line of tailLines(path, maxBytes)) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const at = Date.parse(obj?.timestamp || '');
    if (!Number.isFinite(at) || at <= sinceMs) continue;
    if (obj.quotaLimits) continue; // repeated synthetic rejection, not resumed work
    if (obj.type === 'queue-operation' && obj.operation === 'enqueue' && typeof obj.content === 'string') {
      // Claude stores task notifications, peer messages, and other transport
      // records in the same queue as user-authored prompts. They do not mean
      // that the human resumed the session.
      if (obj.content.trimStart().startsWith('<agent-message') ||
          classifySystemInjection(obj.content, obj.timestamp, obj)) continue;
      if (at > humanSinceMs) return true;
      continue;
    }
    if (obj.type === 'user') {
      if (obj.isSidechain === true || obj.isMeta === true || obj.promptSource === 'system' || obj.sourceToolAssistantUUID) continue;
      if (obj.origin?.kind === 'peer' || obj.origin?.kind === 'task-notification') continue;
      const content = obj.message?.content;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
          : '';
      if (text && classifySystemInjection(text, obj.timestamp, obj)) continue;
      // A user record containing only tool results is model/tool plumbing even
      // when an older Claude release omitted sourceToolAssistantUUID.
      if (Array.isArray(content) && content.length > 0 && content.every(block => block?.type === 'tool_result')) continue;
      if (at > humanSinceMs) return true;
      continue;
    }
    if (obj.type === 'assistant' && obj.message?.model !== '<synthetic>') return true;
  }
  return false;
}

function tailLines(path, maxBytes) {
  try {
    const fd = openSync(path, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size === 0) return [];
      const readSize = Math.min(maxBytes, size);
      const buf = Buffer.allocUnsafe(readSize);
      readSync(fd, buf, 0, readSize, size - readSize);
      const lines = buf.toString('utf8').split('\n');
      if (size > maxBytes) lines.shift(); // first line may be partial
      return lines;
    } finally { closeSync(fd); }
  } catch { return []; }
}

let claudeCache = { at: 0, value: null };

export async function readClaudeLimits({ now = Date.now(), fetchImpl = fetch } = {}) {
  if (claudeCache.value && now - claudeCache.at < CACHE_MS) return claudeCache.value;

  let creds;
  try { creds = claudeToken(); } catch {
    const local = readLocalClaudeLimit();
    const value = { source: local ? 'local' : null, limits: [], local, error: 'not signed in' };
    claudeCache = { at: now, value };
    return value;
  }

  let value;
  try {
    const res = await fetchImpl(CLAUDE_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      // Deliberately not refreshed here — see the note at the top.
      value = { source: 'local', limits: [], local: readLocalClaudeLimit(), plan: creds.plan, error: 'sign in again (claude /login)' };
    } else if (!res.ok) {
      value = { source: 'local', limits: [], local: readLocalClaudeLimit(), plan: creds.plan, error: `usage endpoint returned ${res.status}` };
    } else {
      const limits = parseClaudeUsage(await res.json());
      value = limits.length
        ? { source: 'api', limits, plan: creds.plan, local: null, error: null }
        : { source: 'local', limits: [], local: readLocalClaudeLimit(), plan: creds.plan, error: 'usage endpoint returned nothing recognisable' };
    }
  } catch (err) {
    value = { source: 'local', limits: [], local: readLocalClaudeLimit(), plan: creds.plan, error: err?.name === 'TimeoutError' ? 'usage endpoint timed out' : 'usage endpoint unreachable' };
  }
  claudeCache = { at: now, value };
  return value;
}

// ─── Codex ───

export function parseCodexRateLimits(rate) {
  if (!rate || typeof rate !== 'object') return [];
  const out = [];
  for (const key of ['primary', 'secondary']) {
    const w = rate[key];
    if (!w || typeof w.used_percent !== 'number') continue;
    const label = windowLabel(w.window_minutes);
    out.push({
      kind: key,
      group: (w.window_minutes || 0) >= 1440 ? 'weekly' : 'session',
      label: label || key,
      percent: Math.round(w.used_percent),
      severity: w.used_percent >= 100 ? 'exhausted' : w.used_percent >= 80 ? 'warning' : 'normal',
      resetsAt: Number.isFinite(w.resets_at) ? new Date(w.resets_at * 1000).toISOString() : null,
      scope: rate.limit_name || null,
    });
  }
  return out;
}

// Newest rollout first, so the freshest rate-limit block wins. Codex's limits
// are account-wide, so which session recorded them does not matter.
export function listCodexRollouts(root = join(homedir(), '.codex', 'sessions'), limit = 12) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* vanished */ }
      }
    }
  };
  walk(root, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit);
}

export function readCodexLimits({ root, maxFiles = 12 } = {}) {
  for (const { path, mtime } of listCodexRollouts(root, maxFiles)) {
    // Scan the tail backwards for the most recent non-null rate_limits.
    const lines = tailLines(path, 524288);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      const rate = obj?.payload?.rate_limits;
      const limits = parseCodexRateLimits(rate);
      if (limits.length) {
        return { source: 'rollout', limits, measuredAt: new Date(mtime).toISOString(), error: null };
      }
    }
  }
  return { source: null, limits: [], measuredAt: null, error: 'no rate-limit data in any recent rollout' };
}
