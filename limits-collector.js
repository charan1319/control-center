// Plan limits, checked on a schedule and kept.
//
// limits.js answers "how much is left right now?" for a dashboard that is open
// and asking. This module keeps the answer. Every reading is stored with the
// time it was taken and where it came from, a timer takes one when nothing else
// has, and the latest reading per window is served to the Limits view — and to
// anything else that wants the numbers with no browser open, such as a phone
// widget reading /api/limits/snapshot.
//
// The readings this module goes and gets come only from what the CLIs report
// about themselves, through their own sign-in:
//
//   Claude Code  the `rate_limits` block it hands a status line script
//                (documented; both windows; arrives after every reply in any
//                interactive session on this machine), and, when that has gone
//                quiet, the `rate_limit_event` a one-line `claude -p` run
//                prints (documented event; which windows it carries depends on
//                the CLI version).
//   Codex        `account/rateLimits/read` on `codex app-server` (the CLI's own
//                JSON-RPC interface), falling back to the newest rollout.
//   Gemini       `agy usage --json`, the Antigravity CLI's own quota command.
//                A personal Google account (Free, AI Plus, Pro, Ultra) has run
//                through Antigravity CLI since Gemini CLI stopped serving it in
//                June 2026, so that is where its Gemini quota is reported.
//                Off unless Antigravity is set up for this server.
//
// It never opens a credentials file and never calls a usage endpoint itself.
// What the dashboard's older on-demand reader (limits.js) has already fetched
// is recorded too when that reader runs, so the two views cannot disagree, but
// nothing here makes it run.
//
// None of this could be exercised against a signed-in account when it was
// written, so every source fails soft: a reader that returns nothing leaves the
// last reading in place, marked with its age, and says why in the snapshot.

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { windowLabel } from './limits.js';

export const SOURCES = ['statusline', 'headless', 'app-server', 'rollout', 'usage-endpoint', 'agy-usage'];
const PROVIDERS = ['claude', 'codex', 'gemini'];
const KNOWN_WINDOWS = { five_hour: 300, seven_day: 10080 };
const HOUR_MS = 3_600_000;

// ─── small helpers ───

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// One decimal is all any source reports, and it keeps "the same reading again"
// comparable across sources that round differently.
function roundPercent(value) {
  if (!finite(value) || value < 0) return null;
  return Math.round(Math.min(value, 999) * 10) / 10;
}

// Both CLIs stamp resets in Unix seconds; accept milliseconds and ISO strings
// too, since the fields are not typed anywhere this code can check.
export function toIso(value) {
  if (finite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

export function windowKeyForMinutes(minutes) {
  if (minutes === 300) return 'five_hour';
  if (minutes === 10080) return 'seven_day';
  return Number.isInteger(minutes) && minutes > 0 ? `window_${minutes}m` : null;
}

function baseKey(key) {
  return String(key).split(':')[0];
}

export function windowMinutesForKey(key) {
  const base = baseKey(key);
  if (KNOWN_WINDOWS[base]) return KNOWN_WINDOWS[base];
  const match = /^window_(\d+)m$/.exec(base);
  return match ? Number(match[1]) : null;
}

// "5-hour" and "Weekly" for both CLIs: the two name their windows differently
// and the point of one screen is not having to translate.
export function labelForWindow(key, windowMinutes, scope) {
  const base = baseKey(key);
  const minutes = windowMinutes || windowMinutesForKey(key);
  const name = base.startsWith('five_hour') || minutes === 300 ? '5-hour'
    : base.startsWith('seven_day') || minutes === 10080 ? 'Weekly'
      : windowLabel(minutes) || base.replace(/_/g, ' ');
  return scope ? `${name} · ${scope}` : name;
}

function severityFor(percent) {
  return percent >= 100 ? 'exhausted' : percent >= 80 ? 'warning' : 'normal';
}

function cleanScope(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f:]/g, ' ').trim().slice(0, 60);
  return text || null;
}

function reading(provider, key, percent, resetsAt, windowMinutes = null, scope = null) {
  const rounded = roundPercent(percent);
  if (rounded === null || !key) return null;
  return {
    provider,
    key: scope ? `${key}:${scope}` : key,
    percent: rounded,
    resetsAt: toIso(resetsAt),
    windowMinutes: Number.isInteger(windowMinutes) && windowMinutes > 0 ? windowMinutes : windowMinutesForKey(key),
    scope,
  };
}

function shortError(value, fallback) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return (text || fallback).slice(0, 200);
}

// ─── Claude: status line input ───
// https://code.claude.com/docs/en/statusline — `rate_limits.five_hour` and
// `rate_limits.seven_day`, each `{ used_percentage: 0-100, resets_at: <unix s> }`.
// Present for Pro, Max and Ultra plans once the session has had its first
// reply; either window may be missing, and one is dropped when it resets.

export function parseStatuslineRateLimits(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return [];
  const out = [];
  for (const key of Object.keys(KNOWN_WINDOWS)) {
    const window = rateLimits[key];
    if (!window || typeof window !== 'object') continue;
    const item = reading('claude', key, window.used_percentage, window.resets_at);
    if (item) out.push(item);
  }
  return out;
}

// ─── Claude: `rate_limit_event` from a `claude -p --output-format stream-json` run ───
// The event and `status` / `resetsAt` / `utilization` (a 0-1 fraction) are in
// the Agent SDK reference. Recent CLIs also attach `unifiedWindows`, one entry
// per window with its own utilization and reset; older ones describe a single
// window, and only say how full it is once a warning threshold has passed. So:
// take every window that carries a number and invent none.

function fractionToPercent(value) {
  if (!finite(value) || value < 0) return null;
  // Documented as a fraction. A value well above 1 can only be a percentage.
  return value <= 1.5 ? value * 100 : value;
}

export function parseClaudeRateLimitEvent(info) {
  if (!info || typeof info !== 'object') return [];
  const out = [];
  const windows = info.unifiedWindows;
  if (windows && typeof windows === 'object' && !Array.isArray(windows)) {
    for (const [name, window] of Object.entries(windows)) {
      if (!window || typeof window !== 'object' || !/^[a-z0-9_]{1,40}$/.test(name)) continue;
      const item = reading('claude', name, fractionToPercent(window.utilization), window.resetsAt);
      if (item) out.push(item);
    }
  }
  const type = typeof info.rateLimitType === 'string' && /^[a-z0-9_]{1,40}$/.test(info.rateLimitType)
    ? info.rateLimitType : null;
  if (type && type !== 'overage' && !out.some(item => item.key === type)) {
    // A rejection is the one case with no utilization that still pins the
    // number: the window is spent.
    const percent = finite(info.utilization) ? fractionToPercent(info.utilization)
      : info.status === 'rejected' ? 100 : null;
    const item = reading('claude', type, percent, info.resetsAt);
    if (item) out.push(item);
  }
  return out;
}

// ─── Codex: `account/rateLimits/read` result ───
// { rateLimits: { primary, secondary }, rateLimitsByLimitId?: { <id>: {...} } },
// each window `{ usedPercent, windowDurationMins, resetsAt }`. A window is named
// by its length, never its slot: a weekly-only plan reports weekly as primary.

function resetCreditsFrom(value) {
  if (finite(value)) return { available: Math.max(0, Math.round(value)), nextExpiresAt: null };
  if (!value || typeof value !== 'object') return null;
  const list = Array.isArray(value) ? value
    : Array.isArray(value.credits) ? value.credits
      : Array.isArray(value.items) ? value.items : null;
  const usable = (list || []).filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const status = typeof entry.status === 'string' ? entry.status.toLowerCase() : '';
    return !status || ['available', 'active', 'earned', 'granted', 'unused'].includes(status);
  });
  const counted = !Array.isArray(value) && finite(value.availableCount) ? value.availableCount
    : !Array.isArray(value) && finite(value.available) ? value.available
      : list ? usable.length : null;
  if (counted === null) return null;
  const expiries = usable
    .map(entry => toIso(entry.expiresAt ?? entry.expires_at))
    .filter(Boolean)
    .sort();
  return { available: Math.max(0, Math.round(counted)), nextExpiresAt: expiries[0] || null };
}

export function parseCodexAppServerResult(result) {
  const empty = { readings: [], plan: null, credits: null, resetCredits: null };
  if (!result || typeof result !== 'object') return empty;

  const buckets = [];
  const byId = result.rateLimitsByLimitId;
  if (byId && typeof byId === 'object' && !Array.isArray(byId)) {
    for (const [id, snapshot] of Object.entries(byId)) {
      if (snapshot && typeof snapshot === 'object') buckets.push({ id, snapshot });
    }
  }
  const single = result.rateLimits && typeof result.rateLimits === 'object' ? result.rateLimits : null;
  const mainId = (single && typeof single.limitId === 'string' && single.limitId)
    || (buckets.some(bucket => bucket.id === 'codex') ? 'codex' : buckets.length === 1 ? buckets[0].id : 'codex');
  if (single && !buckets.some(bucket => bucket.id === mainId)) buckets.unshift({ id: mainId, snapshot: single });

  const readings = [];
  for (const { id, snapshot } of buckets) {
    const scope = id === mainId ? null : cleanScope(snapshot.limitName) || cleanScope(id);
    for (const slot of ['primary', 'secondary']) {
      const window = snapshot[slot];
      if (!window || typeof window !== 'object') continue;
      const minutes = Number.isInteger(window.windowDurationMins) ? window.windowDurationMins : null;
      const item = reading('codex', windowKeyForMinutes(minutes) || slot, window.usedPercent, window.resetsAt, minutes, scope);
      if (item && !readings.some(existing => existing.key === item.key)) readings.push(item);
    }
  }

  const main = buckets.find(bucket => bucket.id === mainId)?.snapshot || single || {};
  const plan = [main.planType, result.planType].find(value => typeof value === 'string' && value) || null;
  const rawCredits = main.credits && typeof main.credits === 'object' ? main.credits : null;
  const credits = rawCredits && rawCredits.hasCredits === true
    ? { unlimited: rawCredits.unlimited === true, balance: typeof rawCredits.balance === 'string' ? rawCredits.balance.slice(0, 24) : null }
    : null;
  // Banked resets. The method list names them ("earned rate-limit reset") but
  // the shape of the count is taken from third-party notes, not from a schema,
  // so this reads the forms seen there and otherwise reports nothing.
  const resetCredits = resetCreditsFrom(result.rateLimitResetCredits ?? main.rateLimitResetCredits);
  return { readings, plan: plan ? plan.slice(0, 40) : null, credits, resetCredits };
}

// ─── Gemini: `agy usage --json` ───
// Antigravity CLI documents the command ("Show your model quota without
// starting the TUI. Add --json ... for scripts") but not what the JSON looks
// like. The shape read here is the one third-party tools parse today:
//
//   { status: "SUCCESS", response: "<the same rows as text>",
//     command: { data: { groups: [ { name: "Gemini Models", buckets: [
//       { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly",
//         remaining_fraction: 0.99, reset_time: "2026-12-14T05:43:25Z" },
//       { id: "gemini-5h", window: "5h", ... } ] },
//       { name: "Claude and GPT models", buckets: [ ... ] } ] } } }
//
// Quota is per model group. A Free or AI Plus account has a weekly window only;
// Pro and Ultra add a five-hour one. The numbers are what is *left*, as a
// fraction, so they are turned round to match every other window here. Anything
// that does not carry a number is left out rather than guessed at.

const AGY_MAIN_BUCKETS = ['gemini-weekly', 'gemini-5h'];

// What agy says when it has no numbers, turned into what to do about it. The
// same sentences arrive on stderr with a failing exit code or inside the JSON,
// depending on the version.
function agyFailure(said, fallback) {
  const text = typeof said === 'string' ? said : '';
  if (/api[\s_-]?key/i.test(text)) {
    return { apiKey: true, error: 'agy is signed in with a Gemini API key, which has no account quota to read' };
  }
  if (/unknown (sub)?command|unknown flag|unknown shorthand|unrecognized/i.test(text)) {
    return { unsupported: true, error: 'this Antigravity CLI has no `agy usage --json` (added in 1.5.22); run `agy update` on the server' };
  }
  if (/authentication required|unauthenticated|not (signed|logged)[\s-]?in|(signed|logged) out|to (log|sign) in|please (log|sign) in/i.test(text)) {
    return { signedOut: true, error: 'Antigravity CLI is not signed in on this server (run `agy login` there)' };
  }
  return { error: shortError(text, fallback) };
}

// How long a bucket's window is: from `window` ("weekly", "5h") where it says,
// else from the id ("gemini-weekly") or the label ("Five Hour Limit Remaining").
function agyWindowMinutes(bucket) {
  for (const value of [bucket.window, bucket.id, bucket.name]) {
    if (typeof value !== 'string') continue;
    const text = value.trim().toLowerCase();
    const stated = /^(\d{1,4})\s*(m|min|h|d)$/.exec(text);
    if (stated) return Number(stated[1]) * (stated[2] === 'h' ? 60 : stated[2] === 'd' ? 1440 : 1);
    if (/\b(weekly|week|seven[\s_-]?day)\b/.test(text)) return 10080;
    if (/\b(5[\s_-]?h(ou)?r?|five[\s_-]?hour)\b/.test(text)) return 300;
    if (/\b(daily|day)\b/.test(text)) return 1440;
  }
  return null;
}

// A reset that is not ahead of the reading says nothing about when the window
// comes back: an unused window is stamped with the epoch. Dropped, not shown.
function agyReset(value, nowMs) {
  const iso = toIso(value);
  if (!iso) return null;
  const ms = Date.parse(iso);
  return ms > nowMs && ms - nowMs <= 35 * 24 * HOUR_MS ? iso : null;
}

function agyGroupScope(name) {
  return cleanScope(typeof name === 'string' ? name.replace(/\s+models?$/i, '') : null);
}

export function parseAgyUsage(raw, { now = Date.now() } = {}) {
  const empty = error => ({ readings: [], error });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty('agy usage printed something other than a JSON object');
  const said = [raw.error, raw.message, raw.response].find(value => typeof value === 'string' && value.trim());
  if (typeof raw.status === 'string' && raw.status.toUpperCase() !== 'SUCCESS') {
    return empty(agyFailure(said, `agy usage ended with status ${raw.status.slice(0, 32)}`).error);
  }
  if (typeof raw.error === 'string' && raw.error.trim()) return empty(agyFailure(raw.error, 'agy usage reported an error').error);

  const data = [raw.command?.data, raw.data, raw].find(value => value && typeof value === 'object' && !Array.isArray(value)) || {};
  const groups = (Array.isArray(data.groups) ? data.groups : []).filter(group => group && typeof group === 'object');
  if (groups.length === 0) {
    // What agy says instead of numbers: an API key or a Cloud account has no
    // account quota, and the reason is worth more than "nothing found".
    const why = [data.description, said].find(value => typeof value === 'string' && value.trim());
    return empty(agyFailure(why, 'agy usage answered without any quota group').error);
  }

  const bucketsOf = group => (Array.isArray(group.buckets) ? group.buckets : []).filter(bucket => bucket && typeof bucket === 'object');
  // The account's shared Gemini quota is the one without a scope: the group
  // holding the shared buckets, or failing that the only group named Gemini.
  // Every other group (third-party models, a model with a pool of its own)
  // keeps its name as scope, so it can never overwrite the shared windows.
  const named = groups.filter(group => typeof group.name === 'string' && /gemini/i.test(group.name));
  const main = groups.find(group => bucketsOf(group).some(bucket => AGY_MAIN_BUCKETS.includes(bucket.id)))
    || (named.length === 1 ? named[0] : null);

  const readings = [];
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  for (const group of groups) {
    const scope = group === main ? null : agyGroupScope(group.name) || 'other models';
    for (const bucket of bucketsOf(group)) {
      // A switched-off bucket (the five-hour one once the week is spent) still
      // reads as full; it is not a window to show.
      if (bucket.disabled === true) continue;
      const left = [bucket.remaining_fraction, bucket.remainingFraction].find(finite);
      if (!finite(left) || left < 0 || left > 1.0001) continue;
      const minutes = agyWindowMinutes(bucket);
      const fallbackKey = typeof bucket.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(bucket.id)
        ? bucket.id.toLowerCase().replace(/-/g, '_') : null;
      const item = reading('gemini', windowKeyForMinutes(minutes) || fallbackKey, (1 - Math.min(left, 1)) * 100,
        agyReset(bucket.reset_time ?? bucket.resetTime, nowMs), minutes, scope);
      if (item && !readings.some(existing => existing.key === item.key)) readings.push(item);
    }
  }
  if (readings.length === 0) return empty('agy usage listed its model groups without any quota number');
  return { readings, error: null };
}

// ─── the shape limits.js already produces ───
// Used for the Codex rollout fallback and for recording what the dashboard's
// on-demand reader fetched.

// "5h" / "3d" / "60 min" / "daily" / "weekly", as limits.js labels a Codex window.
function minutesFromCodexLabel(label) {
  if (label === 'weekly') return 10080;
  if (label === 'daily') return 1440;
  const match = /^(\d+)\s*(h|d|min)$/.exec(typeof label === 'string' ? label : '');
  if (!match) return null;
  return Number(match[1]) * (match[2] === 'h' ? 60 : match[2] === 'd' ? 1440 : 1);
}

export function readingsFromPlanLimits(provider, planLimits) {
  const out = [];
  for (const limit of Array.isArray(planLimits?.limits) ? planLimits.limits : []) {
    if (!limit || !finite(limit.percent)) continue;
    const kind = typeof limit.kind === 'string' ? limit.kind : '';
    const scope = cleanScope(limit.scope);
    let key = null;
    let minutes = null;
    if (provider === 'claude') {
      key = limit.group === 'session' || kind === 'session' || kind === 'five_hour' ? 'five_hour'
        : limit.group === 'weekly' || kind.startsWith('weekly') || kind === 'seven_day' ? 'seven_day'
          : /^[a-z0-9_]{1,40}$/.test(kind) ? kind : null;
    } else {
      minutes = minutesFromCodexLabel(limit.label);
      key = windowKeyForMinutes(minutes)
        || (limit.group === 'weekly' ? 'seven_day' : limit.group === 'session' ? 'five_hour' : null);
    }
    // A per-model window keeps its scope in the key, so it never overwrites the
    // account-wide one.
    const item = reading(provider, key, limit.percent, limit.resetsAt, minutes, scope);
    if (item && !out.some(existing => existing.key === item.key)) out.push(item);
  }
  return out;
}

// ─── storage ───
// One row per run of identical readings rather than one per reading: a window
// that sits at 41% for three hours is two timestamps, not thirty-six rows.

function sameReset(a, b) {
  if (!a || !b) return a === b || (!a && !b);
  // Sources stamp the same reset a second or two apart.
  return Math.abs(Date.parse(a) - Date.parse(b)) <= 120_000;
}

export class LimitReadingStore {
  constructor(database, { now = () => Date.now(), historyDays = 30 } = {}) {
    if (!database?.prepare || !database?.exec || typeof now !== 'function') {
      throw new TypeError('LimitReadingStore requires a better-sqlite3 database and optional now callback');
    }
    this.database = database;
    this.now = now;
    this.historyDays = Number.isInteger(historyDays) && historyDays > 0 ? historyDays : 30;
    this.sincePrune = 0;
    database.exec(`
      CREATE TABLE IF NOT EXISTS limit_readings (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        provider       TEXT NOT NULL,
        window_key     TEXT NOT NULL,
        percent        REAL NOT NULL,
        resets_at      TEXT,
        window_minutes INTEGER,
        scope          TEXT,
        source         TEXT NOT NULL,
        first_at       TEXT NOT NULL,
        last_at        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_limit_readings_window
        ON limit_readings (provider, window_key, last_at);
      CREATE TABLE IF NOT EXISTS limit_state (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.selectCovering = database.prepare(`
      SELECT id FROM limit_readings
      WHERE provider = ? AND window_key = ? AND first_at <= ? AND last_at >= ? LIMIT 1
    `);
    this.selectPrevious = database.prepare(`
      SELECT * FROM limit_readings WHERE provider = ? AND window_key = ? AND last_at < ?
      ORDER BY last_at DESC, id DESC LIMIT 1
    `);
    this.insertRow = database.prepare(`
      INSERT INTO limit_readings (provider, window_key, percent, resets_at, window_minutes, scope, source, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.extendRow = database.prepare('UPDATE limit_readings SET last_at = ? WHERE id = ?');
    this.selectSince = database.prepare(`
      SELECT * FROM limit_readings WHERE provider = ? AND last_at >= ?
      ORDER BY last_at DESC, id DESC
    `);
    this.selectHistory = database.prepare(`
      SELECT * FROM limit_readings WHERE last_at >= ?
      ORDER BY first_at ASC, id ASC
    `);
    this.deleteBefore = database.prepare('DELETE FROM limit_readings WHERE last_at < ?');
    this.selectState = database.prepare('SELECT value_json FROM limit_state WHERE key = ?');
    this.upsertState = database.prepare(`
      INSERT INTO limit_state (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `);
    this.recordTransaction = database.transaction((readings, source, at) => {
      let changed = 0;
      for (const item of readings) {
        // A moment that a stored run already spans needs nothing added. This is
        // what makes re-reading an unchanged rollout, or the same reading
        // arriving twice, a no-op, and it keeps a reading older than the newest
        // one (a rollout written before the last app-server read) from being
        // stored again on every check.
        if (this.selectCovering.get(item.provider, item.key, at, at)) continue;
        const previous = this.selectPrevious.get(item.provider, item.key, at);
        if (previous && previous.source === source
            && Math.abs(previous.percent - item.percent) < 0.05
            && sameReset(previous.resets_at, item.resetsAt)) {
          this.extendRow.run(at, previous.id);
        } else {
          this.insertRow.run(item.provider, item.key, item.percent, item.resetsAt, item.windowMinutes, item.scope, source, at, at);
        }
        changed += 1;
      }
      return changed;
    });
  }

  nowIso() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    return (Number.isFinite(date.getTime()) ? date : new Date()).toISOString();
  }

  // Stores readings taken at `measuredAt` (default: now). Returns how many
  // rows were written or extended.
  record(readings, { source, measuredAt } = {}) {
    if (!SOURCES.includes(source)) throw new TypeError(`unknown limit source: ${source}`);
    const valid = (Array.isArray(readings) ? readings : []).filter(item =>
      item && PROVIDERS.includes(item.provider) && typeof item.key === 'string' && item.key && finite(item.percent));
    if (valid.length === 0) return 0;
    const at = toIso(measuredAt) || this.nowIso();
    const changed = this.recordTransaction(valid, source, at);
    this.sincePrune += 1;
    if (this.sincePrune >= 200) this.prune();
    return changed;
  }

  // The newest row for each window of a provider, ignoring anything last seen
  // more than `maxAgeDays` ago (a window nothing reports any more).
  latest(provider, { maxAgeDays = 8 } = {}) {
    const since = new Date(Date.parse(this.nowIso()) - maxAgeDays * 24 * HOUR_MS).toISOString();
    const seen = new Map();
    for (const row of this.selectSince.all(provider, since)) {
      if (!seen.has(row.window_key)) seen.set(row.window_key, row);
    }
    return [...seen.values()];
  }

  history({ hours = 168 } = {}) {
    const since = new Date(Date.parse(this.nowIso()) - hours * HOUR_MS).toISOString();
    return this.selectHistory.all(since);
  }

  prune() {
    this.sincePrune = 0;
    const cutoff = new Date(Date.parse(this.nowIso()) - this.historyDays * 24 * HOUR_MS).toISOString();
    return this.deleteBefore.run(cutoff).changes;
  }

  getState(key) {
    try {
      const row = this.selectState.get(key);
      const value = row ? JSON.parse(row.value_json) : null;
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }

  setState(key, value) {
    this.upsertState.run(key, JSON.stringify(value ?? {}), this.nowIso());
  }
}

// ─── running the CLIs ───

function childEnv(extra = {}) {
  // CC_SKIP_REPORT keeps Control Center's own hooks quiet for these runs: they
  // are not sessions and must not appear as any.
  return { ...process.env, CC_SKIP_REPORT: '1', ...extra };
}

function lineReader(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
    }
    // A CLI that never ends its line must not grow this without bound.
    if (buffer.length > 1_000_000) buffer = '';
  });
  stream.on('end', () => { if (buffer.trim()) onLine(buffer.trim()); buffer = ''; });
}

function stopChild(child) {
  try { child.stdin?.end(); } catch { /* already closed */ }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
  hard.unref?.();
  child.once('close', () => clearTimeout(hard));
}

// Ask the Codex CLI's own app server for the account's rate limits. Nothing is
// sent to the model, so this costs no usage. Resolves, never rejects.
export function readCodexAppServer({ bin = 'codex', timeoutMs = 20_000, spawnImpl = spawn, clientVersion = '0.0.0' } = {}) {
  return new Promise(resolve => {
    let done = false;
    let child;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) stopChild(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'codex app-server did not answer in time' }), timeoutMs);
    timer.unref?.();

    try {
      child = spawnImpl(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env: childEnv() });
    } catch (err) {
      finish({ ok: false, missing: err?.code === 'ENOENT', error: shortError(err?.message, 'could not start codex') });
      return;
    }
    const send = message => {
      try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* reported by close */ }
    };
    child.on('error', err => finish({
      ok: false,
      missing: err?.code === 'ENOENT',
      error: err?.code === 'ENOENT'
        ? `${bin} was not found on the server's PATH (set CC_CODEX_BIN to its full path)`
        : shortError(err?.message, 'could not start codex'),
    }));
    child.stdin.on('error', () => { /* a closed pipe is reported by close */ });
    child.on('close', code => finish({ ok: false, error: `codex app-server exited (${code ?? 'signal'}) before answering` }));

    lineReader(child.stdout, line => {
      if (!line.startsWith('{')) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      // Anything with a method is the server talking first (a notification or a
      // request of its own), not an answer to ours, whatever its id.
      if (!message || typeof message !== 'object' || typeof message.method === 'string') return;
      if (message.id === 1) {
        if (message.error) return finish({ ok: false, error: shortError(message.error.message, 'codex app-server refused to initialize') });
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (message.id === 2) {
        if (message.error) {
          const text = shortError(message.error.message, 'codex app-server could not read rate limits');
          return finish({
            ok: false,
            signedOut: /auth/i.test(text),
            error: /auth/i.test(text) ? 'Codex is not signed in with ChatGPT on this server (run `codex login` there)' : text,
          });
        }
        finish({ ok: true, result: message.result ?? null });
      }
    });

    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'control_center', title: 'Control Center', version: clientVersion } },
    });
  });
}

// Ask the Antigravity CLI for the signed-in account's quota. `agy usage` starts
// no conversation and sends nothing to a model, so this costs no quota.
// Resolves, never rejects.
//
// Deliberately not `agy -p "/usage"`, which older CLIs offer instead: a CLI
// that did not expand the slash command would send it to a model as a prompt,
// on every check. An agy without the subcommand is asked to update instead.
export function readAgyUsage({ bin = 'agy', cwd, timeoutMs = 30_000, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    let done = false;
    let child;
    let stdout = '';
    let stderr = '';
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) stopChild(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'agy usage did not answer in time' }), timeoutMs);
    timer.unref?.();
    const notFound = `${bin} was not found on the server's PATH (set CC_ANTIGRAVITY_BIN to its full path)`;

    try {
      if (cwd) mkdirSync(cwd, { recursive: true });
      // No stdin at all: a CLI with nothing to read cannot sit waiting on a prompt.
      child = spawnImpl(bin, ['usage', '--json'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    } catch (err) {
      finish({ ok: false, missing: err?.code === 'ENOENT', error: err?.code === 'ENOENT' ? notFound : shortError(err?.message, 'could not start agy') });
      return;
    }
    child.on('error', err => finish({
      ok: false,
      missing: err?.code === 'ENOENT',
      error: err?.code === 'ENOENT' ? notFound : shortError(err?.message, 'could not start agy'),
    }));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length < 2_000_000) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < 8_000) stderr += chunk; });

    child.on('close', code => {
      // The answer is one JSON object, on one line or pretty-printed; a notice
      // printed before it must not hide it.
      const text = stdout.trim();
      for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
        if (!candidate.startsWith('{')) continue;
        try {
          const result = JSON.parse(candidate);
          if (result && typeof result === 'object' && !Array.isArray(result)) return finish({ ok: true, result });
        } catch { /* try the next reading of it */ }
      }
      finish({ ok: false, ...agyFailure(`${stderr}\n${stdout}`, `agy usage exited (${code ?? 'signal'}) without an answer`) });
    });
  });
}

const PROBE_PROMPT = 'Reply with the single word OK.';

// The smallest request Claude Code can make: no tools, no MCP servers, a
// one-line system prompt, the cheapest model, nothing saved. It still counts
// against the plan (and starts a 5-hour window if none is running), which is
// why the collector only runs it when nothing fresher exists.
export function claudeProbeArgs({ model = 'haiku', lean = true } = {}) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--max-turns', '1', '--no-session-persistence'];
  if (lean) args.push('--tools', '', '--strict-mcp-config', '--system-prompt', PROBE_PROMPT);
  return args;
}

// Runs one `claude -p` and returns the limits its `rate_limit_event`s carried.
// Resolves, never rejects.
export function runClaudeProbe({ bin = 'claude', model = 'haiku', lean = true, cwd, timeoutMs = 90_000, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    let done = false;
    let child;
    let sawJson = false;
    let resultMessage = null;
    let version = null;
    let status = null;
    const byKey = new Map();
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) stopChild(child);
      resolve({ readings: [...byKey.values()], status, version, lean, ...value });
    };
    const timer = setTimeout(() => finish({ ok: byKey.size > 0, error: byKey.size > 0 ? null : 'claude -p did not finish in time' }), timeoutMs);
    timer.unref?.();

    try {
      if (cwd) mkdirSync(cwd, { recursive: true });
      child = spawnImpl(bin, claudeProbeArgs({ model, lean }), { cwd, stdio: ['pipe', 'pipe', 'ignore'], env: childEnv() });
    } catch (err) {
      finish({ ok: false, missing: err?.code === 'ENOENT', error: shortError(err?.message, 'could not start claude') });
      return;
    }
    child.on('error', err => finish({
      ok: false,
      missing: err?.code === 'ENOENT',
      error: err?.code === 'ENOENT'
        ? `${bin} was not found on the server's PATH (set CC_CLAUDE_BIN to its full path)`
        : shortError(err?.message, 'could not start claude'),
    }));
    child.stdin.on('error', () => { /* reported by close */ });

    lineReader(child.stdout, line => {
      if (!line.startsWith('{')) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== 'object') return;
      sawJson = true;
      if (message.type === 'rate_limit_event') {
        const info = message.rate_limit_info;
        if (typeof info?.status === 'string') status = info.status.slice(0, 32);
        for (const item of parseClaudeRateLimitEvent(info)) byKey.set(item.key, item);
      } else if (message.type === 'system' && message.subtype === 'init') {
        const reported = message.claude_code_version ?? message.version;
        if (typeof reported === 'string') version = reported.slice(0, 32);
      } else if (message.type === 'result') {
        resultMessage = message;
      }
    });

    child.on('close', code => {
      if (byKey.size > 0) return finish({ ok: true, error: null });
      // A flag this CLI does not know ends the run before any JSON is printed;
      // the caller retries without the optional flags.
      if (!sawJson && code !== 0) return finish({ ok: false, flagError: lean, error: `claude -p exited with code ${code ?? 'signal'} before printing anything` });
      if (resultMessage?.is_error) {
        return finish({ ok: false, error: shortError(resultMessage.result, 'claude -p ended with an error') });
      }
      finish({
        ok: false,
        noEvent: true,
        error: 'this Claude Code version printed no limits in a headless run; readings come from the status line only',
      });
    });

    try { child.stdin.end(`${PROBE_PROMPT}\n`); } catch { /* reported by close */ }
  });
}

// ─── the collector ───

function clampInteger(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function normalizeLimitSettings(raw = {}) {
  return {
    // 0 turns the timer off; readings then arrive only from the status line and
    // from an open dashboard.
    checkMinutes: clampInteger(raw.checkMinutes, 15, 0, 1440),
    codexAppServer: raw.codexAppServer !== false,
    claudeProbe: raw.claudeProbe !== false,
    claudeStaleMinutes: clampInteger(raw.claudeStaleMinutes, 60, 10, 1440),
    claudeProbeModel: typeof raw.claudeProbeModel === 'string' && /^[\w.[\]-]{1,80}$/.test(raw.claudeProbeModel) ? raw.claudeProbeModel : 'haiku',
    claudeBin: typeof raw.claudeBin === 'string' && raw.claudeBin ? raw.claudeBin : 'claude',
    codexBin: typeof raw.codexBin === 'string' && raw.codexBin ? raw.codexBin : 'codex',
    // Off unless asked for: most servers have no Antigravity CLI, and a check
    // that can only fail would put a permanent error on the Limits view.
    geminiUsage: raw.geminiUsage === true,
    agyBin: typeof raw.agyBin === 'string' && raw.agyBin ? raw.agyBin : 'agy',
  };
}

// How far through its window a reading was taken, and where the window would
// end at the same rate. Null until 5% of the window has passed: before that
// one early burst projects to nonsense.
export function paceFor({ percent, resetsAt, windowMinutes, measuredAt }) {
  const resetMs = Date.parse(resetsAt || '');
  const atMs = Date.parse(measuredAt || '');
  if (!Number.isFinite(resetMs) || !Number.isFinite(atMs) || !Number.isInteger(windowMinutes) || windowMinutes <= 0) return null;
  const windowMs = windowMinutes * 60_000;
  const elapsed = (atMs - (resetMs - windowMs)) / windowMs;
  if (!(elapsed >= 0.05) || elapsed > 1) return null;
  return {
    elapsedPercent: Math.round(elapsed * 1000) / 10,
    projectedPercent: Math.min(999, Math.round(percent / elapsed)),
  };
}

const WINDOW_ORDER = ['five_hour', 'seven_day'];
function windowRank(key) {
  const index = WINDOW_ORDER.indexOf(baseKey(key));
  return (index < 0 ? WINDOW_ORDER.length : index) * 2 + (key.includes(':') ? 1 : 0);
}

export class LimitsCollector {
  constructor({
    store,
    settings = {},
    now = () => Date.now(),
    log = null,
    probeCwd = null,
    clientVersion = '0.0.0',
    readCodexAppServerImpl = readCodexAppServer,
    readCodexRolloutImpl = null,
    runClaudeProbeImpl = runClaudeProbe,
    readAgyUsageImpl = readAgyUsage,
  } = {}) {
    if (!(store instanceof LimitReadingStore)) throw new TypeError('LimitsCollector requires a LimitReadingStore');
    this.store = store;
    this.settings = normalizeLimitSettings(settings);
    this.now = now;
    this.log = log;
    this.probeCwd = probeCwd;
    this.clientVersion = clientVersion;
    this.readCodexAppServerImpl = readCodexAppServerImpl;
    this.readCodexRolloutImpl = readCodexRolloutImpl;
    this.runClaudeProbeImpl = runClaudeProbeImpl;
    this.readAgyUsageImpl = readAgyUsageImpl;
    this.statuslineSeen = new Map();
    this.statuslineNoted = null;
    this.running = { claude: null, codex: null, gemini: null };
    this.timer = null;
    this.firstTimer = null;
  }

  nowMs() {
    const value = this.now();
    const ms = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }

  nowIso() { return new Date(this.nowMs()).toISOString(); }

  patchState(key, patch) {
    const next = { ...this.store.getState(key), ...patch };
    this.store.setState(key, next);
    return next;
  }

  newestReadingMs(provider) {
    const times = this.store.latest(provider).map(row => Date.parse(row.last_at)).filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  }

  sameAsStored(provider, readings) {
    const latest = new Map(this.store.latest(provider).map(row => [row.window_key, row]));
    return readings.every(item => {
      const row = latest.get(item.key);
      return row && Math.abs(row.percent - item.percent) < 0.05 && sameReset(row.resets_at, item.resetsAt);
    });
  }

  // ── Claude Code's status line (pushed by hooks/cc-statusline.sh) ──
  // The script also runs when nothing new has happened (a mode change, a
  // refresh timer), repeating the numbers of the session's last reply. Only a
  // reply makes a reading fresh, so the time is moved on only when the
  // session's counters have moved, or its numbers have.
  recordStatusline(body) {
    if (!body || typeof body !== 'object') return { recorded: 0, fresh: false };
    const readings = parseStatuslineRateLimits(body.rate_limits);
    const version = typeof body.version === 'string' ? body.version.slice(0, 32) : null;
    // "The status line is installed and talking" is shown on the Limits view.
    // Written at most once a minute: the script runs after every reply.
    const reporting = readings.length > 0;
    const noted = this.statuslineNoted;
    if (!noted || noted.reporting !== reporting || this.nowMs() - noted.at >= 60_000) {
      this.statuslineNoted = { reporting, at: this.nowMs() };
      this.patchState('claude.statusline', { seenAt: this.nowIso(), ...(version ? { version } : {}), reporting });
    }
    if (!reporting) return { recorded: 0, fresh: false };

    const session = typeof body.session_id === 'string' && body.session_id ? body.session_id.slice(0, 128) : 'unknown';
    const marks = body.fingerprint && typeof body.fingerprint === 'object' ? body.fingerprint : {};
    const fingerprint = ['api_ms', 'requests', 'input', 'output']
      .map(name => (finite(marks[name]) ? marks[name] : '')).join('/');
    const values = readings.map(item => `${item.key}=${item.percent}@${item.resetsAt}`).join('|');
    const previous = this.statuslineSeen.get(session);
    const fresh = fingerprint === '///' ? true
      : previous ? previous.fingerprint !== fingerprint || previous.values !== values
        // First sight of a session since this server started: its counters say
        // nothing yet, so only numbers that differ from what is held count.
        : !this.sameAsStored('claude', readings);
    this.statuslineSeen.delete(session);
    this.statuslineSeen.set(session, { fingerprint, values });
    if (this.statuslineSeen.size > 200) this.statuslineSeen.delete(this.statuslineSeen.keys().next().value);
    if (!fresh) return { recorded: 0, fresh: false };

    const recorded = this.store.record(readings, { source: 'statusline' });
    return { recorded, fresh: true };
  }

  // ── What the dashboard's own on-demand reader (limits.js) just returned ──
  recordPlanLimits({ claude, codex } = {}) {
    let recorded = 0;
    try {
      if (claude?.source === 'api') {
        recorded += this.store.record(readingsFromPlanLimits('claude', claude), { source: 'usage-endpoint' });
        if (typeof claude.plan === 'string' && claude.plan) this.patchState('claude.account', { plan: claude.plan.slice(0, 40) });
      }
      if (codex?.source === 'rollout') {
        recorded += this.store.record(readingsFromPlanLimits('codex', codex), { source: 'rollout', measuredAt: codex.measuredAt });
      }
    } catch (err) {
      this.log?.warn?.({ err }, 'could not record plan limits');
    }
    return recorded;
  }

  // ── Codex ──
  async checkCodex() {
    if (this.running.codex) return this.running.codex;
    this.running.codex = (async () => {
      const attemptAt = this.nowIso();
      let error = null;
      if (this.settings.codexAppServer) {
        const answer = await this.readCodexAppServerImpl({ bin: this.settings.codexBin, clientVersion: this.clientVersion });
        if (answer?.ok) {
          const parsed = parseCodexAppServerResult(answer.result);
          if (parsed.readings.length > 0) {
            this.store.record(parsed.readings, { source: 'app-server' });
            this.patchState('codex.account', { plan: parsed.plan, credits: parsed.credits, resetCredits: parsed.resetCredits, readAt: this.nowIso() });
            this.patchState('codex.check', { lastAttemptAt: attemptAt, lastOkAt: this.nowIso(), via: 'app-server', error: null });
            return { ok: true, via: 'app-server', readings: parsed.readings.length };
          }
          error = 'codex app-server answered without any rate-limit window';
        } else {
          error = answer?.error || 'codex app-server gave no answer';
        }
      }
      // The session files Codex writes carry the same windows, as of the last
      // time Codex ran. Recorded at the file's own time, so an old rollout
      // never passes for a fresh reading.
      let rollout = null;
      try { rollout = this.readCodexRolloutImpl ? await this.readCodexRolloutImpl() : null; } catch { rollout = null; }
      const readings = rollout?.source === 'rollout' ? readingsFromPlanLimits('codex', rollout) : [];
      if (readings.length > 0) {
        this.store.record(readings, { source: 'rollout', measuredAt: rollout.measuredAt });
        this.patchState('codex.check', { lastAttemptAt: attemptAt, lastOkAt: this.nowIso(), via: 'rollout', error });
        return { ok: true, via: 'rollout', readings: readings.length, error };
      }
      this.patchState('codex.check', { lastAttemptAt: attemptAt, error: error || rollout?.error || 'no Codex limit data found' });
      return { ok: false, error: error || rollout?.error || 'no Codex limit data found' };
    })().catch(err => {
      this.log?.warn?.({ err }, 'Codex limit check failed');
      return { ok: false, error: 'Codex limit check failed' };
    }).finally(() => { this.running.codex = null; });
    return this.running.codex;
  }

  // ── Claude ──
  // Why a headless check is not run right now, or null when it should be.
  claudeProbeHold({ force = false } = {}) {
    const nowMs = this.nowMs();
    const probe = this.store.getState('claude.probe');
    const lastAttemptMs = Date.parse(probe.lastAttemptAt || '');
    if (force) {
      // Even on request, not twice in a minute: each run is a real request.
      return Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < 60_000 ? 'checked less than a minute ago' : null;
    }
    if (!this.settings.claudeProbe) return 'headless checks are off (CC_LIMITS_CLAUDE_PROBE=false)';
    const staleMs = this.settings.claudeStaleMinutes * 60_000;
    const newestMs = this.newestReadingMs('claude');
    if (newestMs !== null && nowMs - newestMs < staleMs) return 'the last reading is recent enough';
    // A window already at its limit will not answer until it resets.
    const spent = this.store.latest('claude').find(row =>
      row.percent >= 100 && Number.isFinite(Date.parse(row.resets_at || '')) && Date.parse(row.resets_at) > nowMs);
    if (spent) return `the ${labelForWindow(spent.window_key, spent.window_minutes, spent.scope)} limit is reached; waiting for it to reset`;
    // Runs that came back with nothing are spaced further and further apart, so
    // a CLI that reports no limits headlessly costs two requests, then one a day.
    const empty = Number.isInteger(probe.emptyRuns) ? probe.emptyRuns : 0;
    const gapMs = empty >= 4 ? 24 * HOUR_MS : empty >= 2 ? 6 * HOUR_MS : staleMs;
    if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < gapMs) {
      return empty >= 2 ? 'recent headless checks returned no limits; trying again later' : 'a headless check ran recently';
    }
    return null;
  }

  async checkClaude({ force = false } = {}) {
    if (this.running.claude) return this.running.claude;
    const hold = this.claudeProbeHold({ force });
    if (hold) return { ok: false, skipped: hold };
    this.running.claude = (async () => {
      const previous = this.store.getState('claude.probe');
      // Written before the run, so a crash or restart mid-run cannot start
      // another one straight away.
      this.patchState('claude.probe', { lastAttemptAt: this.nowIso() });
      const run = lean => this.runClaudeProbeImpl({
        bin: this.settings.claudeBin, model: this.settings.claudeProbeModel, lean, cwd: this.probeCwd || undefined,
      });
      let lean = previous.plainArgs !== true;
      let answer = await run(lean);
      if (lean && answer?.flagError) {
        lean = false;
        answer = await run(false);
      }
      const readings = Array.isArray(answer?.readings) ? answer.readings : [];
      if (readings.length > 0) this.store.record(readings, { source: 'headless' });
      const ok = readings.length > 0;
      this.patchState('claude.probe', {
        lastOkAt: ok ? this.nowIso() : previous.lastOkAt || null,
        emptyRuns: ok ? 0 : (Number.isInteger(previous.emptyRuns) ? previous.emptyRuns : 0) + 1,
        error: ok ? null : answer?.error || 'the headless check returned no limits',
        status: answer?.status || null,
        version: answer?.version || previous.version || null,
        plainArgs: !lean,
      });
      return ok ? { ok: true, readings: readings.length } : { ok: false, error: answer?.error || 'the headless check returned no limits' };
    })().catch(err => {
      this.log?.warn?.({ err }, 'Claude limit check failed');
      return { ok: false, error: 'Claude limit check failed' };
    }).finally(() => { this.running.claude = null; });
    return this.running.claude;
  }

  // ── Gemini (through Antigravity CLI) ──
  async checkGemini() {
    if (this.running.gemini) return this.running.gemini;
    if (!this.settings.geminiUsage) {
      return { ok: false, skipped: 'Gemini checks are off (set CC_ANTIGRAVITY_ENABLED=true, or CC_LIMITS_GEMINI=true)' };
    }
    this.running.gemini = (async () => {
      const attemptAt = this.nowIso();
      const answer = await this.readAgyUsageImpl({ bin: this.settings.agyBin, cwd: this.probeCwd || undefined });
      let error = answer?.error || 'agy usage gave no answer';
      if (answer?.ok) {
        const parsed = parseAgyUsage(answer.result, { now: this.nowMs() });
        if (parsed.readings.length > 0) {
          this.store.record(parsed.readings, { source: 'agy-usage' });
          this.patchState('gemini.check', { lastAttemptAt: attemptAt, lastOkAt: this.nowIso(), via: 'agy-usage', error: null });
          return { ok: true, via: 'agy-usage', readings: parsed.readings.length };
        }
        error = parsed.error || 'agy usage answered without any quota window';
      }
      this.patchState('gemini.check', { lastAttemptAt: attemptAt, error });
      return { ok: false, error };
    })().catch(err => {
      this.log?.warn?.({ err }, 'Gemini limit check failed');
      return { ok: false, error: 'Gemini limit check failed' };
    }).finally(() => { this.running.gemini = null; });
    return this.running.gemini;
  }

  async tick() {
    const [codex, claude, gemini] = await Promise.all([this.checkCodex(), this.checkClaude(), this.checkGemini()]);
    return { codex, claude, gemini };
  }

  start() {
    if (this.timer || this.settings.checkMinutes <= 0) return false;
    const run = () => { this.tick().catch(err => this.log?.warn?.({ err }, 'limit check failed')); };
    // Shortly after startup rather than at once: the server has sessions to
    // restore first, and a restart loop must not turn into a burst of checks.
    this.firstTimer = setTimeout(run, 20_000);
    this.firstTimer.unref?.();
    this.timer = setInterval(run, this.settings.checkMinutes * 60_000);
    this.timer.unref?.();
    return true;
  }

  stop() {
    clearTimeout(this.firstTimer);
    clearInterval(this.timer);
    this.firstTimer = null;
    this.timer = null;
  }

  // ── what the screen (and anything else) reads ──
  providerSnapshot(provider) {
    const nowMs = this.nowMs();
    const windows = this.store.latest(provider).map(row => {
      const windowMinutes = row.window_minutes || windowMinutesForKey(row.window_key);
      const resetMs = Date.parse(row.resets_at || '');
      return {
        key: row.window_key,
        label: labelForWindow(row.window_key, windowMinutes, row.scope),
        percent: row.percent,
        severity: severityFor(row.percent),
        resetsAt: row.resets_at || null,
        windowMinutes,
        scope: row.scope || null,
        source: row.source,
        measuredAt: row.last_at,
        // The window has reset since this was read: the number describes a
        // window that is over, and nothing newer is known.
        expired: Number.isFinite(resetMs) && resetMs <= nowMs,
        pace: paceFor({ percent: row.percent, resetsAt: row.resets_at, windowMinutes, measuredAt: row.last_at }),
      };
    }).sort((a, b) => windowRank(a.key) - windowRank(b.key) || a.key.localeCompare(b.key));

    const current = windows.filter(window => !window.expired);
    const times = (current.length ? current : windows).map(window => Date.parse(window.measuredAt)).filter(Number.isFinite);
    const measuredMs = times.length ? Math.max(...times) : null;
    const check = this.settings.checkMinutes;
    const staleAfterMinutes = provider === 'claude'
      ? Math.max(this.settings.claudeStaleMinutes, check) + Math.max(check, 15)
      : Math.max(check * 2, 30);
    return {
      windows,
      measuredAt: measuredMs === null ? null : new Date(measuredMs).toISOString(),
      staleAfterMinutes,
      stale: measuredMs === null ? false : nowMs - measuredMs > staleAfterMinutes * 60_000,
    };
  }

  // For the header's reader (limits.js, GET /api/limits) when it has no
  // percentages for a CLI: its endpoint is switched off or unreachable, or no
  // rollout is recent. The kept reading fills the gauge instead of leaving it
  // empty, in the shape and labels that reader uses — unless the reading is old
  // enough to mislead, in which case the header goes on saying what it said.
  planLimitsFallback(provider, base) {
    if (Array.isArray(base?.limits) && base.limits.length > 0) return base;
    const kept = this.providerSnapshot(provider);
    const current = kept.windows.filter(window => !window.expired);
    if (kept.stale || current.length === 0) return base;
    return {
      ...(base || {}),
      source: 'kept',
      limits: current.map(window => {
        const base5h = baseKey(window.key) === 'five_hour';
        const weekly = baseKey(window.key) === 'seven_day';
        const name = base5h ? (provider === 'claude' ? 'session' : '5h')
          : weekly ? 'weekly'
            : windowLabel(window.windowMinutes) || baseKey(window.key);
        return {
          kind: window.key,
          group: base5h ? 'session' : weekly ? 'weekly' : null,
          label: window.scope ? `${name} · ${window.scope}` : name,
          percent: Math.round(window.percent),
          severity: window.severity,
          resetsAt: window.resetsAt,
          scope: window.scope,
        };
      }),
      measuredAt: kept.measuredAt,
      local: null,
      error: null,
    };
  }

  snapshot() {
    const claudeProbe = this.store.getState('claude.probe');
    const claudeLine = this.store.getState('claude.statusline');
    const claudeAccount = this.store.getState('claude.account');
    const codexCheck = this.store.getState('codex.check');
    const codexAccount = this.store.getState('codex.account');
    const geminiCheck = this.store.getState('gemini.check');
    const hold = this.claudeProbeHold();
    return {
      generatedAt: this.nowIso(),
      providers: {
        claude: {
          ...this.providerSnapshot('claude'),
          plan: claudeAccount.plan || null,
          resetCredits: null,
          credits: null,
          statusline: {
            seenAt: claudeLine.seenAt || null,
            reporting: claudeLine.reporting === true,
            version: claudeLine.version || null,
          },
          check: {
            enabled: this.settings.claudeProbe && this.settings.checkMinutes > 0,
            lastAttemptAt: claudeProbe.lastAttemptAt || null,
            lastOkAt: claudeProbe.lastOkAt || null,
            error: claudeProbe.error || null,
            via: 'headless',
            waiting: hold,
          },
        },
        codex: {
          ...this.providerSnapshot('codex'),
          plan: codexAccount.plan || null,
          resetCredits: codexAccount.resetCredits || null,
          credits: codexAccount.credits || null,
          statusline: null,
          check: {
            enabled: this.settings.checkMinutes > 0,
            lastAttemptAt: codexCheck.lastAttemptAt || null,
            lastOkAt: codexCheck.lastOkAt || null,
            error: codexCheck.error || null,
            via: codexCheck.via || null,
            waiting: null,
          },
        },
        // Always present, so a reader can tell "not set up" (check.enabled is
        // false and there are no windows) from "set up, nothing read yet".
        gemini: {
          ...this.providerSnapshot('gemini'),
          plan: null,
          resetCredits: null,
          credits: null,
          statusline: null,
          check: {
            enabled: this.settings.geminiUsage && this.settings.checkMinutes > 0,
            lastAttemptAt: geminiCheck.lastAttemptAt || null,
            lastOkAt: geminiCheck.lastOkAt || null,
            error: this.settings.geminiUsage ? geminiCheck.error || null : null,
            via: this.settings.geminiUsage ? 'agy-usage' : null,
            waiting: null,
          },
        },
      },
      settings: {
        checkMinutes: this.settings.checkMinutes,
        claudeProbe: this.settings.claudeProbe,
        claudeStaleMinutes: this.settings.claudeStaleMinutes,
        codexAppServer: this.settings.codexAppServer,
        geminiUsage: this.settings.geminiUsage,
      },
    };
  }

  // Each stored run becomes one point, or two when it lasted: enough to draw
  // the line a window followed without one row per reading.
  history({ hours = 168 } = {}) {
    const providers = { claude: {}, codex: {}, gemini: {} };
    for (const row of this.store.history({ hours })) {
      if (!providers[row.provider]) continue;
      const series = providers[row.provider][row.window_key] ||= [];
      series.push({ t: row.first_at, percent: row.percent, resetsAt: row.resets_at || null });
      if (row.last_at !== row.first_at) series.push({ t: row.last_at, percent: row.percent, resetsAt: row.resets_at || null });
    }
    for (const group of Object.values(providers)) {
      for (const series of Object.values(group)) series.sort((a, b) => a.t.localeCompare(b.t));
    }
    return { hours, providers };
  }
}

// ─── routes ───

export function registerLimitCollectorRoutes(fastify, { collector, rateLimited = () => false } = {}) {
  if (!(collector instanceof LimitsCollector)) throw new TypeError('registerLimitCollectorRoutes requires a LimitsCollector');

  // Posted by hooks/cc-statusline.sh after every status line render.
  fastify.post('/api/hooks/statusline', { bodyLimit: 16_384 }, async (request, reply) => {
    if (rateLimited(request.ip)) return reply.status(429).send({ error: 'Too many requests' });
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.status(400).send({ error: 'Body must be a JSON object' });
    }
    collector.recordStatusline(body);
    return reply.status(204).send();
  });

  fastify.get('/api/limits/snapshot', async () => collector.snapshot());

  fastify.get('/api/limits/history', async request => {
    const raw = Number.parseInt(request.query?.hours, 10);
    const hours = Number.isInteger(raw) && raw >= 1 && raw <= 24 * 45 ? raw : 168;
    return collector.history({ hours });
  });

  // "Check now". For Claude this is a real, if tiny, request against the plan,
  // so it is only ever run because someone pressed the button.
  fastify.post('/api/limits/check', { bodyLimit: 1_024 }, async (request, reply) => {
    const provider = request.body && typeof request.body === 'object' ? request.body.provider : undefined;
    if (provider !== undefined && !PROVIDERS.includes(provider)) {
      return reply.status(400).send({ error: "provider must be 'claude', 'codex' or 'gemini'" });
    }
    const results = {};
    const jobs = [];
    const wanted = name => provider === undefined || provider === name;
    if (wanted('codex')) jobs.push(collector.checkCodex().then(result => { results.codex = result; }));
    if (wanted('claude')) jobs.push(collector.checkClaude({ force: true }).then(result => { results.claude = result; }));
    if (wanted('gemini')) jobs.push(collector.checkGemini().then(result => { results.gemini = result; }));
    await Promise.all(jobs);
    return { results, snapshot: collector.snapshot() };
  });
}
