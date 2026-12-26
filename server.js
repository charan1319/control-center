import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebSocket from '@fastify/websocket';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, basename, resolve, isAbsolute } from 'node:path';
import { hostname, homedir } from 'node:os';
import { execFileSync, execFile, execSync, spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import crypto from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, watch, openSync, readSync, fstatSync, closeSync, readdirSync, statSync, mkdirSync, createReadStream } from 'node:fs';
import webpush from 'web-push';
import config from './config.js';
import * as db from './db.js';
import * as ptyManager from './pty-manager.js';
import * as snapshots from './snapshots.js';
import { readTranscriptTail, getLastAssistantText, readTranscriptStructured, getTranscriptSize, getTranscriptFileFingerprint, isLastTurnComplete, isCodexFormat, parseCodexEntries, parseClaudeEntries, readContextUsage, extractContextUsage, sumTranscriptTokens, readClaudeUsageDelta, readCodexUsageAbsolute, readClaudeCostState, sumBuckets, mergeByModel, listSubagentTranscripts, readCodexModel, lastUserPromptTime } from './transcript.js';
import * as pricing from './pricing.js';
import * as pulse from './pulse.js';
import * as codexWatcher from './codex-watcher.js';
import * as limits from './limits.js';
import { LocalModelManager, hasOpenCodeConversation, isWithinDirectory, localPauseDecision, localResumeDecision } from './local-model.js';
import { getOpenCodePreview, getOpenCodeTranscriptFingerprint, readOpenCodeTranscript } from './opencode-transcript.js';
import { getGeminiPreview, readGeminiTranscript } from './gemini-transcript.js';
import { getAntigravityPreview, readAntigravityTranscript } from './antigravity-transcript.js';
import { VoiceInputError, createTmuxVoiceSender, inspectVoicePane, sameVoiceBinding, validateVoiceRequest, voiceComposerDecision } from './voice-input.js';
import { ACTIVITY_IDLE, ACTIVITY_RUNNING, ACTIVITY_UNKNOWN, SessionActivityTracker, activityFromCodexPane } from './session-activity.js';
import { SubagentTracker } from './subagent-tracker.js';
import { JobStore, registerJobRoutes } from './jobs.js';
import { createResultsStore, extractDownloadMarkers, registerResultsRoutes } from './results.js';
import { CheckpointStore, registerCheckpointRoutes } from './project-checkpoints.js';
import { UsageCheckpointStore, registerUsageCheckpointRoutes, usageDelta } from './usage-checkpoints.js';
import { LimitReadingStore, LimitsCollector, registerLimitCollectorRoutes } from './limits-collector.js';
import { registerResourceRoutes } from './resources.js';
import { readClaudeQuestionState } from './claude-attention.js';

// Configure web-push VAPID keys (no-op if keys not set)
if (config.pushEnabled) {
  webpush.setVapidDetails(config.vapidEmail, config.vapidPublicKey, config.vapidPrivateKey);
}

// Global WebSocket clients for dashboard
const dashboardClients = new Set();

// Claude/Codex use append-only file watchers. Gemini, Antigravity, and OpenCode use a
// fingerprint because their histories can revise existing messages.
const transcriptWatchers = new Map();

// Pending transcript subscriptions for sessions whose transcript path isn't known yet (e.g. Codex)
// session_id → Set<socket>
const pendingTranscriptSubs = new Map();

// Idempotency for session-end handling (only process each session once per server lifetime)
const SERVER_START = new Date().toISOString();
const sessionsEnded = new Set();

// File change debounce for pulse entries (Phase 2)
const fileChangeDebounce = new Map(); // session_id → { files: Map<path, tool_name>, timer }

function usesNativeInteractiveHooks(cliType) {
  return cliType === 'gemini' || cliType === 'antigravity';
}

function sessionPreview(session) {
  if (!session?.transcript) return null;
  if (session.cli_type === 'gemini') return getGeminiPreview(session.transcript);
  if (session.cli_type === 'antigravity') return getAntigravityPreview(session.transcript);
  return getLastAssistantText(session.transcript);
}

function readNativeTranscript(session, options) {
  const read = session.cli_type === 'gemini' ? readGeminiTranscript : readAntigravityTranscript;
  return read(session.transcript, options);
}

function nativeTranscriptPath(reported, current) {
  if (typeof reported !== 'string' || !isAbsolute(reported)) return undefined;
  // On resume, startup hooks can report a prospective path before Gemini
  // reopens its actual history file. Keep a working path until the new one exists.
  if (current && reported !== current && !getTranscriptFileFingerprint(reported)
      && getTranscriptFileFingerprint(current)) return undefined;
  return reported;
}

// Should a finished stretch of work be announced? Only when it ran long enough
// that someone would have walked away from it, so ordinary back-and-forth stays
// silent. `startedAt` is SQLite's 'YYYY-MM-DD HH:MM:SS' (UTC) or a ms epoch.
export function finishedRunDecision({ startedAt, now = Date.now(), afterMinutes }) {
  if (!afterMinutes || afterMinutes <= 0) return { notify: false, minutes: 0 };
  let startMs;
  if (typeof startedAt === 'number') startMs = startedAt;
  else if (typeof startedAt === 'string') {
    const s = startedAt.includes('T') ? startedAt : startedAt.replace(' ', 'T') + 'Z';
    startMs = Date.parse(s);
  } else return { notify: false, minutes: 0 };
  if (!Number.isFinite(startMs) || startMs > now) return { notify: false, minutes: 0 };
  const minutes = Math.floor((now - startMs) / 60_000);
  return { notify: minutes >= afterMinutes, minutes };
}

function formatRunLength(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Announce that a session finished a long stretch of work. One notification per
// session tag, so a later finish replaces the earlier one rather than stacking.
function notifySessionFinished(session, startedAt) {
  if (!session?.session_id) return;
  const { notify, minutes } = finishedRunDecision({ startedAt, afterMinutes: config.notifyAfterMinutes });
  if (!notify) return;
  const label = session.label || session.session_id.slice(0, 12);
  let summary = '';
  try {
    summary = (sessionPreview(session) || '').replace(/\s+/g, ' ').trim();
  } catch { /* transcript unreadable */ }
  const body = `Ran ${formatRunLength(minutes)}${summary ? ` · ${summary.slice(0, 90)}` : ''}`;
  sendPushNotification(
    `Finished — ${label}`,
    body,
    `done-${session.session_id}`,
    `/?session=${encodeURIComponent(session.session_id)}`,
  ).catch(() => {});
}

async function sendPushNotification(title, body, tag = 'cc', url = '/', options = {}) {
  if (!config.pushEnabled) return;
  const subscriptions = db.getAllPushSubscriptions();
  const payload = JSON.stringify({ title, body, tag, url });
  await Promise.all(subscriptions.map(async sub => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, options);
    } catch (err) {
      // 404/410 = subscription expired — clean it up
      if (err.statusCode === 404 || err.statusCode === 410) {
        db.deletePushSubscription(sub.endpoint);
      } else {
        console.error('[push] sendNotification failed:', err.statusCode, err.message);
      }
    }
  }));
}

const PROJECTS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'data', 'projects.json');
const TEMPLATES_PATH = join(dirname(fileURLToPath(import.meta.url)), 'data', 'templates.json');

// ──────────────────────────────────────────────
// Version check (GitHub)
// ──────────────────────────────────────────────

const LOCAL_VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')).version;
const GITHUB_PKG_URL = 'https://raw.githubusercontent.com/charan1319/control-center/main/package.json';
const VERSION_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

let _versionCache = { latest: null, checkedAt: 0 };

/**
 * Compare two semver strings (e.g. "1.2.3" vs "1.3.0").
 * Returns true if remote is strictly newer than local.
 */
function isNewerVersion(local, remote) {
  const lp = local.split('.').map(Number);
  const rp = remote.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((rp[i] || 0) > (lp[i] || 0)) return true;
    if ((rp[i] || 0) < (lp[i] || 0)) return false;
  }
  return false;
}

async function fetchLatestVersion() {
  if (Date.now() - _versionCache.checkedAt < VERSION_CACHE_TTL_MS && _versionCache.latest !== null) {
    return _versionCache.latest;
  }
  try {
    const res = await fetch(GITHUB_PKG_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const pkg = await res.json();
    _versionCache = { latest: pkg.version, checkedAt: Date.now() };
    return pkg.version;
  } catch {
    // Network error, rate limited, etc. — return cached value or null
    return _versionCache.latest || null;
  }
}

// readTranscriptTail and getLastAssistantText are imported from transcript.js

// ──────────────────────────────────────────────
// AI summary (DeepSeek)
// ──────────────────────────────────────────────

const summaryCache = new Map(); // session_id → { summary, generatedAt }

async function generateSummary(transcript) {
  const turns = readTranscriptTail(transcript, 48_000);
  if (turns.length === 0) return null;

  const messages = [];
  for (const turn of turns.slice(-30)) {
    const role = turn.type === 'user' ? 'user' : 'assistant';
    const c = turn.message?.content;
    let content = '';
    if (typeof c === 'string') {
      content = c;
    } else if (Array.isArray(c)) {
      content = c.map(b => {
        if (b.type === 'text') return b.text;
        if (b.type === 'tool_use') {
          if (b.name === 'Bash') return `[Bash: ${(b.input?.command || '').slice(0, 150)}]`;
          if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) {
            return `[${b.name}: ${b.input?.file_path || b.input?.path || ''}]`;
          }
          if (['Read', 'Glob', 'Grep', 'LS'].includes(b.name)) {
            return `[${b.name}: ${b.input?.file_path || b.input?.pattern || b.input?.path || ''}]`;
          }
          return `[${b.name}: ${JSON.stringify(b.input || {}).slice(0, 100)}]`;
        }
        if (b.type === 'tool_result') {
          const rc = Array.isArray(b.content)
            ? b.content.map(x => x.text || '').join(' ')
            : (typeof b.content === 'string' ? b.content : '');
          const snippet = rc.trim().slice(0, 200);
          return snippet ? `[Result: ${snippet}]` : '';
        }
        return '';
      }).filter(Boolean).join(' ');
    }
    if (content.trim()) messages.push({ role, content: content.slice(0, 900) });
  }
  if (messages.length === 0) return null;

  const response = await fetch(`${config.deepseekBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.deepseekApiKey}`,
    },
    body: JSON.stringify({
      model: config.deepseekModel,
      messages: [
        {
          role: 'system',
          content: 'You are monitoring a Claude Code AI coding session. Summarize the current state in 2-3 sentences. Include: (1) the specific task or files being worked on, (2) what tool was last used and what happened, (3) whether the session is blocked/waiting or actively progressing. Name specific files, functions, or errors when visible. Be concrete and terse. No headers or lists.',
        },
        ...messages,
      ],
      max_tokens: 150,
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) throw new Error(`DeepSeek API error: ${response.status}`);
  const data = await response.json();

  // Track token usage for cost analytics
  if (data.usage) {
    db.incrementStat('ai_summary_calls', 1);
    db.incrementStat('ai_prompt_tokens', data.usage.prompt_tokens || 0);
    db.incrementStat('ai_completion_tokens', data.usage.completion_tokens || 0);
  }

  return data.choices?.[0]?.message?.content?.trim() || null;
}

// ──────────────────────────────────────────────
// Claude AI — for pulse briefings + task decomposition
// Uses `claude -p` CLI (Max plan, no API key needed).
// Falls back to Anthropic API if CLI unavailable and key is set.
// ──────────────────────────────────────────────

function callClaudeCli(prompt) {
  return new Promise((resolve) => {
    const child = spawn('claude', ['-p', '--output-format', 'json', '--model', 'haiku', '--no-session-persistence'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
    });

    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) { resolve(null); return; }
      try {
        const data = JSON.parse(stdout);
        if (data.is_error) { resolve(null); return; }
        resolve(data.result?.trim() || null);
      } catch {
        resolve(stdout.trim() || null);
      }
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function callClaudeApi(systemPrompt, userContent, maxTokens = 300) {
  if (!config.anthropicApiKey) return Promise.resolve(null);
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: config.anthropicModel,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }],
    }),
    signal: AbortSignal.timeout(15000),
  }).then(r => {
    if (!r.ok) throw new Error(`Anthropic API error: ${r.status}`);
    return r.json();
  }).then(data => data.content?.[0]?.text?.trim() || null)
    .catch(() => null);
}

async function callClaude(systemPrompt, userContent, _maxTokens = 300) {
  // Try CLI first (uses Max plan — no API key needed)
  const cliResult = await callClaudeCli(`${systemPrompt}\n\n${userContent}`);
  if (cliResult) return cliResult;

  // Fall back to API if key is configured
  return callClaudeApi(systemPrompt, userContent, _maxTokens);
}

// ──────────────────────────────────────────────
// Auto-approve permissions
// ──────────────────────────────────────────────

// File-editing tools that are never auto-approved in "no-edits" mode
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Map Gemini CLI tool names to Claude Code equivalents for auto-approve matching
const GEMINI_TOOL_MAP = { edit_file: 'Edit', write_file: 'Write', read_file: 'Read', shell: 'Bash', list_directory: 'LS', search_files: 'Grep', glob_tool: 'Glob' };

// auto_approve DB values: 0 = none, 1 = full (approve everything), 2 = no-edits (all except file writes)
function shouldAutoApprove(payload, session) {
  // Per-session mode: 0 manual, 1 full, 2 no-edits. Every registered session
  // defaults to full (the column default), including sessions started outside
  // the dashboard — a deliberate product choice. A session with no row at all
  // (never registered) is never auto-approved.
  const mode = session?.auto_approve ?? 0;
  if (mode === 0) return false;

  // Normalize Gemini tool names to Claude equivalents
  let toolName = payload.tool_name || '';
  if (payload.cli_type === 'gemini' && GEMINI_TOOL_MAP[toolName]) {
    toolName = GEMINI_TOOL_MAP[toolName];
  }

  if (mode === 2) {
    // No-edits mode: approve everything except file-editing tools
    if (EDIT_TOOLS.has(toolName)) return false;
  }

  // Full mode (mode === 1): approve ALL tools unconditionally.
  // Claude Code's own permission system already filters truly dangerous ops —
  // only tools NOT pre-approved by the CLI reach this hook. If the user set
  // "full auto" in the dashboard, they want everything approved.
  return true;
}

// Working directories of the configured project presets (for snapshot eligibility)
function presetCwds() {
  try { return readProjects().map(p => p.cwd).filter(Boolean); } catch { return []; }
}

function readProjects() {
  try { return JSON.parse(readFileSync(PROJECTS_PATH, 'utf8')); } catch { return []; }
}

function readTemplates() {
  try { return JSON.parse(readFileSync(TEMPLATES_PATH, 'utf8')); } catch { return []; }
}
function writeTemplates(templates) {
  writeFileSync(TEMPLATES_PATH, JSON.stringify(templates, null, 2) + '\n');
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Parse a query param as an integer, clamped to [min, max].
 * Returns defaultVal for missing, NaN, or out-of-range values.
 */
function clampInt(raw, defaultVal, min, max) {
  if (raw == null) return defaultVal;
  const n = parseInt(raw, 10);
  if (isNaN(n)) return defaultVal;
  return Math.max(min, Math.min(max, n));
}

// ──────────────────────────────────────────────
// Same-origin guard
// The API has no authentication, and browsers apply neither CORS nor a
// preflight to WebSocket upgrades or body-less POSTs, so any web page the user
// visits could otherwise open /ws/terminal and type into a live agent, or
// trigger /api/update. A request that carries an Origin must therefore match
// the host it was sent to. Requests without an Origin (curl, the hook scripts,
// same-origin navigations) are unaffected.
// ──────────────────────────────────────────────

function normalizeHost(h) {
  return String(h || '').toLowerCase().replace(/:(80|443)$/, '');
}

export function originAllowed(origin, host, forwardedHost) {
  if (origin === undefined) return true;
  let originHost;
  try { originHost = new URL(origin).host; } catch { return false; } // covers "null"
  originHost = normalizeHost(originHost);
  if (!originHost) return false;
  return originHost === normalizeHost(host) || (!!forwardedHost && originHost === normalizeHost(forwardedHost));
}

// ──────────────────────────────────────────────
// Codex approval prompts
// Codex 0.15x does not record approval requests in its rollout: the exec tool
// call is written as the model's program text, and the approval is a TUI
// interaction only. The pane is therefore the one reliable signal. Every
// approval prompt ends with "Press enter to confirm or esc to cancel"; a
// command prompt starts with "Would you like to run the following command?"
// and shows the command on a "$ ..." line (wrapped over several lines).
// ──────────────────────────────────────────────

export function parseCodexPrompt(screen) {
  if (!screen) return null;
  const lines = screen.split('\n');
  // Onboarding dialogs block the TUI before any rollout exists (so the
  // transcript watcher sees nothing): the directory-trust question for a
  // directory Codex has not seen, and similar numbered dialogs answered with
  // Enter. Surface them like an approval so they are auto-answered in full
  // mode and shown as waiting otherwise.
  // The Codex binary carries both "Press enter to continue" and "Press Enter to
  // continue." (key names are rendered from styled spans): match case-insensitively.
  if (/Press enter to continue/i.test(screen) && lines.some(l => /^\s*›\s*1\.\s/.test(l))) {
    if (/Do you trust the contents of this directory\?/.test(screen)) {
      const dir = lines.map(l => /^\s*>?\s*You are in (\S.*?)\s*$/.exec(l)).find(Boolean)?.[1] || null;
      return { tool_name: 'trust_directory', tool_input: dir };
    }
    const question = lines.map(l => l.trim()).find(l => /\?$/.test(l))
      || lines.map(l => l.trim()).find(l => l && !/^[›>]?\s*\d+\.\s/.test(l) && !/Press enter to continue/i.test(l))
      || null;
    return { tool_name: 'dialog', tool_input: question ? question.slice(0, 200) : null };
  }
  if (!/Press enter to confirm or esc to cancel/i.test(screen)) return null;
  let tool_input = null;
  const cmdIdx = lines.findIndex(l => /^\s*\$ /.test(l));
  if (cmdIdx !== -1) {
    const parts = [lines[cmdIdx].trim().slice(2)];
    for (let i = cmdIdx + 1; i < lines.length && !/^\s*[›>]?\s*1\.\s/.test(lines[i]); i++) {
      parts.push(lines[i].trim());
    }
    tool_input = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500) || null;
  }
  // Wording taken from the Codex 0.153.4 binary: "Would you like to run the
  // following command?" and "Would you like to make the following edits?".
  const tool_name = /run the following command/i.test(screen) ? 'exec'
    : /make the following edits/i.test(screen) ? 'apply_patch'
    : 'approval';
  return { tool_name, tool_input };
}

// Decide whether to send /compact to a Codex session. Pure so it can be tested.
//   pct        — current context fill percent (used / window * 100)
//   threshold  — the session's compact-at percent (0/undefined = disabled)
//   idle       — the composer is showing ("Ask Codex to do anything")
//   busy       — a turn is running ("… to interrupt" on screen)
//   hasPrompt  — an approval/onboarding dialog is up (handled elsewhere)
//   armed      — false after we compacted, until context falls well below the
//                threshold again (hysteresis stops repeated compaction).
// Returns { compact, armed } — the caller persists `armed` per session.
export function codexCompactDecision({ pct, threshold, idle, busy, hasPrompt, armed }) {
  if (!threshold || threshold <= 0) return { compact: false, armed: true };
  // Unknown or nonsensical context (no token_count in the tail, or a >100%
  // cumulative fallback): do nothing AND leave `armed` unchanged — re-arming
  // here would let a stale-high next read fire a second /compact after one.
  if (pct == null || pct > 100) return { compact: false, armed };
  if (pct < threshold - 10) return { compact: false, armed: true }; // re-arm after a real drop (e.g. post-compaction)
  if (armed && pct >= threshold && idle && !busy && !hasPrompt) return { compact: true, armed: false };
  return { compact: false, armed };
}

// Whether a launch that has not reported SessionStart yet is still worth
// keeping, and whether the dashboard should be showing it as waiting.
//
// The pane going away is what says a launch died — not the clock. A CLI can sit
// on a trust dialog for as long as the human takes to answer it, and the old
// five-minute timer threw the label, project and launch prompt away when that
// happened, so the session came up looking hand-started. The backstop only
// covers the stale case: a pane answered "no" and left at a shell, where
// delivering the original prompt much later would surprise rather than serve.
//
// Pure, because the alternative is testing it by launching a real CLI.
export function pendingLaunchState({ createdAt, now, paneAlive, backstopMs, stallMs }) {
  if (!paneAlive || now - createdAt > backstopMs) return { keep: false, stalled: false };
  return { keep: true, stalled: now - createdAt >= stallMs };
}

// Whether a subagent is still working, judged by its own transcript.
//
// A subagent ends properly with SubagentStop, but one that dies with its parent
// — Claude Code hitting a usage limit, a crash — sends nothing at all, and its
// row goes on claiming to be active indefinitely. Five such rows sat in this
// dashboard for over two hours saying "working" while their transcripts had not
// been touched since the moment they died.
//
// The parent is no help: it survives a usage limit and keeps heartbeating. The
// subagent's own transcript is the signal — the dead ones had been silent for
// 133+ minutes while the live ones were being written that second.
//
// The threshold is deliberately generous. A subagent sitting inside one long
// command writes nothing while it waits, and calling that dead would be worse
// than showing a crashed one a while longer.
export function subagentLiveness({ mtimeMs, now, startedMs, staleAfterMs }) {
  // No transcript yet: it has only just been spawned, so judge it by its age.
  const lastSign = Number.isFinite(mtimeMs) ? mtimeMs : startedMs;
  if (!Number.isFinite(lastSign)) return { running: true, quietMs: 0 };
  const quietMs = Math.max(0, now - lastSign);
  return { running: quietMs < staleAfterMs, quietMs };
}

const CODEX_COMPACT_COMMAND = '/compact';
const AUTO_CONTINUE_GRACE_MS = 60_000;

export function autoContinuationPlan({ limit, now = Date.now(), graceMs = AUTO_CONTINUE_GRACE_MS }) {
  if (!limit || limit.status !== 'rejected') return null;
  const resetMs = Date.parse(limit.resetsAt || '');
  if (!Number.isFinite(resetMs)) return null;
  const dueMs = resetMs + graceMs;
  // Enabling the option after an old reset must not inject a surprise message.
  if (dueMs < now) return null;
  const resetKey = String(Math.floor(resetMs / 1000));
  return {
    scheduledFor: new Date(dueMs).toISOString(),
    dedupeKey: `limit-reset:${limit.rateLimitType || 'limit'}:${resetKey}`,
  };
}

// Type a line into a Codex pane and submit it.
//
// Codex's Rust TUI ignores bracketed paste, so the text is typed literally with
// send-keys -l. The pause matters: without it Enter arrives while the TUI is
// still processing the typed characters and lands as a newline in the composer
// instead of submitting, leaving the command sitting there unsent. Every caller
// goes through here — a user's message and an automatic /compact alike — because
// having two copies of this is exactly how the pause came to exist in only one.
async function sendCodexLine(target, text) {
  // "--" so text starting with "-" is not read as a tmux option.
  execFileSync('tmux', ['send-keys', '-t', target, '-l', '--', text], { timeout: 10_000 });
  await new Promise(resolve => setTimeout(resolve, 200));
  execFileSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10_000 });
}

// The text sitting in Codex's composer, '' when it is empty, or null when no
// composer is on screen. The composer is the line carrying Codex's "›" marker
// near the bottom of the pane.
export function codexComposerText(screen) {
  const lines = (screen || '').split('\n');
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 8; i--) {
    const m = lines[i].match(/^\s*›\s?(.*)$/);
    if (m) return m[1].trim();
  }
  return null;
}

// A command we typed is still in the composer, so Enter did not submit it.
// Leaving it there is not harmless: it would prefix whatever the user types
// next, and while the composer holds text Codex stops showing its "Ask Codex to
// do anything" placeholder, so the session never reads as idle again and
// auto-compact is dead for good. Try Enter twice more, then clear the line.
// Only ever called when the composer holds exactly the command we sent, so the
// most a clear can destroy is that command.
//
// The clear is "C-a C-k" (home, then kill to end of line) because that is what
// actually works: measured against Codex 0.153.4, both Escape and C-u leave the
// text sitting there untouched.
export function codexStuckCommandDecision({ composer, command, busy, attempts }) {
  if (busy || composer == null || composer !== command) return { keys: [], attempts: 0 };
  if (attempts < 2) return { keys: ['Enter'], attempts: attempts + 1 };
  if (attempts === 2) return { keys: ['C-a', 'C-k'], attempts: 3 };
  return { keys: [], attempts };
}

// Detect Codex's composer state from a captured pane. Kept next to the
// decision so both are covered by the same tests when Codex's wording drifts.
export function codexPaneState(screen) {
  // Only the composer at the bottom of the pane says what Codex is doing;
  // matching the whole capture would let agent output that quotes either phrase
  // ("press Esc to interrupt…") flip the state.
  const tail = (screen || '').split('\n').filter(l => l.trim()).slice(-4).join('\n');
  return {
    idle: /Ask Codex to do anything/.test(tail),
    busy: /to interrupt/.test(tail),
  };
}

// ──────────────────────────────────────────────
// Hook ingest rate limiter (no extra dependency)
// 120 requests per minute per IP — allows burst from active sessions
// while blocking runaway hooks or network-level abuse.
// ──────────────────────────────────────────────

const _hookBuckets = new Map(); // ip → timestamp[]
const HOOK_RATE_MAX = 120;
const HOOK_RATE_WINDOW_MS = 60_000;

// Most bytes a transcript request will scan back through. Codex rollouts reach
// tens of megabytes, so the widening read needs a stop: past this the response
// says there is more, and scrolling up asks for it.
const MAX_TRANSCRIPT_SCAN = 8 * 1024 * 1024;

function hookRateLimited(ip) {
  // Hook scripts always call from localhost — only rate-limit external IPs
  // to guard against network-level abuse while never blocking legitimate hooks.
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return false;
  const now = Date.now();
  const cutoff = now - HOOK_RATE_WINDOW_MS;
  const bucket = (_hookBuckets.get(ip) || []).filter(t => t > cutoff);
  if (bucket.length >= HOOK_RATE_MAX) {
    _hookBuckets.set(ip, bucket);
    return true;
  }
  bucket.push(now);
  _hookBuckets.set(ip, bucket);
  return false;
}

// ──────────────────────────────────────────────
// Zombie session cleanup
// Marks sessions as 'stopped' if their tmux target no longer exists
// and their last heartbeat is more than 4 hours ago.
// ──────────────────────────────────────────────

const ZOMBIE_TMUX_GRACE_MS = 2 * 60 * 1000;
const ZOMBIE_SILENCE_MS = 4 * 60 * 60 * 1000;

// Written when a session is reaped because the machine went down under it. It
// is the only record of why the session ended, and what makes its card offer a
// Resume — so it has to mean what it says.
export const INTERRUPTED_EVENT = 'InterruptedByHostRestart';
// Written when that offer is taken up, so it can only be taken up once.
export const RESUMED_EVENT = 'ResumeRequested';

// When this machine last booted, or NaN if it will not say.
function hostBootMs() {
  try {
    const seconds = parseFloat(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    return Number.isFinite(seconds) ? Date.now() - seconds * 1000 : NaN;
  } catch { return NaN; }
}

/**
 * Whether a reaped session was killed by the machine restarting under it.
 *
 * Two facts have to hold. The pane has to have vanished (the silence rule says
 * nothing about this machine), and the sweep has to be the one at startup — a
 * reboot takes the tmux server with it and that sweep finds every session at
 * once. Neither is sufficient: the server restarts on its own for a deploy or a
 * crash while the tmux server, which lives in its own systemd scope, carries on.
 * Such a sweep still reaps whatever exited normally in the meantime, and calling
 * that a host restart would offer to resume a session somebody had finished
 * with. A session created before this boot cannot have exited normally under
 * this one, which is the fact that separates them.
 */
export function interruptedByRestart({ startup, paneVanished, createdMs, bootMs }) {
  if (!startup || !paneVanished) return false;
  if (!Number.isFinite(bootMs)) return true; // no boot clock: the startup sweep alone
  return createdMs < bootMs;
}

// Returns array of session_ids that were marked stopped.
export function cleanupZombies({ startup = false } = {}) {
  const live = ptyManager.listTmuxSessions();
  if (live === null) return []; // tmux could not be queried: decide nothing this round
  const liveTmuxNames = new Set(live.map(s => s.name));
  const now = Date.now();
  const bootMs = startup ? hostBootMs() : NaN;
  const stopped = [];

  for (const s of db.getActiveSessions()) {
    if (s.tmux_target && liveTmuxNames.has(s.tmux_target)) continue;

    const createdMs = s.created_at ? new Date(s.created_at.replace(' ', 'T') + 'Z').getTime() : now;
    let paneVanished = false;
    if (s.parent_session_id) {
      // A subagent has no pane of its own and never heartbeats, and one that
      // died with its parent sends no SubagentStop — so counting silence from
      // creation would reap a healthy long-running agent and keep a dead one.
      // Its transcript is the only real sign of life.
      let mtimeMs = NaN;
      const file = listSubagentTranscripts(s.transcript)
        .find(f => basename(f.path) === `agent-${s.session_id}.jsonl`);
      if (file) { try { mtimeMs = statSync(file.path).mtimeMs; } catch { /* vanished */ } }
      const { running } = subagentLiveness({
        mtimeMs, now, startedMs: createdMs, staleAfterMs: config.subagentStaleMinutes * 60_000,
      });
      if (running) continue;
    } else if (s.tmux_target) {
      // Launched or linked through tmux: once the pane is gone, so is the
      // agent (exit, Ctrl-C, host reboot). A short grace after creation covers
      // a pane that is still being set up.
      if (now - createdMs < ZOMBIE_TMUX_GRACE_MS) continue;
      paneVanished = true;
    } else {
      // Registered from outside Control Center, or a subagent row (which has
      // no pane of its own and ends via SubagentStop): only a long silence is
      // proof, counted from creation while no heartbeat has arrived yet.
      if (s.status === 'waiting_permission') continue;
      const heartbeatMs = s.last_heartbeat ? new Date(s.last_heartbeat.replace(' ', 'T') + 'Z').getTime() : null;
      if (now - (heartbeatMs ?? createdMs) <= ZOMBIE_SILENCE_MS) continue;
    }

    db.updateStatus(s.session_id, 'stopped');
    stopped.push(s.session_id);

    // The reap is otherwise lossy: the row is left saying 'stopped' with
    // nothing to say it was alive, mid-run, when the machine went down.
    if (interruptedByRestart({ startup, paneVanished, createdMs, bootMs })) {
      try { db.insertEvent({ session_id: s.session_id, event: INTERRUPTED_EVENT }); }
      catch (err) { console.warn(`[startup] Could not record the interruption of ${s.session_id}: ${err.message}`); }
    }

    // Notify dashboard if a todo was linked to this zombie session
    const todo = db.getTodoBySessionId(s.session_id);
    if (todo) {
      const msg = JSON.stringify({ type: 'todo_session_stopped', todo_id: todo.id, session_id: s.session_id });
      for (const client of dashboardClients) {
        try { if (client.readyState === 1) client.send(msg); } catch {}
      }
    }
  }
  return stopped;
}

// ──────────────────────────────────────────────
// Resuming a session a host restart killed
//
// The conversation is on disk either way, so what the reboot took was the
// process, not the work. Both CLIs can pick it up from their own transcript.
// ──────────────────────────────────────────────

/**
 * Whether a stopped session can be picked up where it left off, and with what.
 *
 * Pure: the facts that come from outside — whether the reaper recorded a host
 * restart, whether that interruption has already been answered, and whether the
 * transcript is still on disk — are passed in.
 */
export function resumePlan({ session, interrupted, answered, transcriptExists, localStateExists = false }) {
  if (!session || session.parent_session_id) return { resumable: false, reason: 'not a session of its own' };
  if (session.status !== 'stopped') return { resumable: false, reason: 'still running' };
  if (!interrupted) return { resumable: false, reason: 'not interrupted by a host restart' };
  // Claude keeps its session id across a resume, so the marker outlives the
  // interruption it describes: the same row comes back, is stopped again for
  // ordinary reasons later, and would offer to resume a reboot that has already
  // been dealt with. An answered interruption is spent.
  if (answered) return { resumable: false, reason: 'it has already been resumed' };
  const cli_type = session.cli_type || 'claude';
  if (cli_type === 'opencode' || cli_type === 'opencode-cloud') {
    return localStateExists
      ? { resumable: true, cli_type, resumeId: null }
      : { resumable: false, reason: 'its isolated OpenCode state is gone' };
  }
  if (!transcriptExists) return { resumable: false, reason: 'its transcript is gone' };
  if (!['claude', 'codex'].includes(cli_type) && !usesNativeInteractiveHooks(cli_type)) {
    return { resumable: false, reason: `${cli_type} has no resume form` };
  }
  // The hook-based providers store the CLI's UUID as the row id. Codex stores the
  // native id in the rollout filename: rollout-<timestamp>-<uuid>.jsonl.
  const resumeId = cli_type === 'codex'
    ? (basename(session.transcript || '').match(/-([0-9a-fA-F-]{36})\.jsonl$/)?.[1] ?? null)
    : session.session_id;
  if (!ptyManager.isResumeId(resumeId)) return { resumable: false, reason: 'no session id to resume from' };

  return { resumable: true, cli_type, resumeId };
}

// OpenCode 1.18.30 reports a default/zero port but binds 4096 in practice,
// which is the managed local session's fixed control port. Ask the kernel for
// an ephemeral loopback port and pass it explicitly to each cloud session.
export function allocateLoopbackPort() {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(err => {
        if (err) reject(err);
        else if (!Number.isInteger(port) || port <= 0 || port === config.localOpenCodePort) {
          reject(new Error('Could not allocate an isolated cloud OpenCode port'));
        } else resolvePort(port);
      });
    });
  });
}

// The plan for a row as it stands right now, reading the outside facts. The
// timestamps are the same UTC 'YYYY-MM-DD HH:MM:SS' the database writes
// everywhere, so comparing them as strings orders them correctly.
function currentResumePlan(session) {
  if (!session) return { interruptedAt: null, plan: resumePlan({ session }) };
  const id = session.session_id;
  const interruptedAt = db.getLastEventTime(id, INTERRUPTED_EVENT);
  // Either this dashboard resumed it, or the session simply started again —
  // by hand, or under an id Claude kept. Both answer the interruption.
  const resumedAt = interruptedAt ? db.getLastEventTime(id, RESUMED_EVENT) : null;
  const restartedAt = interruptedAt ? db.getLastEventTime(id, 'SessionStart') : null;
  const answered = (!!resumedAt && resumedAt >= interruptedAt) || (!!restartedAt && restartedAt > interruptedAt);
  let transcriptExists = false;
  try { transcriptExists = !!session.transcript && existsSync(session.transcript); } catch { /* unreadable */ }
  let localStateExists = false;
  try {
    const stateRoot = session.cli_type === 'opencode'
      ? config.localModelStateRoot
      : session.cli_type === 'opencode-cloud'
        ? config.cloudOpenCodeStateRoot
        : null;
    localStateExists = !!stateRoot
      && isWithinDirectory(session.local_session_dir, stateRoot)
      && hasOpenCodeConversation(session.local_session_dir);
  } catch { /* unreadable */ }
  return { interruptedAt, plan: resumePlan({ session, interrupted: !!interruptedAt, answered, transcriptExists, localStateExists }) };
}

// Cards need to know whether to offer a Resume, so every session the dashboard
// is handed carries the answer. Only stopped rows are asked: the marker lookup
// is indexed and the stat is one file, but neither is worth doing for a session
// that is plainly running.
function withResume(session) {
  if (!session || session.status !== 'stopped' || session.parent_session_id) return session;
  return { ...session, resumable: currentResumePlan(session).plan.resumable };
}

// ──────────────────────────────────────────────
// Build server (exported for tests)
// ──────────────────────────────────────────────

export async function buildServer(opts = {}) {
  const fastify = Fastify({ logger: opts.logger ?? true });
  const sendAttentionNotification = opts.sendAttentionNotification ?? sendPushNotification;
  const INPUT_TOOLS = new Set(['AskUserQuestion', 'Elicitation', 'ClaudeInput']);
  const isWaitingForInput = session => session?.status === 'waiting_permission' && INPUT_TOOLS.has(session.pending_tool);
  const pendingInput = session => {
    try {
      const input = JSON.parse(session?.pending_tool_input || '{}');
      return input && typeof input === 'object' ? input : {};
    } catch { return {}; }
  };
  function clearClaudeAttention(session) {
    if (!session || session.status === 'stopped') return;
    db.updateStatus(session.session_id, 'active');
    db.clearPendingPermission(session.session_id);
    broadcastSessionUpdate(db.getSession(session.session_id));
  }
  function requireClaudeInput(session, tool, input = {}, id = null, since = new Date().toISOString()) {
    if (!session || session.status === 'stopped' || (session.cli_type && session.cli_type !== 'claude')) return;
    const previous = pendingInput(session);
    const previousId = previous._cc_attention_id;
    // PreToolUse, PermissionRequest and the delayed Notification can all
    // describe the same question. Only a new question gets another alert.
    if (isWaitingForInput(session) && session.pending_tool === tool && (!id || !previousId || id === previousId)) {
      // PermissionRequest may lack an ID. The transcript can supply it later
      // without sending a second alert, so its eventual result clears the wait.
      if (id && !previousId) db.setPendingPermission(session.session_id, tool, { ...previous, _cc_attention_id: id });
      return;
    }
    const details = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const stored = { ...details, _cc_attention_since: since, ...(id ? { _cc_attention_id: id } : {}) };
    db.updateStatus(session.session_id, 'waiting_permission');
    db.setPendingPermission(session.session_id, tool, stored);
    broadcastSessionUpdate(db.getSession(session.session_id));
    const label = session.label || session.session_id.slice(0, 12);
    const question = details.questions?.[0]?.question || details.message;
    const body = typeof question === 'string'
      ? question.replace(/\s+/g, ' ').trim().slice(0, 180)
      : 'Open the terminal to answer Claude or pick an option.';
    // A short TTL avoids delivering a stale question after a device reconnects.
    Promise.resolve(sendAttentionNotification(`Answer needed — ${label}`, body,
      `input-${session.session_id}`, `/?session=${encodeURIComponent(session.session_id)}`,
      { TTL: 300, urgency: 'high' })).catch(() => {});
  }
  function syncClaudeQuestion(session) {
    if (!session || session.cli_type !== 'claude' || session.parent_session_id || !session.transcript || session.status === 'stopped') return;
    const state = readClaudeQuestionState(session.transcript);
    if (state.state === 'pending') {
      const q = state.question;
      requireClaudeInput(session, 'AskUserQuestion', q.tool_input, q.id, q.timestamp || new Date().toISOString());
    } else if (isWaitingForInput(session) && session.pending_tool === 'AskUserQuestion') {
      const stored = pendingInput(session);
      const id = stored._cc_attention_id;
      const cancelledAfterQuestion = state.cancelledAt && stored._cc_attention_since &&
        Date.parse(state.cancelledAt) >= Date.parse(stored._cc_attention_since);
      if (state.state === 'resolved' && (state.resolvedIds?.includes(id) || cancelledAfterQuestion)) {
        clearClaudeAttention(session);
      }
    }
  }
  const jobStore = opts.jobStore ?? new JobStore(db.default, {
    jobsRoot: opts.jobsRoot ?? resolve(dirname(config.dbPath), 'jobs'),
    ...(opts.jobStoreOptions || {}),
  });
  const resultsStore = opts.resultsStore ?? createResultsStore(db.default, opts.resultsStoreOptions || {});
  const checkpointStore = opts.checkpointStore ?? new CheckpointStore(db.default, opts.checkpointStoreOptions || {});
  const usageCheckpointStore = opts.usageCheckpointStore ?? new UsageCheckpointStore(db.default, opts.usageCheckpointStoreOptions || {});
  // Plan limits, kept. Built here so tests can hand in their own; its timer is
  // only started when the server runs for real (see the end of this file), so
  // building a server never runs a CLI.
  const limitsCollector = opts.limitsCollector ?? new LimitsCollector({
    store: new LimitReadingStore(db.default, { historyDays: config.limitsHistoryDays }),
    settings: {
      checkMinutes: config.limitsCheckMinutes,
      codexAppServer: config.limitsCodexAppServer,
      claudeProbe: config.limitsClaudeProbe,
      claudeStaleMinutes: config.limitsClaudeStaleMinutes,
      claudeProbeModel: config.limitsClaudeProbeModel,
      claudeBin: config.claudeBin,
      codexBin: config.codexBin,
      geminiUsage: config.limitsGemini,
      agyBin: config.antigravityBin,
    },
    log: fastify.log,
    // An empty folder of its own, outside every project: a `claude -p` run
    // loads the CLAUDE.md, hooks and MCP servers of wherever it starts and of
    // the folders above it, and this checkout is one of those. Under the home
    // directory rather than the shared temp folder, because whatever sits in
    // the starting folder gets run. `agy usage` starts there too.
    probeCwd: join(homedir(), '.cache', 'control-center', 'limits-probe'),
    clientVersion: LOCAL_VERSION,
    readCodexRolloutImpl: () => limits.readCodexLimits(),
  });
  const openCodeResultsCache = new Map();
  const nativeCliSettings = {
    gemini: { name: 'Gemini CLI', env: 'CC_GEMINI', enabled: opts.geminiEnabled ?? config.geminiEnabled, bin: config.geminiBin },
    antigravity: { name: 'Antigravity CLI', env: 'CC_ANTIGRAVITY', enabled: opts.antigravityEnabled ?? config.antigravityEnabled, bin: config.antigravityBin },
  };
  function nativeCliExecutable(cliType) {
    const { enabled, bin } = nativeCliSettings[cliType];
    return enabled ? ptyManager.findCliExecutable(bin) : null;
  }
  function nativeCliUnavailable(cliType) {
    const { enabled, name, env } = nativeCliSettings[cliType];
    return enabled
      ? `${name} executable was not found. Set ${env}_BIN to its absolute path.`
      : `${name} launches are disabled. Set ${env}_ENABLED=true after configuring ${name}.`;
  }

  function nativeCliActivity(session) {
    if (session.status === 'stopped' || session.status === 'waiting_permission') return ACTIVITY_IDLE;
    const boundary = db.getLastHookTurnBoundary(session.session_id);
    if (!boundary) return ACTIVITY_UNKNOWN;
    return boundary === 'UserPromptSubmit' ? ACTIVITY_RUNNING : ACTIVITY_IDLE;
  }

  const activityTracker = new SessionActivityTracker({
    openCodeIdentity(session) {
      const stateDir = openCodeStateDir(session);
      return stateDir ? getOpenCodeTranscriptFingerprint(stateDir) : null;
    },
    readOpenCode(session) {
      const stateDir = openCodeStateDir(session);
      if (!stateDir) return ACTIVITY_UNKNOWN;
      const snapshot = readOpenCodeTranscript(stateDir, session.cwd, { limit: 1 });
      // The adapter deliberately returns an empty, complete snapshot on an
      // unavailable or locked DB. Its fingerprint distinguishes that fallback
      // from an authoritative terminal state.
      if (!snapshot.fingerprint || snapshot.entries.length === 0) return ACTIVITY_UNKNOWN;
      return snapshot.turnComplete ? ACTIVITY_IDLE : ACTIVITY_RUNNING;
    },
    ...(opts.activityTrackerOptions || {}),
  });
  const subagentTracker = new SubagentTracker({
    staleAfterMs: config.subagentStaleMinutes * 60_000,
    getSessions: () => db.getAllSessions(),
    ...(opts.subagentTrackerOptions || {}),
  });
  const lastPublishedActivity = new Map();

  function presentSession(session) {
    if (!session) return session;
    const presented = withResume(session);
    if (usesNativeInteractiveHooks(presented.cli_type)) {
      return {
        ...presented,
        activity_state: nativeCliActivity(presented),
        ...(presented.resumable && !nativeCliExecutable(presented.cli_type) ? { resumable: false } : {}),
      };
    }
    const activity = activityTracker.stateFor(presented);
    if (presented.parent_session_id) return { ...presented, activity_state: activity };
    if (presented.cli_type && presented.cli_type !== 'claude' && presented.cli_type !== 'codex') {
      return { ...presented, activity_state: activity };
    }
    const runningSubagents = subagentTracker.snapshot(presented).count;
    return {
      ...presented,
      activity_state: presented.status === 'active' && runningSubagents > 0
        ? ACTIVITY_RUNNING
        : activity,
      running_subagents: runningSubagents,
    };
  }

  function rememberPublishedActivity(session) {
    if (session?.session_id) {
      lastPublishedActivity.set(session.session_id, `${session.activity_state}:${session.running_subagents ?? ''}`);
    }
  }

  function refreshActivityBroadcasts() {
    if (dashboardClients.size === 0) return;
    const sessions = db.getAllSessions();
    const presentIds = new Set();
    for (const session of sessions) {
      presentIds.add(session.session_id);
      const presented = presentSession(session);
      const state = `${presented.activity_state}:${presented.running_subagents ?? ''}`;
      const previous = lastPublishedActivity.get(session.session_id);
      if (previous === undefined) {
        lastPublishedActivity.set(session.session_id, state);
      } else if (state !== previous) {
        broadcastSessionUpdate(session);
      }
    }
    for (const sessionId of lastPublishedActivity.keys()) {
      if (!presentIds.has(sessionId)) {
        lastPublishedActivity.delete(sessionId);
        activityTracker.delete(sessionId);
      }
    }
  }

  // Creating a pane runs a real CLI, and delivering a prompt types into it —
  // the two things a test cannot do. Everything else here talks to ptyManager
  // directly; the launch and resume paths take those from here, so the whole
  // route from button to prompt can be exercised without launching anything.
  const launcher = opts.launcher ?? ptyManager;
  const localModelEnabled = opts.localModelEnabled ?? config.localModelEnabled;
  const unionAlphaEnabled = opts.unionAlphaEnabled ?? config.unionAlphaEnabled;
  const cloudPortAllocator = opts.cloudPortAllocator ?? allocateLoopbackPort;
  const localModelManager = opts.localModelManager ?? new LocalModelManager({
    service: config.localModelService,
    healthUrl: config.localModelHealthUrl,
    openCodeUrl: config.localOpenCodeUrl,
    startupTimeoutMs: config.localModelStartupTimeoutMs,
  });
  const killLocalTerminal = opts.killLocalTerminal ?? (target => {
    execFileSync('tmux', ['kill-session', '-t', ptyManager.exactTarget(target)], { timeout: 5_000 });
  });
  const exitLocalTerminal = opts.exitLocalTerminal ?? (async target => {
    const exact = ptyManager.exactTarget(target);
    // OpenCode's TUI asks for a second Ctrl-C before it exits. This graceful
    // route gives it a chance to close its SQLite handles before systemd stops
    // llama.cpp; hard kill is only the final cleanup after it has exited.
    execFileSync('tmux', ['send-keys', '-t', exact, 'C-c'], { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 250));
    execFileSync('tmux', ['send-keys', '-t', exact, 'C-c'], { timeout: 5_000 });
  });
  let localLifecycleInProgress = false;

  async function withLocalLifecycle(work) {
    if (localLifecycleInProgress) {
      const error = new Error('A local GPU lifecycle operation is already in progress');
      error.statusCode = 409;
      throw error;
    }
    localLifecycleInProgress = true;
    try { return await work(); }
    finally { localLifecycleInProgress = false; }
  }

  function localSessionEnvironment(stateDir) {
    if (!isWithinDirectory(stateDir, config.localModelStateRoot)) {
      throw new Error('Local OpenCode state directory is outside the managed state root');
    }
    return {
      CC_LOCAL_SESSION_DIR: stateDir,
      CC_LOCAL_OPENCODE_BIN: config.localOpenCodeBin,
      CC_LOCAL_OPENCODE_CONFIG_DIR: config.localOpenCodeConfigDir,
      CC_LOCAL_MODEL_PROFILE_FILE: config.localModelProfileFile,
      CC_LOCAL_OPENCODE_HOST: config.localOpenCodeHost,
      CC_LOCAL_OPENCODE_PORT: String(config.localOpenCodePort),
    };
  }

  function cloudOpenCodeEnvironment(stateDir, port) {
    if (!isWithinDirectory(stateDir, config.cloudOpenCodeStateRoot)) {
      throw new Error('Cloud OpenCode state directory is outside the managed state root');
    }
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === config.localOpenCodePort) {
      throw new Error('Cloud OpenCode did not receive a safe isolated control port');
    }
    return {
      CC_OPENCODE_SESSION_DIR: stateDir,
      CC_OPENCODE_BIN: config.cloudOpenCodeBin,
      CC_OPENCODE_MODEL: config.unionAlphaModel,
      CC_OPENCODE_PORT: String(port),
    };
  }

  // One delivery path for immediate, manually scheduled, and limit-reset
  // messages. Tests can inject it without creating a real tmux pane.
  const inputSender = opts.inputSender ?? (async (session, target, text) => {
    if (session.cli_type === 'codex') {
      await sendCodexLine(target, text);
      return;
    }
    // Claude/Gemini/OpenCode: load-buffer + paste-buffer preserves multiline
    // text and never lets message content touch a shell interpreter.
    const buf = `cc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    execFileSync('tmux', ['load-buffer', '-b', buf, '-'], { input: text, timeout: 10_000 });
    execFileSync('tmux', ['paste-buffer', '-t', target, '-b', buf, '-d'], { timeout: 10_000 });
    execFileSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10_000 });
  });

  // Voice delivery has a separate, deliberately narrower path. It resolves an
  // exact pane and foreground agent, writes without Enter, then re-inspects the
  // same pane/process before submitting. Tests inject both boundaries and never
  // touch a real tmux server.
  const voiceInspector = opts.voiceInspector ?? inspectVoicePane;
  const voiceSender = opts.voiceSender ?? createTmuxVoiceSender();
  const voiceInputDelayMs = opts.voiceInputDelayMs ?? 200;
  const voiceDeliveryLocks = new Set(); // expected tmux target -> delivery in progress

  function currentVoiceSession(sessionId, expectedTmuxTarget, cliType) {
    const current = db.getSession(sessionId);
    if (!current) throw new VoiceInputError('Session no longer exists');
    if (current.status !== 'active') {
      throw new VoiceInputError(`Voice input is unavailable while the session is ${current.status}`);
    }
    if (current.tmux_target !== expectedTmuxTarget) {
      throw new VoiceInputError('The session terminal changed; review the draft and try again');
    }
    if (current.cli_type !== cliType) {
      throw new VoiceInputError('The session CLI changed; review the draft and try again');
    }
    return current;
  }

  async function inspectVoiceTarget(expectedTmuxTarget, cliType) {
    try {
      return await voiceInspector({
        target: ptyManager.exactTarget(expectedTmuxTarget),
        cliType,
      });
    } catch (err) {
      if (err instanceof VoiceInputError) throw err;
      throw new VoiceInputError('Could not safely verify the live agent terminal');
    }
  }

  function requireVoiceComposer(snapshot, cliType, expectedText = null) {
    const decision = voiceComposerDecision({ cliType, screen: snapshot?.screen, expectedText });
    if (!decision.ok) throw new VoiceInputError(decision.error);
  }

  async function deliverVoiceInput(session, text, expectedTmuxTarget) {
    validateVoiceRequest({ text, cliType: session.cli_type, expectedTmuxTarget });
    if (session.tmux_target !== expectedTmuxTarget) {
      throw new VoiceInputError('The selected session terminal changed; review the draft and try again');
    }
    if (voiceDeliveryLocks.has(expectedTmuxTarget)) {
      throw new VoiceInputError('Another voice message is already being delivered to this terminal');
    }

    voiceDeliveryLocks.add(expectedTmuxTarget);
    let pasted = false;
    let submissionAttempted = false;
    try {
      currentVoiceSession(session.session_id, expectedTmuxTarget, session.cli_type);
      const binding = await inspectVoiceTarget(expectedTmuxTarget, session.cli_type);
      requireVoiceComposer(binding, session.cli_type);

      // Inspection itself takes time. Re-read both database state and live pane
      // immediately before the first write rather than trusting the first view.
      currentVoiceSession(session.session_id, expectedTmuxTarget, session.cli_type);
      const beforePaste = await inspectVoiceTarget(expectedTmuxTarget, session.cli_type);
      if (!sameVoiceBinding(binding, beforePaste)) {
        throw new VoiceInputError('The live agent terminal changed before the voice draft was pasted');
      }
      requireVoiceComposer(beforePaste, session.cli_type);

      await voiceSender.write({
        paneId: binding.paneId,
        cliType: session.cli_type,
        text,
      });
      pasted = true;

      if (voiceInputDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, voiceInputDelayMs));
      }

      currentVoiceSession(session.session_id, expectedTmuxTarget, session.cli_type);
      const beforeSubmit = await inspectVoiceTarget(expectedTmuxTarget, session.cli_type);
      if (!sameVoiceBinding(binding, beforeSubmit)) {
        throw new VoiceInputError('The live agent terminal changed before the voice draft was submitted');
      }
      requireVoiceComposer(beforeSubmit, session.cli_type, text);
      submissionAttempted = true;
      await voiceSender.submit({ paneId: binding.paneId });
      activityTracker.observeTurnBoundary(session, ACTIVITY_RUNNING);
    } catch (err) {
      if (submissionAttempted) {
        throw new VoiceInputError(
          'Voice submission outcome is uncertain. Check the session before retrying.',
          409,
          { pasted: true, submissionUncertain: true },
        );
      }
      if (pasted) {
        const detail = err instanceof VoiceInputError ? err.message : 'The terminal could not be reverified';
        throw new VoiceInputError(
          `The voice draft was pasted but not submitted. Review the agent composer. ${detail}`,
          err.statusCode || 409,
          { pasted: true },
        );
      }
      if (err instanceof VoiceInputError) throw err;
      throw new VoiceInputError('Voice input could not be delivered safely');
    } finally {
      voiceDeliveryLocks.delete(expectedTmuxTarget);
    }
  }

  async function deliverSessionInput(session, text) {
    if (!session?.tmux_target) throw new Error('No tmux target linked');
    if (session.status === 'stopped') throw new Error('Session is stopped');
    if (session.status === 'paused') throw new Error('Local GPU is paused; resume the session before sending input');
    const target = ptyManager.exactTarget(session.tmux_target);
    await inputSender(session, target, text);
    // The transcript toolbar also sends raw Ctrl/Tab/arrow bytes through this
    // endpoint. Those may edit or interrupt the TUI without starting a turn.
    if (!text.startsWith('\u001b') && /[^\u0000-\u001f\u007f]/u.test(text)) {
      activityTracker.observeTurnBoundary(session, ACTIVITY_RUNNING);
    }
  }

  async function reviveLocalOpenCode(session) {
    if (!isWithinDirectory(session?.local_session_dir, config.localModelStateRoot)) {
      const error = new Error('The isolated OpenCode state for this session is unavailable');
      error.statusCode = 409;
      throw error;
    }
    const owner = db.getManagedLocalOwner();
    if (owner && owner.session_id !== session.session_id) {
      const error = new Error(`The local GPU is already in use by ${owner.label || owner.session_id}`);
      error.statusCode = 409;
      throw error;
    }
    // A resumed managed session must be the component that starts the GPU. If
    // another process already did, do not claim it and later turn it off.
    if (await localModelManager.serviceIsActive()) {
      const error = new Error('The local model service is already running outside this managed session');
      error.statusCode = 409;
      throw error;
    }
    try {
      const claim = db.claimLocalSessionResume(session.session_id);
      if (!claim.changes) {
        const error = new Error('This local session is no longer available to resume');
        error.statusCode = 409;
        throw error;
      }
    } catch (err) {
      if (String(err?.code || '').includes('SQLITE_CONSTRAINT')) {
        const conflict = new Error('Another managed local session claimed the GPU first');
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    }
    let readiness;
    try {
      readiness = await localModelManager.ensureReady();
      const tmuxTarget = launcher.createTmuxSession({
        label: session.label,
        cwd: session.cwd || process.env.HOME,
        cli_type: 'opencode',
        // A brand-new session has no OpenCode record yet, so `--continue`
        // would fail rather than opening the normal TUI.
        resumeOpenCode: hasOpenCodeConversation(session.local_session_dir),
        reservedNames: db.getReservedTmuxTargets(),
        environment: localSessionEnvironment(session.local_session_dir),
      });
      if (typeof localModelManager.waitForOpenCode === 'function') await localModelManager.waitForOpenCode();
      setTimeout(() => launcher.startCapture(tmuxTarget), 1_000);
      db.updateSession(session.session_id, { tmux_target: tmuxTarget });
      db.updateStatus(session.session_id, 'active');
      const revived = db.getSession(session.session_id);
      if (revived) broadcastSessionUpdate(revived);
      return { tmuxTarget, session: revived };
    } catch (err) {
      if (readiness?.started) {
        try { await localModelManager.stop(); } catch (stopErr) { fastify.log.error({ err: stopErr }, 'failed to release local GPU after resume failure'); }
      }
      db.updateStatus(session.session_id, 'paused');
      throw err;
    }
  }

  async function reconcileManagedLocalSessions() {
    if (opts.reconcileLocal === false) return;
    const live = launcher.listTmuxSessions?.();
    if (live == null) return; // Do not decide while tmux itself is unavailable.
    const liveNames = new Set(live.map(item => item.name));
    for (const session of db.getManagedLocalOwners()) {
      if (session.status === 'active' && session.tmux_target && liveNames.has(session.tmux_target)) continue;
      // A launch/pause interrupted by a Control Center crash has no reliable
      // interactive client. Finish releasing the service and make its durable
      // conversation explicitly resumable; never auto-start it after reboot.
      db.updateStatus(session.session_id, 'pausing');
      try {
        if (await localModelManager.serviceIsActive()) await localModelManager.stop();
        db.pauseLocalSession(session.session_id);
        fastify.log.info({ session_id: session.session_id }, 'reconciled interrupted local GPU lifecycle');
      } catch (err) {
        // Retain `pausing` as the single persisted owner. Releasing this claim
        // after a failed systemctl stop could start a second client on a GPU
        // whose state is still unknown.
        fastify.log.error({ err, session_id: session.session_id }, 'could not reconcile local GPU lifecycle');
      }
    }
  }

  // ──────────────────────────────────────────────
  // Plugins (registration order matters)
  // ──────────────────────────────────────────────

  await fastify.register(fastifyWebSocket);

  // Attachments arrive as a raw body, so a file needs no encoding detour and no
  // multipart dependency. The per-route bodyLimit is what actually bounds it.
  fastify.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // Runs for WebSocket upgrades too, so a cross-site page cannot open the
  // terminal or event sockets either.
  fastify.addHook('onRequest', async (request, reply) => {
    if (!originAllowed(request.headers.origin, request.headers.host, request.headers['x-forwarded-host'])) {
      return reply.status(403).send({ error: 'Cross-origin request rejected' });
    }
  });

  registerJobRoutes(fastify, { store: jobStore, getSession: db.getSession });
  registerResourceRoutes(fastify, { cwd: resolve(dirname(config.dbPath)), ...(opts.resourceOptions || {}) });
  registerCheckpointRoutes(fastify, {
    store: checkpointStore,
    getSession: db.getSession,
    getProjectSessions: project => db.getAllSessions().filter(session => session.project === project && !session.parent_session_id).map(presentSession),
    getJobs: id => jobStore.list(id),
    getUsage: checkpointUsage,
    getUsageDelta: usageDelta,
  });
  registerUsageCheckpointRoutes(fastify, { store: usageCheckpointStore, getSession: db.getSession, getUsage: checkpointUsage });
  registerLimitCollectorRoutes(fastify, { collector: limitsCollector, rateLimited: hookRateLimited });
  fastify.decorate('limitsCollector', limitsCollector);
  fastify.addHook('onClose', async () => limitsCollector.stop());
  registerResultsRoutes(fastify, {
    store: resultsStore,
    getSession: db.getSession,
    getJobOutputs: id => jobStore.listOutputPaths(id),
    getOpenCodeOffers(id, session) {
      if (session.cli_type !== 'opencode' && session.cli_type !== 'opencode-cloud') return [];
      const stateDir = openCodeStateDir(session);
      if (!stateDir) return [];
      const fingerprint = getOpenCodeTranscriptFingerprint(stateDir);
      if (!fingerprint) return [];
      const cached = openCodeResultsCache.get(id);
      if (cached?.fingerprint === fingerprint) return cached.offers;
      const snapshot = readOpenCodeTranscript(stateDir, session.cwd, { limit: 2000 });
      const offers = snapshot.entries.filter(entry => entry.type === 'assistant')
        .flatMap(entry => extractDownloadMarkers(entry.content)
          .map(path => ({ path, offeredAt: entry.timestamp })));
      if (snapshot.fingerprint) openCodeResultsCache.set(id, { fingerprint, offers });
      return offers;
    },
  });

  // The built bundle's content hash, which changes exactly when the frontend
  // does. An open tab keeps running whatever JavaScript it loaded, so after a
  // deploy it silently stays on the old version — with no hint that the feature
  // someone is looking for is already live. This is how it finds out.
  let buildIdCache = { mtime: 0, id: '' };
  function currentBuildId() {
    try {
      const indexPath = join(__dirname, 'dist', 'index.html');
      const { mtimeMs } = statSync(indexPath);
      if (mtimeMs !== buildIdCache.mtime) {
        const html = readFileSync(indexPath, 'utf8');
        const m = html.match(/\/assets\/index-([A-Za-z0-9_-]+)\.js/);
        buildIdCache = { mtime: mtimeMs, id: m ? m[1] : String(Math.round(mtimeMs)) };
      }
      return buildIdCache.id;
    } catch { return ''; }
  }

  const distDir = join(__dirname, 'dist');
  const publicDir = join(__dirname, 'public');
  const staticRoot = existsSync(distDir) ? distDir : publicDir;

  await fastify.register(fastifyStatic, {
    root: staticRoot,
    prefix: '/',
  });

  // ──────────────────────────────────────────────
  // Pending labels from /api/sessions/launch
  // Maps tmux_target → label, consumed when SessionStart auto-links
  // ──────────────────────────────────────────────

  const pendingLabels = new Map();     // tmux_target → { label, createdAt }
  // A launch stays pending for as long as its tmux session is alive, because
  // "has not reported in yet" does not mean "is not coming": a CLI can sit on a
  // trust dialog for however long the human takes to answer it. Timing that out
  // on a five-minute clock silently threw away the label, the project and the
  // launch prompt, and the session then came up looking like it had been
  // started by hand. The pane going away is the real signal that a launch died.
  //
  // The backstop only guards the stale case — a pane answered "no" and left at
  // a shell, where delivering the original prompt much later would be a
  // surprise rather than a service.
  const PENDING_LAUNCH_BACKSTOP_MS = 2 * 60 * 60_000;
  // How long a launch may go unregistered before the dashboard shows it as
  // waiting. Long enough that a normal start never flickers into view.
  const PENDING_LAUNCH_STALL_MS = 15_000;

  // ──────────────────────────────────────────────
  // Pending permission grants
  // When PermissionRequest is not auto-approved, the hook script long-polls
  // /api/sessions/:id/permission-decision (up to 50s).  When the user clicks
  // "Grant" in the dashboard, /api/sessions/:id/grant-permission resolves it.
  // ──────────────────────────────────────────────
  const pendingPermissions = new Map(); // session_id → resolve()
  // Grants that arrived while no long-poll was waiting (the dashboard click can
  // land before the hook script starts polling). Consumed by the next poll for
  // that session within the TTL, discarded by the next PermissionRequest.
  const recentGrants = new Map(); // session_id → Date.now() at grant
  const RECENT_GRANT_TTL_MS = 60_000;

  // ──────────────────────────────────────────────
  // WebSocket: Dashboard event stream
  // ──────────────────────────────────────────────

  fastify.get('/ws/events', { websocket: true }, (socket, request) => {
    dashboardClients.add(socket);

    // Send full current state on connect
    const sessions = db.getAllSessions().map(presentSession);
    // The first viewer establishes the comparison baseline. Later viewers get
    // their own fresh init without hiding a change from already-open clients.
    if (dashboardClients.size === 1) sessions.forEach(rememberPublishedActivity);
    const recentEvents = db.getRecentEvents(50);
    const pulseMemberships = db.getAllPulseMemberships();
    // pendingLaunches so a browser opening mid-stall sees the stuck launch too,
    // not only one that was already connected when it stalled.
    let pendingLaunches = [];
    try { pendingLaunches = pendingLaunchList(); } catch { /* tmux unreadable */ }
    socket.send(JSON.stringify({ type: 'init', sessions, recentEvents, pulseMemberships, pendingLaunches, buildId: currentBuildId() }));

    // Track which transcripts this socket is subscribed to (supports multiple for split-screen)
    const subscribedSessions = new Set();

    socket.on('message', (rawData) => {
      try {
        const msg = JSON.parse(rawData.toString());

        if (msg.type === 'subscribe_transcript' && msg.session_id) {
          subscribedSessions.add(msg.session_id);
          subscribeTranscript(socket, msg.session_id);

        } else if (msg.type === 'unsubscribe_transcript') {
          if (msg.session_id) {
            unsubscribeTranscript(socket, msg.session_id);
            subscribedSessions.delete(msg.session_id);
          } else {
            // Backward compat: unsubscribe all
            for (const sid of subscribedSessions) unsubscribeTranscript(socket, sid);
            subscribedSessions.clear();
          }
        }
      } catch { /* malformed message */ }
    });

    const cleanup = () => {
      dashboardClients.delete(socket);
      for (const sid of subscribedSessions) unsubscribeTranscript(socket, sid);
      subscribedSessions.clear();
      // Clean up any pending transcript subscriptions for this socket
      for (const [sid, sockets] of pendingTranscriptSubs) {
        sockets.delete(socket);
        if (sockets.size === 0) pendingTranscriptSubs.delete(sid);
      }
      if (dashboardClients.size === 0) lastPublishedActivity.clear();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  function broadcastEvent(payload) {
    const msg = JSON.stringify({ type: 'event', ...payload });
    for (const client of dashboardClients) {
      try {
        if (client.readyState === 1) client.send(msg);
      } catch { /* client gone */ }
    }
  }

  function broadcastPendingLaunches(launches) {
    const msg = JSON.stringify({ type: 'pending_launches', launches });
    for (const client of dashboardClients) {
      try {
        if (client.readyState === 1) client.send(msg);
      } catch { /* client gone */ }
    }
  }

  function broadcastSessionUpdate(session) {
    if (dashboardClients.size === 0) return;
    const presented = presentSession(session);
    rememberPublishedActivity(presented);
    const msg = JSON.stringify({ type: 'session_update', session: presented });
    for (const client of dashboardClients) {
      try {
        if (client.readyState === 1) client.send(msg);
      } catch { /* client gone */ }
    }
  }

  function broadcastSubagentAncestors(parentId) {
    const seen = new Set();
    let current = db.getSession(parentId);
    while (current && !seen.has(current.session_id)) {
      seen.add(current.session_id);
      subagentTracker.invalidate(current.session_id);
      broadcastSessionUpdate(current);
      current = current.parent_session_id ? db.getSession(current.parent_session_id) : null;
    }
  }

  function broadcastPulseEntry(pulseId, entry) {
    const msg = JSON.stringify({ type: 'pulse_entry', pulse_id: pulseId, entry });
    for (const client of dashboardClients) {
      try { if (client.readyState === 1) client.send(msg); } catch { /* gone */ }
    }
  }

  function broadcastPulseUpdate(pulseId) {
    const p = db.getPulse(pulseId);
    if (!p) return;
    const msg = JSON.stringify({ type: 'pulse_update', pulse: p });
    for (const client of dashboardClients) {
      try { if (client.readyState === 1) client.send(msg); } catch { /* gone */ }
    }
  }

  function broadcastTodoSessionStopped(sessionId) {
    const todo = db.getTodoBySessionId(sessionId);
    if (todo) {
      const msg = JSON.stringify({ type: 'todo_session_stopped', todo_id: todo.id, session_id: sessionId });
      for (const client of dashboardClients) {
        try { if (client.readyState === 1) client.send(msg); } catch {}
      }
    }
  }

  // ──────────────────────────────────────────────
  // handleSessionEnded — fire-and-forget idempotent session cleanup
  // ──────────────────────────────────────────────

  function handleSessionEnded(sessionId) {
    // Idempotency: only process each session once per server lifetime
    if (sessionsEnded.has(sessionId)) return;
    sessionsEnded.add(sessionId);
    codexWatcher.stopWatching(sessionId);

    // Fire and forget — don't block callers
    setImmediate(() => {
      try {
        // Flush file change debounce
        const pending = fileChangeDebounce.get(sessionId);
        if (pending) {
          clearTimeout(pending.timer);
          flushFileChanges(sessionId, pending);
          fileChangeDebounce.delete(sessionId);
        }

        // Auto-briefing: extract transcript summary as pulse entry.
        // A subagent row points at its parent's transcript: summarizing that
        // here would attribute the parent's whole session to the subagent.
        const session = db.getSession(sessionId);
        const ownTranscript = !!session?.transcript && !session?.parent_session_id;
        if (session?.project && ownTranscript) {
          (async () => {
            try {
              const label = session.label || sessionId.slice(0, 12);
              let summary = null;

              // Try Claude-powered summary first
              if (config.anthropicApiKey && !usesNativeInteractiveHooks(session.cli_type)) {
                const turns = readTranscriptTail(session.transcript, 48_000);
                if (turns.length > 0) {
                  const lines = [];
                  for (const turn of turns.slice(-20)) {
                    const role = turn.type === 'user' ? 'User' : 'Assistant';
                    const c = turn.message?.content;
                    let text = '';
                    if (typeof c === 'string') text = c;
                    else if (Array.isArray(c)) text = c.map(b => b.type === 'text' ? b.text : b.type === 'tool_use' ? `[${b.name}: ${(b.input?.file_path || b.input?.command || '').slice(0, 100)}]` : '').filter(Boolean).join(' ');
                    if (text.trim()) lines.push(`${role}: ${text.slice(0, 600)}`);
                  }
                  if (lines.length > 0) {
                    summary = await callClaude(
                      'Summarize what this AI coding session accomplished in 2-3 sentences. Include: what was built or fixed, key files changed, and any unfinished work remaining. Be specific and concrete. No headers or bullet points.',
                      lines.join('\n'),
                      200,
                    );
                  }
                }
              }

              // Fallback: raw last assistant text
              if (!summary) {
                const text = sessionPreview(session);
                if (text && text.length > 20) summary = text.slice(0, 500);
              }

              if (summary) {
                const mainPulse = pulse.getOrCreateMainPulse(session.project);
                if (mainPulse) {
                  const content = `Session ended — ${label}: ${summary}`;
                  db.insertPulseEntry({ pulse_id: mainPulse.id, session_id: sessionId, entry_type: 'briefing', content });
                  broadcastPulseEntry(mainPulse.id, { session_id: sessionId, entry_type: 'briefing', content });
                }
              }
            } catch { /* transcript read or API call failed */ }
          })();
        }

        // Capture token usage + dollar cost from the transcript (final value —
        // a stopped session's transcript is frozen).
        if (ownTranscript && !usesNativeInteractiveHooks(session.cli_type)) {
          try {
            const tokenData = sumTranscriptTokens(session.transcript);
            if (tokenData) db.updateSessionTokens(sessionId, tokenData.inputTokens, tokenData.outputTokens);
          } catch { /* transcript read failed */ }
          try { refreshSessionCost(session); } catch { /* transcript read failed */ }
        }

        // Handle team completion: check if session was a team lead
        try {
          const teamInstance = db.getTeamInstanceByLead(sessionId);
          if (teamInstance && teamInstance.status === 'active') {
            db.updateTeamInstance(teamInstance.id, { status: 'completed', completed_at: new Date().toISOString() });
          }
        } catch { /* ignore */ }

        // TODO notification
        broadcastTodoSessionStopped(sessionId);
      } catch (err) {
        fastify.log.warn({ err, session_id: sessionId }, 'handleSessionEnded error');
      }
    });
  }

  // Flush accumulated file changes as a single pulse entry
  function flushFileChanges(sessionId, pending) {
    if (!pending || pending.files.size === 0) return;
    const session = db.getSession(sessionId);
    if (!session?.project) return;
    const mainPulse = pulse.getOrCreateMainPulse(session.project);
    if (!mainPulse) return;
    const label = session.label || sessionId.slice(0, 8);
    const fileList = Array.from(pending.files.keys()).slice(0, 10).join(', ');
    const extra = pending.files.size > 10 ? ` (+${pending.files.size - 10} more)` : '';
    db.insertPulseEntry({
      pulse_id: mainPulse.id,
      session_id: sessionId,
      entry_type: 'file_change',
      content: `${label} edited: ${fileList}${extra}`,
    });
    broadcastPulseEntry(mainPulse.id, { session_id: sessionId, entry_type: 'file_change', content: `${label} edited: ${fileList}${extra}` });
  }

  // ──────────────────────────────────────────────
  // Codex transcript discovery and watching
  // Codex has no hooks. After a Codex launch we look for the rollout file it
  // writes under ~/.codex/sessions/<local Y>/<M>/<D>/. Its first line is a
  // session_meta whose payload.timestamp is the session start (UTC) and whose
  // payload.cwd is the working directory. The file can appear minutes after
  // launch, so polling continues until the session is stopped.
  // ──────────────────────────────────────────────

  // First line of a file, read in chunks: session_meta lines can exceed 32KB
  // because they embed the base instructions. Null if no newline within max.
  function readFirstLine(path, max = 1_048_576) {
    const fd = openSync(path, 'r');
    try {
      const chunks = [];
      let total = 0;
      while (total < max) {
        const buf = Buffer.alloc(65_536);
        const n = readSync(fd, buf, 0, buf.length, total);
        if (n === 0) break;
        const nl = buf.subarray(0, n).indexOf(0x0a);
        if (nl !== -1) {
          chunks.push(buf.subarray(0, nl));
          return Buffer.concat(chunks).toString('utf8');
        }
        chunks.push(buf.subarray(0, n));
        total += n;
      }
      return null;
    } finally {
      closeSync(fd);
    }
  }

  function codexDateDir(sessionsDir, ms) {
    const d = new Date(ms);
    return join(sessionsDir, String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  }

  // The rollout of a Codex session started at startedAtMs in cwd: the earliest
  // session_meta at or after the start (5s skew allowed) with a matching cwd,
  // skipping files already bound to another live session. Choosing the earliest
  // start rather than the most recently modified file keeps a busy sibling
  // session in the same project from being attached to the new card.
  function findCodexRollout(cwd, startedAtMs, excludePaths) {
    const sessionsDir = join(process.env.HOME || '/tmp', '.codex', 'sessions');
    const dirs = new Set([codexDateDir(sessionsDir, startedAtMs), codexDateDir(sessionsDir, Date.now())]);
    let best = null;
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.jsonl')) continue;
        const path = join(dir, name);
        if (excludePaths.has(path)) continue;
        try {
          const meta = JSON.parse(readFirstLine(path));
          if (meta.type !== 'session_meta' || meta.payload?.cwd !== cwd) continue;
          const source = meta.payload?.source;
          if (source === 'subagent' || (source && typeof source === 'object' && source.subagent != null)) continue;
          const ts = Date.parse(meta.payload.timestamp);
          if (!Number.isFinite(ts) || ts < startedAtMs - 5000) continue;
          if (!best || ts < best.ts) best = { path, ts };
        } catch { /* partial, foreign or unreadable file */ }
      }
    }
    return best ? best.path : null;
  }

  // Watch a Codex session's rollout for tool calls (heartbeats, file edits).
  // Approval prompts come from the pane poller (pollCodexPrompts), not here:
  // current Codex records no approval request in its rollout.
  function armCodexWatcher(sessionId, transcriptPath) {
    codexWatcher.startWatching(sessionId, transcriptPath, (hb) => {
      db.upsertHeartbeat({ session_id: sessionId, tool_name: hb.tool_name });
      if (hb.file_path) db.insertFileEdit(sessionId, hb.file_path, hb.tool_name);
      const cur = db.getSession(sessionId);
      // A heartbeat for the very call that is awaiting approval must not
      // downgrade waiting_permission.
      if (cur && cur.status !== 'stopped' && cur.status !== 'waiting_permission') {
        db.updateStatus(sessionId, 'active');
        broadcastSessionUpdate(db.getSession(sessionId));
      }
    });
  }

  // Poll for a Codex session's rollout until it is found or the session stops:
  // every 2s for the first minute, then every 10s.
  function discoverCodexTranscript(sessionId, cwd, startedAtMs = Date.now()) {
    let ticks = 0;
    const tick = () => {
      try {
        const session = db.getSession(sessionId);
        if (!session || session.status === 'stopped' || session.transcript) return;
        const bound = new Set(db.getActiveSessions().map(s => s.transcript).filter(Boolean));
        const path = findCodexRollout(cwd, startedAtMs, bound);
        if (!path) {
          ticks++;
          setTimeout(tick, ticks < 30 ? 2000 : 10_000).unref();
          return;
        }
        db.upsertSession({ session_id: sessionId, cwd, transcript: path, cli_type: 'codex' });
        armCodexWatcher(sessionId, path);
        const updated = db.getSession(sessionId);
        if (updated) broadcastSessionUpdate(updated);
        fulfilPendingSubs(sessionId);
      } catch (err) {
        // Database closed or similar: stop polling.
        fastify.log.debug({ err, session_id: sessionId }, 'codex discovery stopped');
      }
    };
    setTimeout(tick, 2000).unref();
  }

  // After a server restart, Codex sessions that survived (their tmux is still
  // alive) have no watcher: re-arm the ones whose rollout is known and resume
  // discovery for the ones whose rollout had not appeared yet.
  function rearmCodexSessions() {
    let armed = 0, searching = 0;
    for (const s of db.getActiveSessions()) {
      if (s.cli_type !== 'codex') continue;
      if (s.transcript) {
        armCodexWatcher(s.session_id, s.transcript);
        armed++;
      } else {
        const startedAt = s.created_at ? new Date(s.created_at.replace(' ', 'T') + 'Z').getTime() : Date.now();
        discoverCodexTranscript(s.session_id, s.cwd, startedAt);
        searching++;
      }
    }
    return { armed, searching };
  }
  fastify.decorate('rearmCodexSessions', rearmCodexSessions);
  fastify.addHook('onClose', async () => {
    codexWatcher.stopAll();
    for (const entry of transcriptWatchers.values()) {
      if (entry.timer) clearInterval(entry.timer);
      if (entry.watcher) {
        try { entry.watcher.close(); } catch { /* ignore */ }
      }
    }
    transcriptWatchers.clear();
    pendingTranscriptSubs.clear();
  });

  // ──────────────────────────────────────────────
  // Transcript watcher helpers
  // ──────────────────────────────────────────────

  function openCodeStateDir(session) {
    if (!session?.local_session_dir) return null;
    const root = session.cli_type === 'opencode'
      ? config.localModelStateRoot
      : session.cli_type === 'opencode-cloud'
        ? config.cloudOpenCodeStateRoot
        : null;
    return root && isWithinDirectory(session.local_session_dir, root)
      ? session.local_session_dir
      : null;
  }

  function subscribeMutableTranscript(socket, sessionId, getFingerprint) {
    const sendReady = (sock) => {
      try {
        if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'transcript_ready', session_id: sessionId }));
      } catch { /* gone */ }
    };
    let entry = transcriptWatchers.get(sessionId);
    if (entry) {
      entry.subscribers.add(socket);
      sendReady(socket);
      return;
    }

    entry = {
      subscribers: new Set([socket]),
      fingerprint: getFingerprint(),
      timer: null,
    };
    entry.timer = setInterval(() => {
      const fingerprint = getFingerprint();
      if (fingerprint === entry.fingerprint) return;
      entry.fingerprint = fingerprint;
      for (const sub of entry.subscribers) sendReady(sub);
    }, 1000);
    entry.timer.unref();
    transcriptWatchers.set(sessionId, entry);
    // Establishing the fingerprint can race the view's initial HTTP snapshot:
    // an update between that GET and this baseline would otherwise look seen.
    // Force one authoritative refetch after the subscription is attached.
    sendReady(socket);
  }

  function subscribeTranscript(socket, sessionId) {
    if (!sessionId) return;
    const session = db.getSession(sessionId);
    if (usesNativeInteractiveHooks(session?.cli_type)) {
      subscribeMutableTranscript(socket, sessionId, () => {
        const current = db.getSession(sessionId);
        return `${getTranscriptFileFingerprint(current?.transcript)}:${nativeCliActivity(current || session)}`;
      });
      return;
    }
    const stateDir = openCodeStateDir(session);
    if (stateDir) {
      subscribeMutableTranscript(socket, sessionId, () => getOpenCodeTranscriptFingerprint(stateDir));
      return;
    }
    if (!session?.transcript) {
      // Transcript not yet known (e.g. Codex discovery in progress) — queue for later
      if (!pendingTranscriptSubs.has(sessionId)) pendingTranscriptSubs.set(sessionId, new Set());
      pendingTranscriptSubs.get(sessionId).add(socket);
      return;
    }

    let entry = transcriptWatchers.get(sessionId);
    if (entry) {
      entry.subscribers.add(socket);
      return;
    }

    // Create new watcher
    const filePath = session.transcript;
    let lastSize = 0;
    try {
      const fd = openSync(filePath, 'r');
      try { lastSize = fstatSync(fd).size; } finally { closeSync(fd); }
    } catch { /* file may not exist yet */ }

    let watcher = null;
    try {
      // Use polling as fallback (interval 2s) for network/virtual filesystems
      watcher = watch(filePath, { persistent: false, interval: 2000 }, () => {
        const w = transcriptWatchers.get(sessionId);
        if (!w || w.subscribers.size === 0) return;

        let currentSize = 0;
        try {
          const fd = openSync(filePath, 'r');
          try { currentSize = fstatSync(fd).size; } finally { closeSync(fd); }
        } catch { return; }

        if (currentSize <= w.lastSize) return;

        // Read only the new bytes
        const newBytes = currentSize - w.lastSize;
        try {
          const fd = openSync(filePath, 'r');
          try {
            const buf = Buffer.allocUnsafe(newBytes);
            readSync(fd, buf, 0, newBytes, w.lastSize);

            // Only process up to the last newline to avoid splitting a line mid-write.
            // If no newline exists yet, wait for the next poll when more bytes arrive.
            let lastNl = newBytes - 1;
            while (lastNl >= 0 && buf[lastNl] !== 0x0A) lastNl--;
            if (lastNl < 0) { closeSync(fd); return; }

            const usableBytes = lastNl + 1;
            const lines = buf.toString('utf8', 0, usableBytes).split('\n');
            const entries = parseTranscriptLines(lines, false);

            // Extract context usage from raw lines (needs full JSONL objects, not parsed entries)
            const rawParsed = [];
            for (const line of lines) {
              const t = line.trim();
              if (!t) continue;
              try { rawParsed.push(JSON.parse(t)); } catch { /* skip */ }
            }
            const session = db.getSession(sessionId);
            const contextUsage = extractContextUsage(rawParsed, session?.model);

            if (entries.length > 0 || contextUsage) {
              // Include authoritative turnComplete from file so client doesn't drift
              const turnComplete = isLastTurnComplete(w.filePath);
              const msg = JSON.stringify({
                type: 'transcript_update',
                session_id: sessionId,
                entries,
                turnComplete,
                ...(contextUsage ? { contextUsage } : {}),
              });
              for (const sub of w.subscribers) {
                try { if (sub.readyState === 1) sub.send(msg); } catch { /* gone */ }
              }
            }

            // Only advance past complete lines
            w.lastSize += usableBytes;
          } finally { closeSync(fd); }
        } catch { /* read error */ }
      });
    } catch {
      // The file is not there yet (a fresh session before its first turn).
      // Caching a watcher-less entry would leave every later subscriber blind,
      // so keep the socket pending; the activity poller retries once it exists.
      if (!pendingTranscriptSubs.has(sessionId)) pendingTranscriptSubs.set(sessionId, new Set());
      pendingTranscriptSubs.get(sessionId).add(socket);
      return;
    }

    entry = { watcher, subscribers: new Set([socket]), lastSize, filePath };
    transcriptWatchers.set(sessionId, entry);
  }

  // Attach the sockets that asked for a transcript before it was available
  // and tell them to refetch: whatever was written before the watcher started
  // is not streamed, so the client's earlier (empty) fetch must be repeated.
  function fulfilPendingSubs(sessionId) {
    const pending = pendingTranscriptSubs.get(sessionId);
    if (!pending) return;
    pendingTranscriptSubs.delete(sessionId);
    const ready = JSON.stringify({ type: 'transcript_ready', session_id: sessionId });
    for (const sock of pending) {
      if (sock.readyState !== 1) continue;
      subscribeTranscript(sock, sessionId);
      if (pendingTranscriptSubs.get(sessionId)?.has(sock)) continue; // still not available
      try { sock.send(ready); } catch { /* gone */ }
    }
  }

  function unsubscribeTranscript(socket, sessionId) {
    if (!sessionId) return;
    const pending = pendingTranscriptSubs.get(sessionId);
    if (pending) {
      pending.delete(socket);
      if (pending.size === 0) pendingTranscriptSubs.delete(sessionId);
    }
    const entry = transcriptWatchers.get(sessionId);
    if (!entry) return;
    entry.subscribers.delete(socket);
    if (entry.subscribers.size === 0) {
      if (entry.timer) clearInterval(entry.timer);
      if (entry.watcher) {
        try { entry.watcher.close(); } catch { /* ignore */ }
      }
      transcriptWatchers.delete(sessionId);
    }
  }

  /**
   * Parse an array of JSONL lines into structured transcript entries.
   * Mirrors readTranscriptStructured logic but works on pre-split lines.
   */
  function parseTranscriptLines(lines, skipFirst = false) {
    const startIdx = skipFirst ? 1 : 0;

    // Parse all lines first to detect format
    const parsed = [];
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try { parsed.push(JSON.parse(line)); } catch { continue; }
    }

    // Codex transcripts use a different format — delegate to the shared parser
    if (isCodexFormat(parsed)) {
      return parseCodexEntries(parsed);
    }
    return parseClaudeEntries(parsed);
  }

  function summarizeToolInputInline(toolName, input) {
    if (!input) return '';
    try {
      const obj = typeof input === 'string' ? JSON.parse(input) : input;
      switch (toolName) {
        case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit':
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
        default:
          return JSON.stringify(obj).slice(0, 80);
      }
    } catch {
      return String(input).slice(0, 80);
    }
  }

  // ──────────────────────────────────────────────
  // WebSocket: Terminal relay (per session)
  // ──────────────────────────────────────────────

  fastify.get('/ws/terminal/:sessionId', { websocket: true }, (socket, request) => {
    const { sessionId } = request.params;
    // A launch that has not registered yet has no row to look up, so it is
    // addressed by the pane the launcher made: "pending:cc-3". Being able to
    // reach that terminal is the whole point — a trust dialog can then be
    // answered from the dashboard instead of only from an attached tmux.
    // Only a launch actually being waited on resolves this way.
    const session = sessionId.startsWith('pending:')
      ? (pendingLabels.has(sessionId.slice(8)) ? { tmux_target: sessionId.slice(8), status: 'active' } : null)
      : db.getSession(sessionId);

    if (!session?.tmux_target) {
      socket.send(JSON.stringify({ type: 'error', message: 'No tmux target linked to this session. Use the dashboard to link a tmux session.' }));
      socket.close();
      return;
    }
    if (session.status === 'stopped') {
      // The tmux name may already belong to a newer session — never attach through a stopped row.
      socket.send(JSON.stringify({ type: 'error', message: 'Session is stopped; its terminal is no longer available.' }));
      socket.close();
      return;
    }
    if (session.status === 'paused' || session.status === 'pausing' || session.status === 'starting') {
      socket.send(JSON.stringify({ type: 'error', message: 'This local GPU session is not ready for terminal input.' }));
      socket.close();
      return;
    }

    const ptyProcess = ptyManager.attach(session.tmux_target, socket);

    if (!ptyProcess) {
      socket.send(JSON.stringify({ type: 'error', message: `tmux session "${session.tmux_target}" does not exist.` }));
      socket.close();
      return;
    }

    socket.on('message', (rawData) => {
      try {
        const msg = JSON.parse(rawData.toString());
        if (msg.type === 'input' && typeof msg.data === 'string') {
          ptyProcess.write(msg.data);
          // If the user typed anything into the terminal, they responded to the
          // permission prompt — clear waiting_permission immediately so the Grant
          // button disappears without waiting for the next hook event.
          const cur = db.getSession(sessionId);
          // Moving through a question's choices is not an answer. Its tool
          // result (or a new user prompt) clears the question instead.
          if (cur?.status === 'waiting_permission' && !isWaitingForInput(cur)) {
            db.updateStatus(sessionId, 'active');
            db.clearPendingPermission(sessionId);
            const updated = db.getSession(sessionId);
            if (updated) broadcastSessionUpdate(updated);
          }
        } else if (msg.type === 'resize') {
          // Bound the geometry: an absurd size would be applied to the shared tmux client.
          const cols = clampInt(msg.cols, 0, 20, 500);
          const rows = clampInt(msg.rows, 0, 5, 200);
          if (cols && rows) ptyManager.resize(session.tmux_target, cols, rows);
        }
      } catch { /* malformed message */ }
    });

    socket.on('close', () => ptyManager.detach(session.tmux_target, socket));
    socket.on('error', () => ptyManager.detach(session.tmux_target, socket));
  });

  // ──────────────────────────────────────────────
  // REST: Hook ingest (called by interactive CLI hook scripts)
  // ──────────────────────────────────────────────

  fastify.post('/api/hooks', { bodyLimit: 65_536 }, async (request, reply) => {
    if (hookRateLimited(request.ip)) {
      return reply.status(429).send({ error: 'Rate limit exceeded' });
    }

    const payload = request.body;
    if (!payload || (!payload.event && !payload.hook_event_name) || !payload.session_id) {
      return reply.status(400).send({ error: 'Missing event or session_id' });
    }

    // Normalize native HTTP hook format: hook_event_name → event
    if (payload.hook_event_name && !payload.event) {
      payload.event = payload.hook_event_name;
    }

    const { event, session_id } = payload;
    const nativeCli = usesNativeInteractiveHooks(payload.cli_type);
    const antigravity = payload.cli_type === 'antigravity';
    const previous = nativeCli ? db.getSession(session_id) : null;
    // Antigravity fires SessionStart only on a new conversation. The first
    // invocation can instead identify a resumed or switched conversation.
    const bindOnInvocation = antigravity && event === 'UserPromptSubmit' && payload.hook_event_name === 'PreInvocation'
      && (!previous || previous.status === 'stopped' || previous.tmux_target !== payload.tmux_session);
    const bindSession = event === 'SessionStart' || bindOnInvocation;
    // The native shim includes the originating tmux session on every event.
    // Older clients used the generic hook schema and omitted it on heartbeats.
    const nativeHook = nativeCli && typeof payload.hook_event_name === 'string';
    if (nativeHook && event === 'PermissionRequest') return { auto_approve: false };
    if (nativeHook && !bindSession) {
      if (previous?.cli_type !== payload.cli_type || payload.tmux_session !== previous.tmux_target) {
        return reply.status(204).send();
      }
      // A native recording can be initialized after the first hook.
      const reported = nativeTranscriptPath(payload.transcript_path, previous.transcript);
      const transcript = reported && reported !== previous.transcript ? reported : undefined;
      const model = antigravity && typeof payload.model === 'string' && payload.model !== previous.model
        ? payload.model : undefined;
      if (transcript || model) {
        db.updateSession(session_id, { transcript, model });
        fulfilPendingSubs(session_id);
        if (event === 'Heartbeat') broadcastSessionUpdate(db.getSession(session_id));
      }
    }

    // 1. Bind a conversation reported by the interactive CLI.
    if (bindSession) {
      // Ignore headless sessions (not running inside a tmux pane).
      // Only interactive sessions in tmux get a dashboard card.
      if (!payload.tmux_session) {
        return reply.status(204).send();
      }
      const tmuxSessions = launcher.listTmuxSessions() || [];
      if (nativeHook && !tmuxSessions.some(ts => ts.name === payload.tmux_session)) {
        return reply.status(204).send();
      }
      if (previous && previous.cli_type !== payload.cli_type) return reply.status(409).send({ error: 'Session ID belongs to another CLI' });
      if (antigravity) {
        const pending = pendingLabels.get(payload.tmux_session);
        if (pending?.cliType === 'antigravity' && pending.resumedFrom && pending.resumedFrom !== session_id) {
          return reply.status(409).send({ error: 'Antigravity reported a different conversation than the one being resumed' });
        }
        if (previous && previous.status !== 'stopped' && previous.tmux_target !== payload.tmux_session
            && tmuxSessions.some(ts => ts.name === previous.tmux_target)) {
          return reply.status(409).send({ error: 'Antigravity conversation is attached to another live terminal' });
        }
        // /resume can switch conversations within one terminal. Retire the
        // previous card so it cannot send input to the newly selected session.
        for (const old of db.getActiveSessions()) {
          if (old.cli_type === 'antigravity' && old.session_id !== session_id && old.tmux_target === payload.tmux_session) {
            db.updateStatus(old.session_id, 'stopped');
            broadcastSessionUpdate(db.getSession(old.session_id));
          }
        }
      }
      db.upsertSession({
        session_id,
        cwd: payload.cwd,
        model: payload.model,
        transcript: nativeCli
          ? nativeTranscriptPath(payload.transcript_path, previous?.transcript)
          : payload.transcript_path,
        cli_type: payload.cli_type,
      });
      // Auto-link tmux target by matching cwd, and apply any pending label from launch
      // Prefer the tmux session name reported by the hook (unambiguous),
      // fall back to CWD matching when Claude Code is not running inside tmux.
      // For CWD-match: skip targets already claimed by another active session —
      // prevents headless/batch Claude Code runs from hijacking the interactive terminal.
      let match;
      if (payload.tmux_session) {
        match = tmuxSessions.find(ts => ts.name === payload.tmux_session);
      } else {
        const claimedTargets = new Set(
          db.getAllSessions()
            .filter(s => s.status !== 'stopped' && s.session_id !== session_id && s.tmux_target)
            .map(s => s.tmux_target)
        );
        match = tmuxSessions.find(ts => ts.cwd === payload.cwd && !claimedTargets.has(ts.name));
      }
      if (match) {
        const queued = pendingLabels.get(match.name);
        const pending = queued && (!queued.cliType || queued.cliType === payload.cli_type) ? queued : undefined;
        // The CLI is reporting from this pane right now, so the launch plainly
        // did happen; only the stale backstop can rule it out.
        const validPending = pending && (nativeCli || Date.now() - pending.createdAt < PENDING_LAUNCH_BACKSTOP_MS);
        const existing = db.getSession(session_id);
        const defaultLabel = (!existing?.label && (!validPending || nativeCli))
          ? `${hostname()}:${basename(payload.cwd || process.env.HOME || '~')}`
          : undefined;
        db.updateSession(session_id, {
          tmux_target: match.name,
          label: (validPending ? pending.label : undefined) || defaultLabel,
          project: validPending ? pending.project : undefined,
          auto_approve: antigravity ? 0 : validPending ? pending.autoApproveDbVal : undefined,
          auto_continue: validPending ? pending.autoContinue : undefined,
          // A resumed CLI reports SessionStart as a new session, so this is
          // where the two are tied together. Claude keeps its id across a
          // resume, and a row cannot continue itself.
          resumed_from: (validPending && pending.resumedFrom && pending.resumedFrom !== session_id)
            ? pending.resumedFrom : undefined,
        });
        if (nativeCli && previous?.status === 'stopped') sessionsEnded.delete(session_id);
        if (nativeCli && validPending && pending.resumedFrom &&
            (pending.resumedFrom === session_id || payload.source === 'resume')) {
          db.insertEvent({ session_id: pending.resumedFrom, event: RESUMED_EVENT });
          if (pending.resumedFrom !== session_id) broadcastSessionUpdate(db.getSession(pending.resumedFrom));
        }
        if (pending) {
          if (pending.todoId) {
            db.linkTodoSession(pending.todoId, session_id);
          }
          // The CLI is running now (it just reported SessionStart): deliver
          // the launch prompt. A moment for the TUI to become interactive.
          if (validPending && pending.initialPrompt) {
            const target = match.name;
            setTimeout(() => launcher.sendPrompt(target, pending.initialPrompt), 2000);
          }
          pendingLabels.delete(match.name);
        }
      }

      if (bindOnInvocation) db.insertEvent({ session_id, event: 'SessionStart' });

      // Fulfill pending transcript subscriptions now that path is known
      if (payload.transcript_path) fulfilPendingSubs(session_id);

      // Capture the initial snapshot (async, never blocks the hook response).
      // Only real project directories are snapshotted — never $HOME, a root
      // or an arbitrary directory (see snapshots.isSnapshottable).
      const snapshotCwd = payload.cwd;
      const snapshotSid = session_id;
      if (snapshots.isSnapshottable(snapshotCwd, presetCwds())) {
        snapshots.initRepo(snapshotCwd)
          .then(() => snapshots.capture(snapshotCwd))
          .then((hash) => { if (hash) db.updateSnapshotHash(snapshotSid, hash); })
          .catch((err) => fastify.log.warn({ err, session_id: snapshotSid }, 'Snapshot capture failed'));
      }

      // Auto-subscribe to main pulse
      const startedSession = db.getSession(session_id);
      if (startedSession?.project && startedSession?.pulse_enabled) {
        try {
          const mainPulse = pulse.getOrCreateMainPulse(startedSession.project);
          if (mainPulse) db.addPulseMember(mainPulse.id, session_id);
        } catch { /* ignore */ }
      }
    }

    // 1b. Handle SubagentStart — create child session
    if (event === 'SubagentStart') {
      const agentId = payload.agent_id || session_id;
      const parentId = payload.parent_session_id || session_id;
      db.upsertSession({
        session_id: agentId,
        cwd: payload.cwd,
        model: payload.model,
        transcript: payload.transcript_path,
        cli_type: payload.cli_type || 'claude',
      });
      db.setParentSession(agentId, parentId);
      // Inherit project from parent
      const parentSession = db.getSession(payload.parent_session_id || session_id);
      if (parentSession?.project) {
        db.updateSession(agentId, { project: parentSession.project });
        // Auto-subscribe child to main pulse
        try {
          const mainPulse = pulse.getOrCreateMainPulse(parentSession.project);
          if (mainPulse) db.addPulseMember(mainPulse.id, agentId);
        } catch { /* ignore */ }
      }
      const childSession = db.getSession(agentId);
      if (childSession) broadcastSessionUpdate(childSession);
      broadcastSubagentAncestors(parentId);
    }

    // 1c. Handle SubagentStop — mark child stopped, store pulse entry
    if (event === 'SubagentStop') {
      const agentId = payload.agent_id || session_id;
      const existingChild = db.getSession(agentId);
      db.updateStatus(agentId, 'stopped');
      // Store last assistant message as pulse entry if substantive
      if (payload.last_assistant_message && payload.last_assistant_message.length > 20) {
        const childSession = db.getSession(agentId);
        if (childSession?.project) {
          const mainPulse = pulse.getOrCreateMainPulse(childSession.project);
          if (mainPulse) {
            const label = childSession.label || agentId.slice(0, 8);
            db.insertPulseEntry({
              pulse_id: mainPulse.id,
              session_id: agentId,
              entry_type: 'briefing',
              content: `Subagent ${label} completed: ${payload.last_assistant_message.slice(0, 500)}`,
            });
            broadcastPulseEntry(mainPulse.id, { session_id: agentId, entry_type: 'briefing' });
          }
        }
      }
      handleSessionEnded(agentId);
      const childSession = db.getSession(agentId);
      if (childSession) broadcastSessionUpdate(childSession);
      if (existingChild?.parent_session_id) {
        broadcastSubagentAncestors(existingChild.parent_session_id);
      }
    }

    // 1d. Handle TaskCreated/TaskCompleted — create status pulse entries
    if (event === 'TaskCreated' || event === 'TaskCompleted') {
      const sess = db.getSession(session_id);
      if (sess?.project) {
        const mainPulse = pulse.getOrCreateMainPulse(sess.project);
        if (mainPulse) {
          const label = sess.label || session_id.slice(0, 8);
          const taskDesc = payload.task_description || payload.tool_input || '';
          db.insertPulseEntry({
            pulse_id: mainPulse.id,
            session_id,
            entry_type: 'status',
            content: `${label}: ${event === 'TaskCreated' ? 'Started' : 'Completed'} task${taskDesc ? ' — ' + taskDesc.slice(0, 200) : ''}`,
          });
          broadcastPulseEntry(mainPulse.id, { session_id, entry_type: 'status' });
        }
      }
    }

    // 1e. Handle TeammateIdle — store last_idle_signal on session
    if (event === 'TeammateIdle') {
      db.setLastIdleSignal(session_id, new Date().toISOString());
    }

    // 1f. Handle SessionEnd — mark stopped and run end-of-session logic.
    // No tmux_target requirement: a session whose auto-link failed would
    // otherwise never stop, lingering until the 4h silence rule.
    if (event === 'SessionEnd') {
      const sess = db.getSession(session_id);
      if (sess) {
        if (sess.status !== 'stopped') {
          db.updateStatus(session_id, 'stopped');
        }
        handleSessionEnded(session_id);
        const updated = db.getSession(session_id);
        if (updated) broadcastSessionUpdate(updated);
      }
    }

    // 2. Update session status (with auto-approve logic for PermissionRequest)
    let autoApproved = false;
    if (event === 'Stop') {
      // Stop fires at the end of each Claude turn, including when a turn is paused
      // waiting for a PermissionRequest. Only set 'active' if we're not waiting —
      // PermissionRequest may have already fired and set 'waiting_permission'.
      // Also don't revert a killed session (status=stopped) back to active.
      const stopping = db.getSession(session_id);
      const nativeSnapshot = nativeCli && stopping?.transcript ? readNativeTranscript(stopping, { limit: 1 }) : null;
      if (nativeSnapshot?.model && nativeSnapshot.model !== stopping.model) {
        db.updateSession(session_id, { model: nativeSnapshot.model });
      }
      if (stopping && !nativeCli) activityTracker.observeTurnBoundary(stopping, ACTIVITY_IDLE);
      if (stopping?.status !== 'waiting_permission' && stopping?.status !== 'stopped') {
        db.updateStatus(session_id, 'active');
        // Measure the turn from the prompt that started it. Falling back to the
        // previous Stop would count idle time between turns as work.
        notifySessionFinished(
          stopping,
          (nativeCli ? nativeSnapshot?.startedAt : stopping?.transcript && lastUserPromptTime(stopping.transcript))
            || db.getLastEventTime(session_id, 'SessionStart')
            || stopping?.created_at,
        );
      }
    } else if (event === 'PermissionRequest') {
      recentGrants.delete(session_id); // a new prompt must not be answered by an earlier click
      const sess = db.getSession(session_id);
      const willAutoApprove = shouldAutoApprove(payload, sess);
      fastify.log.debug(`[perm] session=${session_id.slice(0, 8)} tool=${payload.tool_name || '(none)'} mode=${sess?.auto_approve ?? 1} auto=${willAutoApprove}`);
      if (willAutoApprove) {
        // The hook script turns { auto_approve: true } into a PermissionRequest
        // hook decision, so Claude Code never shows the dialog. No keystroke is
        // sent to the pane: a delayed blind Enter used to confirm whatever
        // prompt happened to be on screen 800ms later.
        autoApproved = true;
      }
      // A row marked stopped keeps only a historical tmux_target, so it must
      // not be revived into waiting_permission (Grant would then press Enter
      // in whatever session owns that name now). Stop leaves stopped rows
      // alone for the same reason.
      if (payload.tool_name === 'AskUserQuestion') {
        // Allowing the tool to run does not supply the user's answer.
        requireClaudeInput(sess, 'AskUserQuestion', payload.tool_input, payload.tool_use_id);
      } else if (!autoApproved && sess?.status !== 'stopped') {
        db.updateStatus(session_id, 'waiting_permission');
        db.setPendingPermission(session_id, payload.tool_name, payload.tool_input);
      }
    }

    const attentionSession = db.getSession(session_id);
    if (event === 'PreToolUse' && payload.tool_name === 'AskUserQuestion') {
      requireClaudeInput(attentionSession, 'AskUserQuestion', payload.tool_input, payload.tool_use_id);
    } else if (['PostToolUse', 'PostToolUseFailure'].includes(event) && payload.tool_name === 'AskUserQuestion') {
      const id = pendingInput(attentionSession)._cc_attention_id;
      if (attentionSession?.pending_tool === 'AskUserQuestion' &&
          (!id || !payload.tool_use_id || id === payload.tool_use_id)) clearClaudeAttention(attentionSession);
    } else if (event === 'UserPromptSubmit' && isWaitingForInput(attentionSession)) {
      clearClaudeAttention(attentionSession);
    } else if (event === 'Elicitation') {
      requireClaudeInput(attentionSession, 'Elicitation', { message: payload.message }, payload.request_id);
    } else if (event === 'ElicitationResult' && attentionSession?.pending_tool === 'Elicitation') {
      const id = pendingInput(attentionSession)._cc_attention_id;
      if (!id || !payload.request_id || id === payload.request_id) clearClaudeAttention(attentionSession);
    } else if (event === 'Notification' && attentionSession?.status !== 'stopped') {
      // The native Notification hook also covers dialogs whose tool was
      // already allowed by Claude's own policy and skipped PermissionRequest.
      if (['permission_prompt', 'idle_prompt', 'agent_needs_input'].includes(payload.notification_type)) {
        syncClaudeQuestion(attentionSession);
      }
      const current = db.getSession(session_id);
      if (current?.status !== 'waiting_permission') {
        if (['elicitation_dialog', 'elicitation_url_dialog'].includes(payload.notification_type)) {
          requireClaudeInput(current, 'Elicitation', { message: payload.message }, payload.request_id);
        } else if (['agent_needs_input', 'permission_prompt'].includes(payload.notification_type)) {
          // Without a known tool, the safe action is to open the native dialog.
          requireClaudeInput(current, 'ClaudeInput', { message: payload.message }, payload.request_id);
        }
      }
    }

    // 3. Handle heartbeats (lightweight — skip event log)
    if (event === 'Heartbeat') {
      // A heartbeat must never REGISTER a session. SessionStart is the only
      // entry point and it refuses runs outside tmux; letting a PostToolUse
      // insert the row instead would give every headless `claude -p` on this
      // machine a row with the column default auto_approve = 1 (full), and the
      // PermissionRequest hook would then approve its every tool.
      if (!db.getSession(session_id)) return reply.status(204).send();
      // Keeps an existing row's status honest without clobbering
      // 'waiting_permission'/'stopped' (see db.ensureSession).
      db.ensureSession(session_id);
      db.upsertHeartbeat({ session_id, tool_name: payload.tool_name });
      if (payload.file_path) {
        db.insertFileEdit(session_id, payload.file_path, payload.tool_name);
      }
      // PostToolUse for the very tool that was awaiting approval means the user
      // approved it in their own terminal: the dialog is gone, stop waiting.
      const hbSession = db.getSession(session_id);
      if (hbSession?.status === 'waiting_permission' && payload.tool_name && payload.tool_name === hbSession.pending_tool) {
        db.updateStatus(session_id, 'active');
        db.clearPendingPermission(session_id);
        broadcastSessionUpdate(db.getSession(session_id));
      }
      const heartbeatBroadcast = { event, session_id, tool_name: payload.tool_name, timestamp: payload.timestamp };
      if (payload.file_path) heartbeatBroadcast.file_path = payload.file_path;
      broadcastEvent(heartbeatBroadcast);
      if (payload.file_path) {
        const session = db.getSession(session_id);
        if (session) {
          if (dashboardClients.size > 0) {
            const presented = presentSession(session);
            rememberPublishedActivity(presented);
            const updateMsg = { type: 'session_update', session: presented };
            if (session.project) {
              const conflicts = db.getActiveFileConflicts(session.project);
              if (conflicts.length > 0) updateMsg.file_conflicts = conflicts;
            }
            const msg = JSON.stringify(updateMsg);
            for (const client of dashboardClients) {
              try { if (client.readyState === 1) client.send(msg); } catch { /* client gone */ }
            }
          }

          // File change debounce: accumulate file edits and batch into pulse entry every 30s
          if (session.project) {
            let pending = fileChangeDebounce.get(session_id);
            if (!pending) {
              pending = { files: new Map(), timer: null };
              fileChangeDebounce.set(session_id, pending);
            }
            pending.files.set(payload.file_path, payload.tool_name || 'unknown');
            if (pending.timer) clearTimeout(pending.timer);
            pending.timer = setTimeout(() => {
              flushFileChanges(session_id, pending);
              pending.files.clear();
              fileChangeDebounce.delete(session_id);
            }, 30_000);
          }
        }
      }
      return reply.status(204).send();
    }

    // 4. Log full event. A session whose SessionStart was never seen (headless
    // run, or the server was down when it started) has no row to attach to.
    if (!db.getSession(session_id)) {
      return event === 'PermissionRequest'
        ? reply.status(200).send({ auto_approve: autoApproved })
        : reply.status(204).send();
    }
    const inserted = db.insertEvent({
      session_id,
      event,
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      raw: JSON.stringify(payload),
    });

    // 5. Broadcast to dashboard (with the row id, so live rows key like stored ones)
    const session = db.getSession(session_id);
    broadcastEvent({
      id: Number(inserted.lastInsertRowid),
      event, session_id,
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      cwd: payload.cwd,
      timestamp: payload.timestamp,
      label: session?.label,
      auto_approved: autoApproved || undefined,
    });
    if (session) broadcastSessionUpdate(session);

    // 6. Web Push notification for permission requests (skip auto-approved — resolved silently).
    if (!autoApproved && event === 'PermissionRequest' && payload.tool_name !== 'AskUserQuestion' && session?.status !== 'stopped') {
      const label = session?.label || session_id.slice(0, 12);
      sendAttentionNotification(
        `Permission needed — ${label}`,
        `Tool: ${payload.tool_name || 'unknown'}`,
        `permission-${session_id}`,
        `/?session=${encodeURIComponent(session_id)}`,
      ).catch(() => {});
    }

    // For PermissionRequest: return the auto-approve decision so the hook script
    // can emit the allow decision on stdout, telling Claude Code directly.
    if (event === 'PermissionRequest') {
      return reply.status(200).send({ auto_approve: autoApproved });
    }

    return reply.status(204).send();
  });

  // ──────────────────────────────────────────────
  // REST: Sessions CRUD
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions', async () => db.getAllSessions().map(presentSession));

  fastify.get('/api/sessions/history', async (request) => {
    const { project, q, from, to, limit, offset } = request.query;
    return db.searchSessions({
      project, q,
      from_date: from,
      to_date: to,
      limit: parseInt(limit) || 50,
      offset: parseInt(offset) || 0,
    });
  });

  fastify.get('/api/sessions/:id', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    return presentSession(session);
  });

  fastify.patch('/api/sessions/:id', async (request, reply) => {
    const { label, tmux_target, project, pulse_enabled, auto_approve, compact_threshold, auto_continue } = request.body || {};
    if (label !== undefined && (typeof label !== 'string' || label.length > 256)) {
      return reply.status(400).send({ error: 'Label must be a string under 256 characters' });
    }
    if (tmux_target !== undefined && (typeof tmux_target !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(tmux_target))) {
      return reply.status(400).send({ error: 'Invalid tmux target name' });
    }
    if (project !== undefined && (typeof project !== 'string' || project.length > 128)) {
      return reply.status(400).send({ error: 'Project must be a string under 128 characters' });
    }
    if (pulse_enabled !== undefined && ![0, 1].includes(pulse_enabled)) {
      return reply.status(400).send({ error: 'pulse_enabled must be 0 or 1' });
    }
    if (auto_approve !== undefined && ![0, 1, 2].includes(auto_approve)) {
      return reply.status(400).send({ error: 'auto_approve must be 0 (manual), 1 (full), or 2 (read-only)' });
    }
    if (compact_threshold !== undefined && compact_threshold !== null && (!Number.isInteger(compact_threshold) || compact_threshold < 0 || compact_threshold > 95)) {
      return reply.status(400).send({ error: 'compact_threshold must be an integer 0-95, or null' });
    }
    if (auto_continue !== undefined && ![0, 1].includes(auto_continue)) {
      return reply.status(400).send({ error: 'auto_continue must be 0 or 1' });
    }
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (auto_continue === 1 && session.cli_type !== 'claude') {
      return reply.status(400).send({ error: 'Automatic limit continuation is currently available for Claude sessions' });
    }
    if (auto_continue === 1 && session.auto_continue !== 1) {
      // A deliberate off -> on toggle is the one action that may supersede a
      // prior cancellation. Free its dedupe key so discovery can create a new
      // row; an individual row's Cancel button must otherwise remain final.
      db.releaseCancelledAutoDedupeKeys(request.params.id);
    }
    db.updateSession(request.params.id, { label, tmux_target, project, pulse_enabled, auto_approve, compact_threshold, auto_continue });
    if (auto_continue === 0) db.cancelAutoScheduledMessages(request.params.id);

    // Pulse membership bridging: toggling pulse_enabled also subscribes/unsubscribes from main pulse
    if (pulse_enabled !== undefined) {
      const effectiveProject = project !== undefined ? project : session.project;
      if (effectiveProject) {
        try {
          const mainPulse = pulse.getOrCreateMainPulse(effectiveProject);
          if (mainPulse) {
            if (pulse_enabled === 1) {
              db.addPulseMember(mainPulse.id, request.params.id);
            } else {
              db.removePulseMember(mainPulse.id, request.params.id);
            }
          }
        } catch { /* ignore */ }
      }
    }

    const updated = db.getSession(request.params.id);
    broadcastSessionUpdate(updated);
    return updated;
  });

  // ──────────────────────────────────────────────
  // REST: Launch new session
  // ──────────────────────────────────────────────

  fastify.post('/api/sessions/launch', async (request, reply) => {
    const { label, cwd, initialPrompt, project, autoApprove, cli_type, autocompact, compactAt } = request.body || {};
    const cli = cli_type || 'claude';

    // Input validation
    if (label && (typeof label !== 'string' || label.length > 256)) {
      return reply.status(400).send({ error: 'Label must be a string under 256 characters' });
    }
    if (cwd && (typeof cwd !== 'string' || cwd.length > 1024)) {
      return reply.status(400).send({ error: 'Working directory path too long' });
    }
    if (initialPrompt && (typeof initialPrompt !== 'string' || initialPrompt.length > 10_000)) {
      return reply.status(400).send({ error: 'Initial prompt too long (max 10,000 characters)' });
    }
    if (autoApprove !== undefined && !['full', 'readonly', 'none'].includes(autoApprove)) {
      return reply.status(400).send({ error: "autoApprove must be 'full', 'readonly', or 'none'" });
    }
    if (project && (typeof project !== 'string' || project.length > 128)) {
      return reply.status(400).send({ error: 'Project must be a string under 128 characters' });
    }
    if (cli_type && !['claude', 'gemini', 'antigravity', 'codex', 'opencode', 'opencode-cloud'].includes(cli_type)) {
      return reply.status(400).send({ error: "cli_type must be 'claude', 'gemini', 'antigravity', 'codex', 'opencode', or 'opencode-cloud'" });
    }
    const nativeCli = usesNativeInteractiveHooks(cli);
    const nativeBin = nativeCli ? nativeCliExecutable(cli) : null;
    if (nativeCli && !nativeBin) {
      return reply.status(503).send({ error: nativeCliUnavailable(cli) });
    }
    if (cli === 'opencode' && !localModelEnabled) {
      return reply.status(503).send({ error: 'Managed local model sessions are disabled on this Control Center server' });
    }
    if (cli === 'opencode-cloud' && !unionAlphaEnabled) {
      return reply.status(503).send({ error: 'Union Alpha sessions are disabled on this Control Center server' });
    }
    // Claude auto-compact window: 'auto' or 100k–1M tokens.
    let autocompactWindow;
    if (autocompact !== undefined && autocompact !== null && autocompact !== 'auto') {
      autocompactWindow = typeof autocompact === 'number' ? autocompact : parseInt(autocompact, 10);
      if (!Number.isInteger(autocompactWindow) || autocompactWindow < 100_000 || autocompactWindow > 1_000_000) {
        return reply.status(400).send({ error: "autocompact must be 'auto' or a token count from 100000 to 1000000" });
      }
    }
    // Codex auto-compact threshold percent.
    if (compactAt !== undefined && compactAt !== null && (!Number.isInteger(compactAt) || compactAt < 0 || compactAt > 95)) {
      return reply.status(400).send({ error: 'compactAt must be an integer 0-95' });
    }

    try {
      // Inject pulse context into the prompt if a project is specified
      let promptWithPulse = initialPrompt;
      if (project && initialPrompt) {
        const pulseText = pulse.assembleProjectPulseContext(project);
        if (pulseText.trim()) {
          promptWithPulse = `[Project context — auto-generated by Control Center]\n${pulseText}\n[End project context]\n\n${initialPrompt}`;
        }
      }

      if (cli === 'opencode') {
        return await withLocalLifecycle(async () => {
          const owner = db.getManagedLocalOwner();
          if (owner) {
            const error = new Error(`The local GPU is already in use by ${owner.label || owner.session_id}`);
            error.statusCode = 409;
            throw error;
          }
          // An already-running service without a Control Center owner may be a
          // manual workload. Never attach to it or later stop it unexpectedly.
          if (await localModelManager.serviceIsActive()) {
            const error = new Error('The local model service is already running outside a managed local session');
            error.statusCode = 409;
            throw error;
          }

          const sessionId = `opencode-${Date.now()}-${crypto.randomUUID()}`;
          const stateDir = join(config.localModelStateRoot, sessionId);
          mkdirSync(stateDir, { recursive: true });
          const sessionCwd = cwd || process.env.HOME;
          try {
            // Claim first. The partial unique index makes this durable across a
            // Control Center crash or a second server process.
            db.claimLocalSession({
              session_id: sessionId,
              cwd: sessionCwd,
              label: label || `${hostname()}:${basename(sessionCwd)}`,
              project: project || null,
              local_session_dir: stateDir,
            });
          } catch (err) {
            if (String(err?.code || '').includes('SQLITE_CONSTRAINT')) {
              const conflict = new Error('Another managed local session claimed the GPU first');
              conflict.statusCode = 409;
              throw conflict;
            }
            throw err;
          }
          let readiness;
          let tmuxTarget;
          try {
            readiness = await localModelManager.ensureReady();
            tmuxTarget = launcher.createTmuxSession({
              label,
              cwd: cwd || process.env.HOME,
              initialPrompt: promptWithPulse,
              cli_type: 'opencode',
              reservedNames: db.getReservedTmuxTargets(),
              environment: localSessionEnvironment(stateDir),
            });
            if (typeof localModelManager.waitForOpenCode === 'function') await localModelManager.waitForOpenCode();
            setTimeout(() => launcher.startCapture(tmuxTarget), 1_000);
            db.updateSession(sessionId, {
              tmux_target: tmuxTarget,
              label: label || `${hostname()}:${basename(sessionCwd)}`,
              project: project || undefined,
              // OpenCode's permissions are configured in its selected profile;
              // the Control Center Claude flag has no effect here.
              auto_approve: 0,
            });
            db.updateStatus(sessionId, 'active');
            if (project) {
              try {
                const mainPulse = pulse.getOrCreateMainPulse(project);
                if (mainPulse) db.addPulseMember(mainPulse.id, sessionId);
              } catch { /* non-critical project integration */ }
            }
            const session = db.getSession(sessionId);
            if (session) broadcastSessionUpdate(session);
            return { success: true, tmux_target: tmuxTarget, label, session_id: sessionId };
          } catch (err) {
            if (tmuxTarget) {
              try { killLocalTerminal(tmuxTarget); } catch { /* pane may already be gone */ }
            }
            // The newly started service is ours, and there is no registered
            // live session in this failed branch, so releasing it is safe. A
            // durable paused row keeps the isolated conversation retryable.
            if (readiness?.started) {
              try { await localModelManager.stop(); } catch (stopErr) { fastify.log.error({ err: stopErr }, 'failed to release local GPU after launch failure'); }
            }
            db.updateStatus(sessionId, 'paused');
            throw err;
          }
        });
      }

      if (cli === 'opencode-cloud') {
        const sessionId = `opencode-cloud-${Date.now()}-${crypto.randomUUID()}`;
        const stateDir = join(config.cloudOpenCodeStateRoot, sessionId);
        const sessionCwd = cwd || process.env.HOME;
        mkdirSync(stateDir, { recursive: true });
        let tmuxTarget;
        try {
          const openCodePort = await cloudPortAllocator();
          tmuxTarget = launcher.createTmuxSession({
            label,
            cwd: sessionCwd,
            initialPrompt: promptWithPulse,
            cli_type: 'opencode-cloud',
            reservedNames: db.getReservedTmuxTargets(),
            environment: cloudOpenCodeEnvironment(stateDir, openCodePort),
          });
          setTimeout(() => launcher.startCapture(tmuxTarget), 1_000);

          // OpenCode has no Control Center hook. Register the cloud session
          // immediately so its card, browser terminal, and later messages are
          // available without pretending it owns the local GPU.
          db.upsertSession({
            session_id: sessionId,
            cwd: sessionCwd,
            model: config.unionAlphaModel,
            transcript: null,
            cli_type: 'opencode-cloud',
          });
          db.setLocalSessionDir(sessionId, stateDir);
          db.updateSession(sessionId, {
            tmux_target: tmuxTarget,
            label: label || `${hostname()}:${basename(sessionCwd)}`,
            project: project || undefined,
            auto_approve: 0,
          });
          if (project) {
            try {
              const mainPulse = pulse.getOrCreateMainPulse(project);
              if (mainPulse) db.addPulseMember(mainPulse.id, sessionId);
            } catch { /* non-critical project integration */ }
          }
          const session = db.getSession(sessionId);
          if (session) broadcastSessionUpdate(session);
          return { success: true, tmux_target: tmuxTarget, label, session_id: sessionId };
        } catch (err) {
          if (tmuxTarget) {
            try { killLocalTerminal(tmuxTarget); } catch { /* pane may already be gone */ }
          }
          throw err;
        }
      }

      const tmuxTarget = launcher.createTmuxSession({
        label,
        cwd: cwd || process.env.HOME,
        initialPrompt: promptWithPulse,
        cli_type: cli,
        reservedNames: db.getReservedTmuxTargets(),
        autocompact: autocompactWindow, // Claude only; undefined leaves the config default
        ...(nativeBin ? { [`${cli}Bin`]: nativeBin } : {}),
      });

      // Start headless PTY capture immediately so scrollback is captured from session start
      setTimeout(() => launcher.startCapture(tmuxTarget), 1000);

      const autoApproveDbVal = autoApprove === 'none' ? 0 : autoApprove === 'readonly' ? 2 : 1;

      if (cli === 'codex') {
        // Codex has no hook system — pre-register the session immediately
        const sessionId = `codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const sessionCwd = cwd || process.env.HOME;
        db.upsertSession({
          session_id: sessionId,
          cwd: sessionCwd,
          model: null,
          transcript: null,
          cli_type: 'codex',
        });
        db.updateSession(sessionId, {
          tmux_target: tmuxTarget,
          label: label || `${hostname()}:${basename(sessionCwd)}`,
          project: project || undefined,
          auto_approve: autoApproveDbVal,
          compact_threshold: compactAt !== undefined ? compactAt : undefined,
        });

        // Watch for the transcript file to appear in ~/.codex/sessions/
        discoverCodexTranscript(sessionId, sessionCwd);

        // Auto-subscribe to main pulse
        if (project) {
          try {
            const mainPulse = pulse.getOrCreateMainPulse(project);
            if (mainPulse) db.addPulseMember(mainPulse.id, sessionId);
          } catch { /* ignore */ }
        }

        const session = db.getSession(sessionId);
        if (session) broadcastSessionUpdate(session);
        return { success: true, tmux_target: tmuxTarget, label, session_id: sessionId };
      }

      // The CLI hook applies the label. Claude receives the launch prompt
      // after that hook reports in. The other CLIs receive it at startup.
      pendingLabels.set(tmuxTarget, {
        label,
        project: project || undefined,
        autoApproveDbVal: nativeCli ? 0 : autoApproveDbVal,
        initialPrompt: cli === 'claude' ? promptWithPulse || undefined : undefined,
        ...(nativeCli ? { cliType: cli } : {}),
        cwd: cwd || process.env.HOME,
        createdAt: Date.now(),
      });
      return { success: true, tmux_target: tmuxTarget, label };
    } catch (err) {
      return reply.status(err.statusCode || 500).send({ error: `Failed to create session: ${err.message}` });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Send input to a session's tmux pane
  // SECURITY: Uses tmux load-buffer + paste-buffer to avoid shell injection.
  // The text never touches a shell interpreter.
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/scheduled-messages', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    return { messages: db.getScheduledMessages(session.session_id) };
  });

  fastify.post('/api/sessions/:id/scheduled-messages', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    const { text, sendAt, afterLimitReset } = request.body || {};
    if (typeof text !== 'string' || !text.trim()) return reply.status(400).send({ error: 'Missing text' });
    if (text.length > 1_000_000) return reply.status(400).send({ error: 'Text too large (max 1MB)' });
    if ((sendAt != null) === (afterLimitReset === true)) {
      return reply.status(400).send({ error: 'Provide exactly one of sendAt or afterLimitReset' });
    }
    let dueMs;
    if (sendAt != null) {
      if (typeof sendAt !== 'string') return reply.status(400).send({ error: 'sendAt must be an ISO date-time' });
      dueMs = Date.parse(sendAt);
    } else {
      if (session.cli_type !== 'claude') {
        return reply.status(400).send({ error: 'Limit-reset scheduling is only available for Claude sessions' });
      }
      // A concrete time is filled in when this session records its next
      // rejected quota event. The sentinel keeps the durable row non-due.
      dueMs = Date.parse('9999-12-31T23:59:59.999Z');
    }
    if (sendAt != null && (!Number.isFinite(dueMs) || dueMs <= Date.now())) {
      return reply.status(400).send({ error: 'Scheduled time must be in the future' });
    }
    const message = db.createScheduledMessage({
      session_id: session.session_id,
      message: text.trim(),
      scheduled_for: new Date(dueMs).toISOString(),
      kind: 'manual',
      after_limit_reset: afterLimitReset === true ? 1 : 0,
    });
    return reply.status(201).send(message);
  });

  fastify.delete('/api/sessions/:id/scheduled-messages/:messageId', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const messageId = Number(request.params.messageId);
    if (!Number.isInteger(messageId)) return reply.status(400).send({ error: 'Invalid message id' });
    const result = db.cancelScheduledMessage(session.session_id, messageId);
    if (!result.changes) return reply.status(404).send({ error: 'Pending scheduled message not found' });
    return { ok: true };
  });

  fastify.get('/api/settings/continuation', async () => ({
    message: db.getSetting('default_continuation_message') || 'Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.',
  }));

  fastify.put('/api/settings/continuation', async (request, reply) => {
    const message = request.body?.message;
    if (typeof message !== 'string' || !message.trim()) return reply.status(400).send({ error: 'Message cannot be empty' });
    if (message.length > 10_000) return reply.status(400).send({ error: 'Message is too long (max 10,000 characters)' });
    db.setSetting('default_continuation_message', message.trim());
    db.updatePendingAutoMessageText(message.trim());
    return { message: message.trim() };
  });

  // ──────────────────────────────────────────────
  // Attachments
  //
  // A message reaches an agent by being typed into its tmux pane, which carries
  // text and nothing else — an image cannot travel that way. So the file is
  // stored on this machine instead and the message carries its path: Claude
  // Code opens images and files with Read, Codex with view_image and the shell.
  // ──────────────────────────────────────────────
  const ATTACHMENT_LIMIT = 25 * 1024 * 1024;

  // One directory per session, beside the database like the other data. The
  // path must be ABSOLUTE: the agent resolves it from its own project
  // directory, not from wherever this server was started.
  function attachmentDir(sessionId) {
    return resolve(dirname(config.dbPath), 'attachments', sessionId.replace(/[^A-Za-z0-9_-]/g, '_'));
  }

  // Keep the name recognisable to the agent reading it, without letting it
  // escape the directory or bring shell metacharacters along.
  function safeAttachmentName(name) {
    const base = basename(String(name || 'file')).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
    const trimmed = (base || 'file').slice(0, 80);
    return `${Date.now()}-${trimmed}`;
  }

  fastify.post('/api/sessions/:id/attachments', { bodyLimit: ATTACHMENT_LIMIT }, async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return reply.status(400).send({ error: 'Expected a file body (Content-Type: application/octet-stream)' });
    }
    const name = safeAttachmentName(request.query.name);
    const dir = attachmentDir(session.session_id);
    try {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      writeFileSync(path, body);
      return { path, name, size: body.length };
    } catch (err) {
      request.log.error({ err }, 'attachment write failed');
      return reply.status(500).send({ error: 'Could not save the attachment' });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Download a file the session produced
  // ──────────────────────────────────────────────

  // The mirror of attachments: a file travels out to the browser instead of in.
  // Any path the server user can read is served, deliberately — the terminal tab
  // already hands these same clients an interactive shell, so a narrower rule
  // here would be a fence with no field around it. Read-only; it opens a file
  // and never executes one.

  function resolveRequestedFile(session, raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    // Agents habitually dress a path up as code or wrap it in quotes.
    let path = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '').trim();
    if (!path) return null;
    if (path === '~' || path.startsWith('~/')) path = join(homedir(), path.slice(1));
    // A relative path means "from where this session works", which is what an
    // agent means when it prints one.
    return resolve(session.cwd || process.cwd(), path);
  }

  function statRequestedFile(target) {
    try {
      // Follows symlinks, so a link to a real file downloads the file.
      const st = statSync(target);
      if (st.isDirectory()) return { error: 'directory' };
      if (!st.isFile()) return { error: 'not-a-file' };
      return { size: st.size, modified: st.mtime.toISOString() };
    } catch (err) {
      return { error: err.code === 'EACCES' || err.code === 'EPERM' ? 'denied' : 'missing' };
    }
  }

  // RFC 6266: an ASCII form every client understands, plus the UTF-8 form for
  // names that need one.
  function contentDisposition(name) {
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  }

  // Lets a download chip show a size, and say so when the file is already gone
  // rather than offering a button that fails.
  fastify.get('/api/sessions/:id/file-info', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const target = resolveRequestedFile(session, request.query.path);
    if (!target) return reply.status(400).send({ error: 'Missing path' });
    const info = statRequestedFile(target);
    const base = { path: target, name: basename(target) };
    return info.error
      ? { ...base, exists: false, reason: info.error }
      : { ...base, exists: true, size: info.size, modified: info.modified };
  });

  fastify.get('/api/sessions/:id/download', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const target = resolveRequestedFile(session, request.query.path);
    if (!target) return reply.status(400).send({ error: 'Missing path' });

    const info = statRequestedFile(target);
    if (info.error === 'directory') return reply.status(400).send({ error: 'That path is a directory, not a file' });
    if (info.error === 'not-a-file') return reply.status(400).send({ error: 'Not a regular file' });
    if (info.error === 'denied') return reply.status(403).send({ error: 'Not readable by the server' });
    if (info.error) return reply.status(404).send({ error: 'File not found' });

    reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Length', info.size)
      .header('Content-Disposition', contentDisposition(basename(target)))
      // A generated file changes between downloads; never let a cache hand back
      // the previous one.
      .header('Cache-Control', 'no-store');
    return reply.send(createReadStream(target));
  });

  fastify.post('/api/sessions/:id/input', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });
    if (session.status === 'paused' || session.status === 'pausing') {
      return reply.status(409).send({ error: 'Local GPU is paused; resume the session before sending input' });
    }
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    const { text, source, expectedTmuxTarget } = request.body || {};
    if (!text) return reply.status(400).send({ error: 'Missing text' });
    if (typeof text !== 'string' || text.length > 1_000_000) {
      return reply.status(400).send({ error: 'Text too large (max 1MB)' });
    }
    if (source !== undefined && source !== 'voice') {
      return reply.status(400).send({ error: 'Unsupported input source' });
    }

    try {
      if (source === 'voice') await deliverVoiceInput(session, text, expectedTmuxTarget);
      else await deliverSessionInput(session, text);
      return { success: true };
    } catch (err) {
      return reply.status(err.statusCode || 500).send({
        error: err.message,
        ...(err.pasted ? { pasted: true } : {}),
        ...(err.submissionUncertain ? { submissionUncertain: true } : {}),
      });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Managed local OpenCode GPU lifecycle
  // ──────────────────────────────────────────────

  fastify.post('/api/sessions/:id/pause-local-model', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    try {
      return await withLocalLifecycle(async () => {
        const owner = db.getActiveLocalSession();
        const decision = localPauseDecision({
          session,
          // The detailed status API below is authoritative; this preserves the
          // decision helper's ownership/state validation without trusting the
          // SQLite-history approximation as an idle signal.
          turnState: 'idle',
          activeOwnerId: owner?.session_id,
        });
        if (!decision.ok) {
          const error = new Error(decision.error);
          error.statusCode = 409;
          throw error;
        }
        if (!db.beginLocalPause(session.session_id).changes) {
          const error = new Error('This local session is no longer active');
          error.statusCode = 409;
          throw error;
        }
        let stopAttempted = false;
        try {
          const first = await localModelManager.pauseReadiness(session.cwd);
          if (!first?.idle) {
            const error = new Error(first?.reason || 'Unable to verify that the local session is idle');
            error.statusCode = 409;
            throw error;
          }
          // Tool-call loops can briefly report idle between steps. Require two
          // independent observations before touching a GPU process.
          await new Promise(resolve => setTimeout(resolve, 300));
          const second = await localModelManager.pauseReadiness(session.cwd);
          if (!second?.idle) {
            const error = new Error(second?.reason || 'The local session resumed work before it could be paused');
            error.statusCode = 409;
            throw error;
          }
          if (session.tmux_target) {
            await exitLocalTerminal(session.tmux_target);
            if (typeof localModelManager.waitForOpenCodeExit === 'function') {
              await localModelManager.waitForOpenCodeExit();
            }
          }
          stopAttempted = true;
          await localModelManager.stop();
          // The TUI has exited cleanly above; make sure its shell tmux session
          // does not linger and receive keystrokes after GPU release.
          if (session.tmux_target) {
            try { killLocalTerminal(session.tmux_target); }
            catch (err) { fastify.log.warn({ err, session_id: session.session_id }, 'local TUI was already gone while pausing'); }
          }
          db.pauseLocalSession(session.session_id);
          const updated = db.getSession(session.session_id);
          if (updated) broadcastSessionUpdate(updated);
          return { success: true, session: updated };
        } catch (err) {
          // Before systemctl stop is attempted the safe failure mode is to
          // reopen input. Afterwards service state may be uncertain, so retain
          // the durable GPU owner instead of letting another launch race it.
          if (!stopAttempted) {
            db.updateStatus(session.session_id, 'active');
            const restored = db.getSession(session.session_id);
            if (restored) broadcastSessionUpdate(restored);
          }
          throw err;
        }
      });
    } catch (err) {
      return reply.status(err.statusCode || 500).send({ error: err.message });
    }
  });

  fastify.post('/api/sessions/:id/resume-local-model', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    try {
      return await withLocalLifecycle(async () => {
        const decision = localResumeDecision({
          session,
          activeOwnerId: db.getActiveLocalSession()?.session_id,
        });
        if (!decision.ok) {
          const error = new Error(decision.error);
          error.statusCode = 409;
          throw error;
        }
        const { tmuxTarget, session: revived } = await reviveLocalOpenCode(session);
        return { success: true, tmux_target: tmuxTarget, session: revived };
      });
    } catch (err) {
      return reply.status(err.statusCode || 500).send({ error: err.message });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Kill a session (stops tmux + marks stopped)
  // ──────────────────────────────────────────────

  fastify.post('/api/sessions/:id/kill', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });

    // Kill is deliberately forceful for local sessions: unlike Pause it may
    // interrupt a turn, but it must still release the model service rather
    // than leaving the GPU allocated behind a closed card.
    if (session.cli_type === 'opencode' && ['starting', 'active', 'pausing'].includes(session.status)) {
      try {
        await withLocalLifecycle(async () => {
          const owner = db.getManagedLocalOwner();
          if (owner && owner.session_id !== session.session_id) {
            const error = new Error('Another local session owns the GPU');
            error.statusCode = 409;
            throw error;
          }
          await localModelManager.stop();
        });
      } catch (err) {
        return reply.status(err.statusCode || 500).send({ error: `Failed to release local GPU: ${err.message}` });
      }
    }

    // A stopped session's tmux name may already belong to a newer session —
    // never touch tmux for it; just make sure the row is marked stopped.
    if (session.tmux_target && session.status !== 'stopped') {
      try {
        execFileSync('tmux', ['kill-session', '-t', ptyManager.exactTarget(session.tmux_target)], { timeout: 5_000 });
      } catch { /* already gone — continue to update DB */ }
    }

    db.updateStatus(request.params.id, 'stopped');
    const updated = db.getSession(request.params.id);
    broadcastSessionUpdate(updated);

    // Fire-and-forget session-end handling (TODO notification, pulse briefing, team completion)
    handleSessionEnded(request.params.id);

    return reply.status(204).send();
  });

  // ──────────────────────────────────────────────
  // REST: Resume a session a host restart killed
  //
  // A button, never an automatic relaunch: silently restarting an
  // auto-approving agent that was part-way through a write is how a crash
  // becomes data loss. The pane is created exactly as a launch creates one, so
  // the reserved-name rule that stops a dead session's card from pointing at a
  // new terminal applies here too.
  // ──────────────────────────────────────────────

  fastify.post('/api/sessions/:id/resume', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });

    const { interruptedAt, plan } = currentResumePlan(session);
    if (!plan.resumable) return reply.status(409).send({ error: `Cannot resume: ${plan.reason}` });

    if (plan.cli_type === 'opencode') {
      try {
        return await withLocalLifecycle(async () => {
          const { tmuxTarget } = await reviveLocalOpenCode(session);
          db.insertEvent({ session_id: session.session_id, event: RESUMED_EVENT });
          return { success: true, tmux_target: tmuxTarget, session_id: session.session_id, resumed_from: null };
        });
      } catch (err) {
        return reply.status(err.statusCode || 500).send({ error: `Failed to resume session: ${err.message}` });
      }
    }

    // What the agent is told the moment it is back, so it does not carry on
    // from a half-finished step as though nothing had happened.
    const when = interruptedAt
      ? new Date(interruptedAt.replace(' ', 'T') + 'Z').toLocaleString()
      : 'some point';
    const notice = `Your host rebooted at ${when} and this session was killed. `
      + 'Re-check the state of anything you had running before continuing.';
    const cwd = session.cwd || process.env.HOME;

    try {
      if (usesNativeInteractiveHooks(plan.cli_type)) {
        const { cli_type, resumeId } = plan;
        const bin = nativeCliExecutable(cli_type);
        if (!bin) return reply.status(503).send({ error: nativeCliUnavailable(cli_type) });
        sweepPendingLaunches();
        if ([...pendingLabels.values()].some(entry => entry.resumedFrom === session.session_id)) {
          return reply.status(409).send({ error: `A ${nativeCliSettings[cli_type].name} resume is already waiting for its terminal to report in` });
        }
        const tmuxTarget = launcher.createTmuxSession({
          label: session.label, cwd, cli_type, [`${cli_type}Bin`]: bin, resumeId,
          initialPrompt: notice, reservedNames: db.getReservedTmuxTargets(),
        });
        setTimeout(() => launcher.startCapture(tmuxTarget), 1000).unref();
        // Wait for the CLI to confirm the resume. If it exits during startup,
        // the pending pane is pruned and the user can retry the same UUID.
        pendingLabels.set(tmuxTarget, {
          label: session.label, project: session.project || undefined, cwd,
          cliType: cli_type, autoApproveDbVal: 0, resumedFrom: session.session_id, createdAt: Date.now(),
        });
        return { success: true, tmux_target: tmuxTarget, resumed_from: session.session_id };
      }
      const cloudOpenCodePort = plan.cli_type === 'opencode-cloud'
        ? await cloudPortAllocator()
        : null;
      const tmuxTarget = launcher.createTmuxSession({
        label: session.label,
        cwd,
        cli_type: plan.cli_type,
        resumeId: plan.resumeId,
        // Codex and OpenCode take this on the command line; Claude's is
        // delivered from SessionStart, where the CLI is provably running.
        initialPrompt: ['codex', 'opencode-cloud'].includes(plan.cli_type) ? notice : undefined,
        resumeOpenCode: plan.cli_type === 'opencode-cloud',
        environment: plan.cli_type === 'opencode-cloud'
          ? cloudOpenCodeEnvironment(session.local_session_dir, cloudOpenCodePort)
          : {},
        reservedNames: db.getReservedTmuxTargets(),
      });
      setTimeout(() => launcher.startCapture(tmuxTarget), 1000);
      // The offer is now spent, whatever becomes of the pane. Two panes running
      // `--resume` on one conversation would have both CLIs appending to the
      // same transcript, and a second click is the easiest way to get there.
      db.insertEvent({ session_id: session.session_id, event: RESUMED_EVENT });
      // Which the source row's card has to hear about, so its button goes away.
      broadcastSessionUpdate(db.getSession(session.session_id));

      if (plan.cli_type === 'opencode-cloud') {
        db.updateSession(session.session_id, { tmux_target: tmuxTarget });
        db.updateStatus(session.session_id, 'active');
        const revived = db.getSession(session.session_id);
        if (revived) broadcastSessionUpdate(revived);
        return { success: true, tmux_target: tmuxTarget, session_id: session.session_id, resumed_from: null };
      }

      if (plan.cli_type === 'codex') {
        // Codex has no hook system, so nothing will report this pane: the row
        // has to be brought back here. And it is the same row — measured
        // against codex-cli 0.153.4, `codex resume <uuid>` keeps the session id
        // and APPENDS to the rollout it was given (one file, 94,074 -> 105,610
        // bytes across a resumed turn). A second row on that same rollout would
        // read the file's cumulative token total a second time and double-count
        // everything the session spent before the reboot.
        db.upsertSession({
          session_id: session.session_id, cwd,
          model: session.model, transcript: session.transcript, cli_type: 'codex',
        });
        db.updateSession(session.session_id, { tmux_target: tmuxTarget });
        armCodexWatcher(session.session_id, session.transcript);
        const revived = db.getSession(session.session_id);
        if (revived) broadcastSessionUpdate(revived);
        return { success: true, tmux_target: tmuxTarget, session_id: session.session_id, resumed_from: null };
      }

      // Claude keeps its session id too (only --fork-session changes that, and
      // the launcher does not pass it), so this usually revives the same row.
      // The SessionStart handler links the pane, delivers the notice, and — if
      // the CLI does report a new id — records what that row continues.
      pendingLabels.set(tmuxTarget, {
        label: session.label,
        project: session.project || undefined,
        autoApproveDbVal: session.auto_approve ?? 1,
        autoContinue: session.auto_continue ?? 0,
        initialPrompt: notice,
        cwd,
        resumedFrom: session.session_id,
        createdAt: Date.now(),
      });
      return { success: true, tmux_target: tmuxTarget, resumed_from: session.session_id };
    } catch (err) {
      return reply.status(500).send({ error: `Failed to resume session: ${err.message}` });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Grant permission (resolves the hook's long-poll)
  // ──────────────────────────────────────────────

  fastify.post('/api/sessions/:id/grant-permission', async (request, reply) => {
    const sid = request.params.id;
    const session = db.getSession(sid);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    // Only a waiting session has a dialog to answer; otherwise the keystroke
    // below would land in whatever is on screen (a stale card, a composer).
    if (session.status !== 'waiting_permission') {
      return reply.status(409).send({ error: 'Session is not waiting for permission' });
    }
    if (isWaitingForInput(session)) {
      return reply.status(409).send({ error: 'Claude needs an answer or choice. Open the terminal to respond.' });
    }

    // Send "1\n" to the tmux pane to answer the TUI permission prompt.
    // Claude Code shows the prompt in the terminal regardless of hook stdout output,
    // so we must send the keystroke directly.
    if (session.tmux_target && session.status !== 'stopped') {
      try {
        // Permission prompt defaults to "Yes" — just press Enter to confirm
        execFileSync('tmux', ['send-keys', '-t', ptyManager.exactTarget(session.tmux_target), 'Enter'], { timeout: 5_000 });
      } catch { /* tmux paste failed — long-poll resolution still clears waiting state */ }
    }

    // Resolve hook long-poll if the hook is waiting; otherwise remember the
    // grant so a poll that starts a moment later still resolves immediately.
    const resolve = pendingPermissions.get(sid);
    if (resolve) {
      resolve();
      pendingPermissions.delete(sid);
    } else {
      recentGrants.set(sid, Date.now());
    }

    // Update status and broadcast
    db.updateStatus(sid, 'active');
    db.clearPendingPermission(sid);
    const updated = db.getSession(sid);
    broadcastSessionUpdate(updated);

    return reply.status(204).send();
  });

  // Long-poll endpoint: the hook script calls this and blocks until the user
  // clicks Grant (or until the 50s timeout, whichever comes first).
  fastify.get('/api/sessions/:id/permission-decision', async (request, reply) => {
    const sid = request.params.id;
    const waitMs = clampInt(request.query.timeout, 50_000, 0, 50_000);

    const grantedAt = recentGrants.get(sid);
    if (grantedAt !== undefined) {
      recentGrants.delete(sid);
      if (Date.now() - grantedAt < RECENT_GRANT_TTL_MS) return { status: 'granted' };
    }

    return new Promise((resolve) => {
      const timer = waitMs > 0
        ? setTimeout(() => {
            pendingPermissions.delete(sid);
            resolve({ status: 'pending' });
          }, waitMs)
        : null;

      pendingPermissions.set(sid, () => {
        if (timer) clearTimeout(timer);
        pendingPermissions.delete(sid);
        resolve({ status: 'granted' });
      });

      if (waitMs === 0) {
        if (timer) clearTimeout(timer);
        pendingPermissions.delete(sid);
        resolve({ status: 'pending' });
      }
    });
  });

  // ──────────────────────────────────────────────
  // REST: tmux scrollback capture (for history view)
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/scrollback', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });
    // Return cleaned PTY output — strips alternate screen, cursor positioning, and
    // screen clear sequences so the scrollback renders correctly in a read-only xterm.js.
    const data = ptyManager.getCleanScrollback(session.tmux_target);
    if (data === null) return reply.status(404).send({ error: 'No active PTY bridge' });
    return { data };
  });

  fastify.get('/api/sessions/:id/terminal-capture', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });
    try {
      const target = ptyManager.exactTarget(session.tmux_target);
      // -p: print to stdout  -S -10000: go 10000 lines into scrollback history
      // -e: preserve ANSI escape sequences (colors) when ?ansi=1 query param
      const useAnsi = request.query.ansi === '1';
      const args = useAnsi
        ? ['capture-pane', '-p', '-e', '-S', '-10000', '-t', target]
        : ['capture-pane', '-p', '-S', '-10000', '-t', target];
      const text = execFileSync('tmux', args, { encoding: 'utf-8', timeout: 10_000 });
      return { text };
    } catch (err) {
      return reply.status(500).send({ error: `tmux capture failed: ${err.message}` });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Transcript preview (last assistant text)
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/preview', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const stateDir = openCodeStateDir(session);
    if (stateDir) return { text: getOpenCodePreview(stateDir, session.cwd) };
    return { text: sessionPreview(session) };
  });

  // ──────────────────────────────────────────────
  // REST: Structured transcript
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/transcript', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const limit = clampInt(request.query.limit, 100, 1, 1000);
    const before = request.query.before || null;
    // Entries stamped exactly `before` that the caller already shows. Timestamps
    // are not unique, so pagination includes a count at the boundary.
    const skip = clampInt(request.query.skip, 0, 0, 1000);

    if (usesNativeInteractiveHooks(session.cli_type)) {
      const { entries, hasMore, turnComplete } = readNativeTranscript(session, { limit, before, skip });
      const state = nativeCliActivity(session);
      return { entries, hasMore, turnComplete: state === ACTIVITY_UNKNOWN ? turnComplete : state === ACTIVITY_IDLE };
    }
    const stateDir = openCodeStateDir(session);
    if (stateDir) {
      const snapshot = readOpenCodeTranscript(stateDir, session.cwd, { limit, before, skip });
      return {
        entries: snapshot.entries,
        hasMore: snapshot.hasMore,
        turnComplete: snapshot.turnComplete,
        ...(snapshot.contextUsage ? { contextUsage: snapshot.contextUsage } : {}),
      };
    }
    // Transcript may not exist yet (e.g. Codex sessions where discovery is still polling)
    if (!session.transcript) return { entries: [], hasMore: false, turnComplete: true };

    // For JSONL, the cursor is the oldest visible timestamp plus how many
    // entries at that timestamp are visible; those are the newest of the
    // "older" set and are dropped.
    const fileSize = getTranscriptSize(session.transcript);
    const baseBytes = limit * 1024;

    let entries;
    let hasMore;

    if (before) {
      const olderThanCursor = (all) => {
        const older = all.filter(e => e.timestamp && e.timestamp <= before);
        let end = older.length;
        for (let drop = skip; drop > 0 && end > 0 && older[end - 1].timestamp === before; drop--) end--;
        return older.slice(0, end);
      };

      // Progressive read: double the byte window until we find enough older entries
      // or read the entire file. Fixes pagination for long transcripts where a fixed
      // tail window can't reach far enough back.
      let readBytes = baseBytes * 2;
      let allEntries;
      let readFull = false;

      do {
        allEntries = readTranscriptStructured(session.transcript, readBytes);
        readFull = readBytes >= fileSize;
        if (readFull) break;
        if (olderThanCursor(allEntries).length >= limit) break;
        if (readBytes >= MAX_TRANSCRIPT_SCAN) break; // a rollout can be tens of MB
        readBytes = Math.min(readBytes * 2, fileSize);
      } while (true);

      const filtered = olderThanCursor(allEntries);
      entries = filtered.slice(-limit);
      hasMore = !readFull || filtered.length > limit;
    } else {
      // Initial load: read from the tail, widening until there are enough
      // entries. Bytes are a poor proxy for entries in a Codex rollout, where a
      // single tool result can be hundreds of KB: a fixed window returned a
      // couple of tool records and none of the conversation, so re-opening a
      // Codex session showed almost no history.
      let readBytes = baseBytes;
      let allEntries = [];
      let readFull = false;
      do {
        allEntries = readTranscriptStructured(session.transcript, readBytes);
        readFull = readBytes >= fileSize;
        if (readFull || allEntries.length >= limit || readBytes >= MAX_TRANSCRIPT_SCAN) break;
        readBytes = Math.min(readBytes * 2, fileSize);
      } while (true);
      entries = allEntries.slice(-limit);
      hasMore = !readFull || allEntries.length > limit;
    }

    // Lightweight tail check: is the model's last turn complete?
    // Independent of the entries read window, so it works even when
    // end_turn is outside the maxBytes window.
    const turnComplete = isLastTurnComplete(session.transcript);
    const contextUsage = readContextUsage(session.transcript, session.model);

    return { entries, hasMore, turnComplete, contextUsage };
  });

  // ──────────────────────────────────────────────
  // REST: AI summary (DeepSeek, 90s cache)
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/summary', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!config.aiSummaryEnabled || !config.deepseekApiKey || !session.transcript) return { summary: null };

    const cached = summaryCache.get(request.params.id);
    if (cached && Date.now() - cached.generatedAt < 90_000) return { summary: cached.summary };

    try {
      const summary = await generateSummary(session.transcript);
      if (summary) summaryCache.set(request.params.id, { summary, generatedAt: Date.now() });
      return { summary: summary || null };
    } catch (err) {
      fastify.log.warn(`Summary generation failed for ${request.params.id}: ${err.message}`);
      return { summary: null };
    }
  });

  // ──────────────────────────────────────────────
  // REST: Server info (used by frontend for protection logic)
  // ──────────────────────────────────────────────

  // The two auto-compaction defaults are reported so the UI can show what a
  // launch will actually do: codexCompactAt is inherited by a Codex session
  // with no threshold of its own, claudeAutocompact is the window passed to
  // `claude --autocompact` when a launch does not override it.
  fastify.get('/api/info', async () => ({
    serverCwd: __dirname,
    voiceInputGuard: true,
    aiSummaryEnabled: config.aiSummaryEnabled,
    codexCompactAt: config.codexCompactAt,
    claudeAutocompact: config.claudeAutocompact,
    geminiEnabled: !!nativeCliExecutable('gemini'),
    antigravityEnabled: !!nativeCliExecutable('antigravity'),
    localModelEnabled,
    unionAlphaEnabled,
    unionAlphaModel: config.unionAlphaModel,
  }));

  // Plan usage: how much of each window both CLIs have consumed. Codex records
  // this itself; Claude's comes from its own usage endpoint, falling back to the
  // reading the scheduled checks keep (limits-collector.js) and then to the
  // local "limit was hit" record. Read-only, cached in limits.js, and the OAuth
  // token never leaves the server.
  fastify.get('/api/limits', async () => {
    const [claude, codex] = await Promise.all([
      config.claudeLimitsApi
        ? limits.readClaudeLimits().catch(() => ({ source: null, limits: [], local: null, error: 'unavailable' }))
        : Promise.resolve({ source: 'local', limits: [], local: limits.readLocalClaudeLimit(), error: 'disabled (CC_CLAUDE_LIMITS_API=false)' }),
      Promise.resolve().then(() => limits.readCodexLimits()).catch(() => ({ source: null, limits: [], error: 'unavailable' })),
    ]);
    // Keep what was just read, so the Limits view and this one never disagree;
    // and where this reader came back with no percentages, show the kept
    // reading rather than an empty gauge.
    limitsCollector.recordPlanLimits({ claude, codex });
    return {
      claude: limitsCollector.planLimitsFallback('claude', claude),
      codex: limitsCollector.planLimitsFallback('codex', codex),
    };
  });

  fastify.get('/api/stats', async () => db.getStats());

  // ──────────────────────────────────────────────
  // REST: Version check + self-update
  // ──────────────────────────────────────────────

  fastify.get('/api/version', async () => {
    const latest = await fetchLatestVersion();
    return {
      current: LOCAL_VERSION,
      latest: latest || null,
      updateAvailable: latest ? isNewerVersion(LOCAL_VERSION, latest) : false,
    };
  });

  fastify.post('/api/update', async (request, reply) => {
    const updateScript = join(__dirname, 'update.sh');
    if (!existsSync(updateScript)) {
      return reply.status(500).send({ error: 'update.sh not found' });
    }
    execFile('bash', [updateScript], { cwd: __dirname, timeout: 120_000 }, (err) => {
      if (err) console.error('[update] failed:', err.message);
    });
    return { status: 'updating' };
  });

  // Mark dead sessions stopped and run the same end-of-session handling a kill does.
  function reapZombies(opts) {
    const stoppedIds = cleanupZombies(opts);
    for (const id of stoppedIds) {
      const updated = db.getSession(id);
      if (updated) broadcastSessionUpdate(updated);
      handleSessionEnded(id);
    }
    return stoppedIds;
  }

  fastify.post('/api/sessions/cleanup-zombies', async () => ({ cleaned: reapZombies().length }));

  // Sessions whose pane disappeared (exit, Ctrl-C) used to stay 'active'
  // until the next server start.
  const zombieTimer = setInterval(() => {
    try { reapZombies(); } catch (err) { fastify.log.warn({ err }, 'zombie cleanup failed'); }
  }, 60_000);
  zombieTimer.unref();

  // ──────────────────────────────────────────────
  // Cost / token usage
  // ──────────────────────────────────────────────

  // Recompute a session's token buckets and dollar cost from its transcript and
  // persist them. Incremental and idempotent: transcripts are append-only, so
  // Claude usage is summed only over bytes added since last time, and Codex's
  // cumulative total is read from the file tail — a large transcript is never
  // re-read whole, keeping this off the event-loop hot path.
  const bucketTotal = (b) => (b.uncachedInput || 0) + (b.cacheRead || 0) + (b.cacheWrite || 0) + (b.cacheWrite1h || 0) + (b.output || 0);

  // The last-counted-message marker is stored as JSON; rows written before it
  // held a bare message id.
  const parseLast = (v) => {
    if (!v) return null;
    if (typeof v === 'object') return v;
    try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : { id: String(v), output: 0 }; }
    catch { return { id: String(v), output: 0 }; }
  };

  function refreshSessionCost(sessionLike) {
    if (!sessionLike?.session_id) return null;
    const session = db.getSession(sessionLike.session_id) || sessionLike;
    if (!session.transcript || usesNativeInteractiveHooks(session.cli_type)) return null;
    if (session.parent_session_id) return null; // a subagent's cost is in its parent's ledger
    let size;
    try { size = statSync(session.transcript).size; } catch { return null; }
    // A Codex session whose row carries no model still names it in its rollout;
    // without that its tokens would be counted but never priced.
    const sessionModel = (session.model && session.model !== '<synthetic>' ? session.model : null)
      ?? (session.cli_type === 'codex' ? readCodexModel(session.transcript) : null);

    // Usage lines that name no model (older transcript formats) fall back to
    // the model the session registered with, rather than counting as unknown.
    // Returns a fresh map: merging into the caller's bucket objects would
    // double-count when this runs twice on the same input (price, then store).
    const named = (byModel) => {
      if (!byModel.unknown || !sessionModel || sessionModel === 'unknown') return byModel;
      const { unknown, ...rest } = byModel;
      return mergeByModel(mergeByModel({}, rest), { [sessionModel]: unknown });
    };

    // Persist a {model: buckets} map with its cost; returns the payload shape.
    const store = (raw, { costUsd, priced, source, offset, lastId, subState, subSize }) => {
      const byModel = named(raw);
      const totals = sumBuckets(byModel);
      if (totals.totalTokens === 0) return null;
      const dominant = Object.entries(byModel).sort((a, b) => bucketTotal(b[1]) - bucketTotal(a[1]))[0]?.[0] || sessionModel;
      db.updateSessionCost(session.session_id, {
        ...totals, costUsd, priced, model: dominant, byModel, source,
        srcOffset: offset, srcSize: size, srcLastId: lastId ? JSON.stringify(lastId) : null,
        subState: subState ?? (session.cost_sub_state ? JSON.parse(session.cost_sub_state) : null),
        subSize: subSize ?? (session.cost_sub_size || 0),
      });
      return { ...totals, byModel, costUsd, priced, model: dominant, source };
    };

    const stored = session.cost_by_model ? (() => { try { return JSON.parse(session.cost_by_model); } catch { return null; } })() : null;
    // A session's subagents write their own transcripts; their growth counts as
    // a change just like the parent file's.
    const subFiles = session.cli_type === 'codex' ? [] : listSubagentTranscripts(session.transcript);
    const subSize = subFiles.reduce((a, f) => a + f.size, 0);
    const unchanged = session.cost_updated_at && size === (session.cost_src_size || 0) && subSize === (session.cost_sub_size || 0);

    // Claude Code writes its own ledger (a "cost-state" line) when a session
    // ends. It is the tool's own accounting — correct cache-write tier, one
    // figure per model, and it includes the subagent transcripts and the small
    // Haiku side calls that never appear in this file. Always prefer it.
    if (session.cli_type !== 'codex') {
      if (unchanged && session.cost_source === 'ledger' && stored) {
        return { ...sumBuckets(stored), byModel: stored, costUsd: session.cost_usd || 0, priced: !!session.cost_priced, model: session.cost_model, source: 'ledger' };
      }
      const ledger = readClaudeCostState(session.transcript);
      if (ledger) {
        // Keep each model's own figure from the ledger so the by-model view
        // adds up to the same total.
        const byModel = ledger.byModel;
        // "Priced" means we have a dollar figure to show, which for a ledger row
        // is true when the CLI costed every model in it. (Its own
        // hasUnknownModelCost flag can be set while every entry still carries a
        // cost, and flagging those would contradict the figure on screen.)
        const models = Object.values(byModel);
        return store(byModel, {
          costUsd: ledger.costUsd,
          priced: models.length > 0 && models.every(b => typeof b.costUsd === 'number'),
          source: 'ledger',
          offset: size, lastId: parseLast(session.cost_src_last_id),
        });
      }
    }

    // No ledger (a live session, or Codex): reconstruct from usage blocks.
    if (unchanged && stored && bucketTotal(sumBuckets(stored)) > 0) {
      // Nothing appended; only re-price, in case the price table changed.
      const { costUsd, priced } = pricing.costForByModel(named(stored));
      return store(stored, { costUsd, priced, source: 'computed', offset: session.cost_src_offset || 0, lastId: parseLast(session.cost_src_last_id) });
    }

    let byModel, offset, lastId = null, subState;
    if (session.cli_type === 'codex') {
      const r = readCodexUsageAbsolute(session.transcript); // cumulative → absolute from the tail
      if (!r) return null;
      byModel = { [sessionModel || 'unknown']: r.buckets };
      offset = r.size;
    } else {
      // A shrunk file means it was rotated/truncated — restart from zero.
      const from = size < (session.cost_src_offset || 0) ? 0 : (session.cost_src_offset || 0);
      const delta = readClaudeUsageDelta(session.transcript, from, from === 0 ? null : parseLast(session.cost_src_last_id));
      if (!delta) return null;
      const fresh = from === 0;
      byModel = fresh ? {} : mergeByModel({}, stored || {});
      mergeByModel(byModel, delta.byModel);
      offset = delta.offset;
      lastId = delta.last;
      // Add each subagent transcript's new bytes, tracking a read offset per file.
      const prevSub = (!fresh && session.cost_sub_state) ? (() => { try { return JSON.parse(session.cost_sub_state); } catch { return {}; } })() : {};
      subState = {};
      for (const f of subFiles) {
        const prev = prevSub[f.path];
        const subFrom = prev && f.size >= prev.o ? prev.o : 0;
        const d = readClaudeUsageDelta(f.path, subFrom, subFrom === 0 ? null : prev?.l);
        if (!d) continue;
        mergeByModel(byModel, d.byModel);
        subState[f.path] = { o: d.offset, l: d.last };
      }
    }
    const { costUsd, priced } = pricing.costForByModel(named(byModel));
    return store(byModel, { costUsd, priced, source: 'computed', offset, lastId, subState, subSize });
  }
  fastify.decorate('refreshSessionCost', refreshSessionCost);

  function usagePayload(session) {
    const u = refreshSessionCost(session) || {
      uncachedInput: session.cost_uncached_input || 0,
      cacheRead: session.cost_cache_read || 0,
      cacheWrite: session.cost_cache_write || 0,
      cacheWrite1h: session.cost_cache_write_1h || 0,
      output: session.cost_output || 0,
      costUsd: session.cost_usd || 0,
      priced: !!session.cost_priced,
      model: session.cost_model || session.model || null,
      source: session.cost_source || null,
    };
    const total = u.uncachedInput + u.cacheRead + u.cacheWrite + u.cacheWrite1h + u.output;
    return {
      session_id: session.session_id,
      model: u.model,
      cli_type: session.cli_type,
      priced: u.priced,
      costUsd: u.costUsd,
      // 'ledger' = the CLI's own figure, 'computed' = our reconstruction
      source: u.source || null,
      tokens: {
        uncachedInput: u.uncachedInput, cacheRead: u.cacheRead,
        cacheWrite: (u.cacheWrite || 0) + (u.cacheWrite1h || 0), output: u.output, total,
      },
    };
  }

  // Checkpoints compare the existing CLI counters. A rate-table fingerprint
  // prevents a price refresh from being presented as new spending. Missing
  // counters remain unknown rather than becoming a fabricated zero baseline.
  function checkpointUsage(session) {
    const usage = usagePayload(session);
    const current = db.getSession(session.session_id) || session;
    if (!usage.source) return null;
    let models;
    try { models = Object.keys(JSON.parse(current.cost_by_model || '{}')); } catch { models = []; }
    if (models.length === 0 && usage.model) models = [usage.model];
    const priceIdentity = models.sort().map(model => [model, pricing.priceForModel(model)]);
    return {
      ...usage,
      pricing_key: usage.source === 'ledger' ? 'cli-ledger' : crypto.createHash('sha256').update(JSON.stringify(priceIdentity)).digest('hex'),
    };
  }

  fastify.get('/api/sessions/:id/usage', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    return usagePayload(session);
  });

  // Aggregate cost/token view. ?days=N (default 30, 0 = all time).
  fastify.get('/api/usage', async (request) => {
    const days = clampInt(request.query.days, 30, 0, 3650);
    // created_at is 'YYYY-MM-DD HH:MM:SS' (UTC), so compare against a full
    // timestamp — a date-only bound would include the whole of the Nth day back
    // and make ?days=1 cover up to 48 hours.
    const sinceIso = days === 0 ? '1970-01-01 00:00:00'
      : new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    // Price any session not costed yet so it appears in the totals right away
    // (the periodic sweep would otherwise be the first to reach it), yielding
    // between files so a first-open of many large transcripts never blocks.
    await priceSessionsSpread(db.getUnpricedSessionsWithTranscript());
    const totals = db.getUsageTotals(sinceIso);
    const grandTokens = totals.uncachedInput + totals.cacheRead + totals.cacheWrite + totals.cacheWrite1h + totals.output;
    return {
      days,
      pricing: pricing.pricingMeta(),
      totals: {
        costUsd: totals.costUsd,
        tokens: {
          uncachedInput: totals.uncachedInput, cacheRead: totals.cacheRead,
          cacheWrite: totals.cacheWrite + totals.cacheWrite1h, output: totals.output, total: grandTokens,
        },
        unpricedSessions: totals.unpricedSessions || 0,
      },
      byDay: db.getUsageByDay(sinceIso),
      byModel: aggregateByModel(db.getUsageRowsForModels(sinceIso)),
      topSessions: db.getTopSessionsByCost(sinceIso, 15),
    };
  });

  // Roll the per-session {model: buckets} maps up into one row per model. A
  // session that used several models contributes to each of them, which a SQL
  // GROUP BY on a single model column could not express.
  function aggregateByModel(rows) {
    const acc = new Map();
    for (const r of rows) {
      let byModel = null;
      if (r.byModel) { try { byModel = JSON.parse(r.byModel); } catch { /* fall through */ } }
      if (!byModel) {
        // Rows priced before the per-model breakdown existed.
        byModel = { [r.cost_model || r.model || 'unknown']: {
          uncachedInput: r.uncachedInput, cacheRead: r.cacheRead,
          cacheWrite: r.cacheWrite, cacheWrite1h: r.cacheWrite1h, output: r.output,
        } };
      }
      for (const [model, b] of Object.entries(byModel)) {
        const cur = acc.get(model) || { model, cli_type: r.cli_type, sessions: 0, costUsd: 0, tokens: 0, priced: true };
        // A ledger row carries the CLI's own per-model figure; only reconstruct
        // a price when it does not.
        const fromLedger = typeof b.costUsd === 'number';
        const { costUsd, priced } = fromLedger ? { costUsd: b.costUsd, priced: true } : pricing.costFor(b, model);
        cur.sessions += 1;
        cur.costUsd += costUsd;
        cur.tokens += bucketTotal(b);
        if (!priced) cur.priced = false;
        acc.set(model, cur);
      }
    }
    return [...acc.values()].sort((a, b) => b.costUsd - a.costUsd);
  }

  // Manual pricing refresh (the table also refreshes on startup and daily).
  // Clearing cost_updated_at makes the next aggregate cost every session again;
  // without it a price change would never reach historical rows.
  fastify.post('/api/usage/refresh-pricing', async () => {
    const changed = await pricing.refreshPricing({ force: true });
    if (changed) db.clearCostTimestamps();
    return { refreshed: changed, pricing: pricing.pricingMeta() };
  });

  // Price a list of sessions one at a time, yielding to the event loop between
  // each so no single tick reads many transcripts. The incremental reader makes
  // each step cheap after the first pass (only appended bytes are parsed).
  async function priceSessionsSpread(rows) {
    for (const s of rows) {
      try { refreshSessionCost(s); } catch { /* transcript read failed */ }
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  // One catch-up pass shortly after boot (historical rows priced under the old
  // crude estimate, or never priced, get real numbers), then periodically for
  // active sessions. Stopped sessions are frozen — their transcript may rotate.
  const costBackfillTimer = setTimeout(() => {
    priceSessionsSpread(db.getSessionsWithTranscript().filter(s => s.status !== 'stopped' || !s.cost_updated_at))
      .catch(err => fastify.log.warn({ err }, 'cost backfill failed'));
  }, 8_000);
  costBackfillTimer.unref();
  const costSweepTimer = setInterval(() => {
    priceSessionsSpread(db.getSessionsWithTranscript().filter(s => s.status !== 'stopped'))
      .catch(err => fastify.log.warn({ err }, 'cost sweep failed'));
  }, 120_000);
  costSweepTimer.unref();

  // Refresh the price table on startup (if stale) and once a day.
  pricing.maybeRefreshOnStartup();
  const pricingTimer = setInterval(() => {
    pricing.refreshPricing().catch(() => {});
  }, 24 * 60 * 60 * 1000);
  pricingTimer.unref();

  // ──────────────────────────────────────────────
  // REST: File edits per session
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/files', async (request) => {
    const files = db.getFilesBySession(request.params.id);
    return { files };
  });

  // Subagents running inside a session, and what each is working on.
  //
  // A subagent has no card of its own (it is work inside a session, not a
  // session), so without this the parent's chat gives no sign that three agents
  // are off doing things on its behalf — the only trace is a task-notification
  // once each one finishes. Only the running ones are reported: the finished
  // ones already appear in the parent's transcript with their summary.
  //
  // Claude tasks come from each child's own file under the parent's transcript
  // tree. Native Codex tasks and liveness come from its indexed thread graph and
  // latest turn receipt; no synthetic Control Center child rows are created.
  fastify.get('/api/sessions/:id/subagents', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const snapshot = subagentTracker.snapshot(session);
    if (snapshot.subagents.length === 0 && snapshot.stalled === 0) return { subagents: [] };
    return { subagents: snapshot.subagents, stalled: snapshot.stalled };
  });

  // ──────────────────────────────────────────────
  // REST: Snapshot diff & revert
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/snapshot-diff', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.snapshot_hash || !session.cwd) return reply.status(404).send({ error: 'No snapshot available' });
    try {
      return await snapshots.diff(session.cwd, session.snapshot_hash);
    } catch (err) {
      return reply.status(500).send({ error: `Snapshot diff failed: ${err.message}` });
    }
  });

  fastify.post('/api/sessions/:id/revert', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (session.status !== 'stopped') return reply.status(400).send({ error: 'Session must be stopped before reverting' });
    if (!session.snapshot_hash) return reply.status(400).send({ error: 'No snapshot available' });
    if (!snapshots.isSnapshottable(session.cwd, presetCwds())) {
      return reply.status(400).send({ error: 'This directory cannot be reverted' });
    }
    // Reverting rewrites files on disk: refuse while another live session works
    // in the same directory tree, or its in-progress edits would be destroyed.
    const dir = session.cwd.replace(/\/+$/, '');
    const inTree = (p) => p === dir || p.startsWith(dir + '/') || dir.startsWith(p + '/');
    const other = db.getActiveSessions().find(s => s.session_id !== session.session_id && s.cwd && inTree(s.cwd.replace(/\/+$/, '')));
    if (other) {
      return reply.status(409).send({ error: `Another live session (${other.label || other.session_id.slice(0, 8)}) is working in this directory` });
    }
    try {
      const files = await snapshots.restore(session.cwd, session.snapshot_hash);
      return { reverted: true, files };
    } catch (err) {
      return reply.status(500).send({ error: `Revert failed: ${err.message}` });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Events
  // ──────────────────────────────────────────────

  fastify.get('/api/sessions/:id/events', async (request) => {
    const limit = clampInt(request.query.limit, 50, 1, 1000);
    const offset = clampInt(request.query.offset, 0, 0, 100_000);
    return db.getSessionEvents(request.params.id, limit, offset);
  });

  fastify.get('/api/events', async (request) => {
    const limit = clampInt(request.query.limit, 100, 1, 1000);
    return db.getRecentEvents(limit);
  });

  // ──────────────────────────────────────────────
  // REST: tmux discovery
  // ──────────────────────────────────────────────

  fastify.get('/api/tmux-sessions', async () => ptyManager.listTmuxSessions() || []);

  // ──────────────────────────────────────────────
  // REST: Project presets (machine-local, stored in data/projects.json)
  // ──────────────────────────────────────────────

  fastify.get('/api/projects', async () => readProjects());

  fastify.put('/api/projects', async (request, reply) => {
    const projects = request.body;
    if (!Array.isArray(projects)) return reply.status(400).send({ error: 'Expected array' });
    for (const p of projects) {
      if (!p.name || typeof p.name !== 'string' || !p.cwd || typeof p.cwd !== 'string') {
        return reply.status(400).send({ error: 'Each project needs name and cwd' });
      }
    }
    writeFileSync(PROJECTS_PATH, JSON.stringify(projects, null, 2) + '\n');
    return projects;
  });

  // ──────────────────────────────────────────────
  // REST: Project Pulse (backward-compat — delegates to new system)
  // ──────────────────────────────────────────────

  fastify.get('/api/projects/:name/pulse', async (request) => {
    return pulse.generatePulse(request.params.name);
  });

  fastify.put('/api/projects/:name/pulse/notes', async (request, reply) => {
    const { notes } = request.body || {};
    if (notes !== undefined && typeof notes !== 'string') {
      return reply.status(400).send({ error: 'notes must be a string' });
    }
    pulse.setUserNotes(request.params.name, notes || '');
    return { ok: true };
  });

  fastify.get('/api/projects/:name/pulse/prompt', async (request) => {
    return { text: pulse.getPulseForPrompt(request.params.name) };
  });

  // ──────────────────────────────────────────────
  // REST: Pulse CRUD (new system)
  // ──────────────────────────────────────────────

  fastify.get('/api/projects/:name/pulses', async (request) => {
    // Ensure main pulse exists
    pulse.getOrCreateMainPulse(request.params.name);
    return { pulses: db.getPulsesByProject(request.params.name) };
  });

  fastify.post('/api/projects/:name/pulses', async (request, reply) => {
    const { name, description } = request.body || {};
    if (!name || typeof name !== 'string' || name.length > 128) {
      return reply.status(400).send({ error: 'name is required (max 128 chars)' });
    }
    const id = `pulse-${crypto.randomUUID()}`;
    db.insertPulse({ id, project: request.params.name, name: name.trim(), description: (description || '').trim(), is_main: 0 });
    const created = db.getPulse(id);
    return reply.status(201).send(created);
  });

  fastify.patch('/api/pulses/:id', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    const { name, description } = request.body || {};
    db.updatePulse(request.params.id, {
      name: name !== undefined ? name.trim() : undefined,
      description: description !== undefined ? description.trim() : undefined,
    });
    broadcastPulseUpdate(request.params.id);
    return db.getPulse(request.params.id);
  });

  fastify.delete('/api/pulses/:id', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    if (existing.is_main) return reply.status(400).send({ error: 'Cannot delete main pulse' });
    db.deletePulse(request.params.id);
    return reply.status(204).send();
  });

  // Pulse entries
  fastify.get('/api/pulses/:id/entries', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    const limit = clampInt(request.query.limit, 50, 1, 500);
    const before = request.query.before || null;
    return { entries: db.getPulseEntries(request.params.id, { limit, before }) };
  });

  fastify.post('/api/pulses/:id/entries', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    const { session_id, entry_type, content } = request.body || {};
    if (!content || typeof content !== 'string') {
      return reply.status(400).send({ error: 'content is required' });
    }
    const entry = db.insertPulseEntry({
      pulse_id: request.params.id,
      session_id: session_id || null,
      entry_type: entry_type || 'user_note',
      content: content.trim(),
    });
    broadcastPulseEntry(request.params.id, entry);
    return reply.status(201).send(entry);
  });

  fastify.delete('/api/pulses/:id/entries/:entryId', async (request, reply) => {
    const entryId = parseInt(request.params.entryId, 10);
    if (isNaN(entryId)) return reply.status(400).send({ error: 'Invalid entry id' });
    db.deletePulseEntry(entryId);
    return reply.status(204).send();
  });

  // Dream cycle (Phase 6)
  fastify.post('/api/pulses/:id/dream', async (request, reply) => {
    const pulseRow = db.getPulse(request.params.id);
    if (!pulseRow) return reply.status(404).send({ error: 'Pulse not found' });

    // Gather all entries, separate old (>2h) from recent
    const allEntries = db.getPulseEntriesAsc(request.params.id);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const oldEntries = allEntries.filter(e => e.created_at < twoHoursAgo && e.entry_type !== 'compaction');
    const recentEntries = allEntries.filter(e => e.created_at >= twoHoursAgo);

    if (oldEntries.length < 3) {
      return { dreamed: false, reason: 'Not enough old entries to consolidate' };
    }

    // Gather uncaptured session transcripts
    const lastDreamTs = db.default.prepare("SELECT value FROM stats WHERE key = @key").get({ key: `dream:${request.params.id}:last_run` })?.value || '1970-01-01';
    let transcriptExcerpts = '';
    try {
      const unbriefedSessions = db.default.prepare(
        `SELECT s.* FROM sessions s WHERE s.project = @project AND s.status = 'stopped'
         AND s.updated_at > @since AND (SELECT COUNT(*) FROM events WHERE session_id = s.session_id) > 3
         AND s.session_id NOT IN (SELECT pe.session_id FROM pulse_entries pe WHERE pe.pulse_id = @pulse_id AND pe.entry_type = 'briefing' AND pe.session_id IS NOT NULL)`
      ).all({ project: pulseRow.project, since: lastDreamTs, pulse_id: request.params.id });

      for (const sess of unbriefedSessions.slice(0, 5)) {
        if (!sess.transcript) continue;
        const structured = readTranscriptStructured(sess.transcript, 16384);
        const assistantMsgs = structured.filter(e => e.type === 'assistant').slice(-5);
        if (assistantMsgs.length > 0) {
          const label = sess.label || sess.session_id.slice(0, 8);
          transcriptExcerpts += `\n--- Session "${label}" (unbriefed) ---\n`;
          for (const m of assistantMsgs) {
            transcriptExcerpts += m.content.slice(0, 500) + '\n';
          }
        }
      }
    } catch (err) {
      fastify.log.warn('[dream] transcript mining failed:', err.message);
    }

    // Staleness check
    const filePaths = new Set();
    for (const e of allEntries) {
      const matches = e.content.match(/(?:^|\s)((?:\/|\.\/|~\/)[^\s,]+)/gm);
      if (matches) matches.forEach(m => filePaths.add(m.trim()));
    }
    const staleFiles = [];
    for (const fp of filePaths) {
      if (!existsSync(fp)) staleFiles.push(fp);
    }

    // Build dream prompt
    const dreamPrompt = `You are performing a dream cycle — a reflective consolidation of this project's shared knowledge base. Synthesize what was learned recently into durable, well-organized knowledge so that future sessions can orient quickly.

## OLD ENTRIES (to consolidate):
${oldEntries.map(e => `[${e.entry_type}] ${e.session_label || 'System'}: ${e.content}`).join('\n')}

## RECENT ENTRIES (keep as-is, but check for contradictions with old):
${recentEntries.map(e => `[${e.entry_type}] ${e.session_label || 'System'}: ${e.content}`).join('\n')}

${transcriptExcerpts ? `## UNCAPTURED SESSION ACTIVITY (extract if valuable):\n${transcriptExcerpts}` : ''}

${staleFiles.length > 0 ? `## STALE FILE REFERENCES (these files no longer exist on disk):\n${staleFiles.join('\n')}` : ''}

Tasks:
1. Merge and summarize the old entries into a concise knowledge document
2. If any old entries contradict newer ones, resolve in favor of newer information
3. Extract any valuable patterns or decisions from uncaptured session excerpts
4. Remove or update any references to stale file paths
5. Output a single consolidated summary as markdown (500 words max)`;

    // Try to spawn headless Claude Code for the dream
    try {
      const proc = spawn('claude', ['-p', '-', '--output-format', 'json', '--max-turns', '1'], {
        env: { ...process.env, DISABLE_HOOKS: '1' },
      });

      const killTimer = setTimeout(() => { proc.kill(); }, 180_000);

      proc.stdin.write(dreamPrompt);
      proc.stdin.end();

      let stdout = '';
      proc.stdout.on('data', (chunk) => { stdout += chunk; });

      proc.on('close', (code) => {
        clearTimeout(killTimer);
        let summary = '';
        try {
          const result = JSON.parse(stdout);
          summary = result.result || result.content || stdout;
        } catch {
          // If not JSON, use raw output
          summary = stdout.trim();
        }

        if (summary && summary.length > 20) {
          // Atomic: store compaction entry + delete old entries
          const oldIds = oldEntries.map(e => e.id);
          db.transaction(() => {
            db.insertPulseEntry({
              pulse_id: request.params.id,
              session_id: null,
              entry_type: 'compaction',
              content: summary.slice(0, 10000),
            });
            if (oldIds.length > 0) {
              db.deletePulseEntriesByIds(oldIds);
            }
          })();
          db.setStat(`dream:${request.params.id}:last_run`, new Date().toISOString());
          broadcastPulseEntry(request.params.id, { session_id: null, entry_type: 'compaction' });
          console.log(`[dream] Consolidated ${oldEntries.length} old entries into 1 compaction entry for pulse ${request.params.id}`);
        } else {
          console.log(`[dream] Claude returned insufficient output (${summary.length} chars), skipping`);
        }
      });

      return { dreaming: true, oldEntries: oldEntries.length, recentEntries: recentEntries.length };
    } catch (err) {
      // Claude CLI not available — do a simple fallback consolidation
      fastify.log.warn('[dream] Claude CLI not available, using simple consolidation:', err.message);
      const simpleSummary = oldEntries.map(e => `- [${e.entry_type}] ${e.content.slice(0, 200)}`).join('\n');
      const oldIds = oldEntries.map(e => e.id);
      db.transaction(() => {
        db.insertPulseEntry({
          pulse_id: request.params.id,
          session_id: null,
          entry_type: 'compaction',
          content: `## Consolidated Knowledge\n${simpleSummary}`,
        });
        if (oldIds.length > 0) {
          db.deletePulseEntriesByIds(oldIds);
        }
      })();
      db.setStat(`dream:${request.params.id}:last_run`, new Date().toISOString());
      broadcastPulseEntry(request.params.id, { session_id: null, entry_type: 'compaction' });
      return { dreamed: true, fallback: true, oldEntries: oldEntries.length };
    }
  });

  // Pulse members
  fastify.get('/api/pulses/:id/members', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    return { members: db.getPulseMembers(request.params.id) };
  });

  fastify.post('/api/pulses/:id/members', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    const { session_id } = request.body || {};
    if (!session_id) return reply.status(400).send({ error: 'session_id is required' });
    db.addPulseMember(request.params.id, session_id);
    return reply.status(201).send({ ok: true });
  });

  fastify.delete('/api/pulses/:id/members/:sessionId', async (request, reply) => {
    db.removePulseMember(request.params.id, request.params.sessionId);
    return reply.status(204).send();
  });

  // Session pulse operations
  fastify.post('/api/sessions/:id/brief', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });

    const { pulse_id } = request.body || {};
    // Determine target pulse — use provided pulse_id or fallback to main pulse
    let targetPulseId = pulse_id;
    if (!targetPulseId && session.project) {
      const mainPulse = pulse.getOrCreateMainPulse(session.project);
      targetPulseId = mainPulse?.id;
    }
    if (!targetPulseId) return reply.status(400).send({ error: 'No target pulse' });

    // Check idle: transcript-based or last_idle_signal
    const idle = isLastTurnComplete(session.transcript) ||
      (session.last_idle_signal && (Date.now() - new Date(session.last_idle_signal).getTime()) < 60_000);
    if (!idle) return reply.status(409).send({ error: 'Session is not idle — try again when the agent is waiting for input' });

    // Send briefing prompt via tmux
    const briefPrompt = `Summarize your work for the shared project knowledge base. Include:
- What you changed and why
- Key decisions or trade-offs you made
- Anything the next person working here should know
- Open questions or blockers
Be concise — 200 words max. This will be read by other agents.`;

    try {
      const target = ptyManager.exactTarget(session.tmux_target);
      const buf = `cc-brief-${Date.now()}`;
      execFileSync('tmux', ['load-buffer', '-b', buf, '-'], { input: briefPrompt, timeout: 10_000 });
      execFileSync('tmux', ['paste-buffer', '-t', target, '-b', buf, '-d'], { timeout: 10_000 });
      execFileSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10_000 });

      const promptSentAt = Date.now();

      // Poll transcript for response (async, fire-and-forget from the HTTP response)
      (async () => {
        const maxWait = 120_000;
        const pollInterval = 3_000;
        const startTime = Date.now();

        while (Date.now() - startTime < maxWait) {
          await new Promise(r => setTimeout(r, pollInterval));
          const entries = readTranscriptStructured(session.transcript, 32768);
          // Find first assistant entry after our prompt timestamp
          for (let i = entries.length - 1; i >= 0; i--) {
            const e = entries[i];
            if (e.type === 'assistant' && e.timestamp) {
              const entryTime = new Date(e.timestamp).getTime();
              if (entryTime > promptSentAt && e.stop_reason && e.stop_reason !== 'tool_use') {
                // Found the briefing response
                if (e.content && e.content.trim().length > 10) {
                  db.insertPulseEntry({
                    pulse_id: targetPulseId,
                    session_id: session.session_id,
                    entry_type: 'briefing',
                    content: e.content.trim().slice(0, 5000),
                  });
                  broadcastPulseEntry(targetPulseId, {
                    session_id: session.session_id,
                    entry_type: 'briefing',
                    content: e.content.trim().slice(0, 200) + '...',
                  });
                }
                return;
              }
            }
          }
        }
        fastify.log.warn(`[brief] Timeout waiting for briefing response from session ${request.params.id}`);
      })().catch(err => fastify.log.error('[brief]', err));

      return { ok: true, message: 'Briefing prompt sent — response will be captured automatically' };
    } catch (err) {
      return reply.status(500).send({ error: err.message });
    }
  });

  fastify.post('/api/sessions/:id/sync-pulse', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    if (!session.tmux_target) return reply.status(400).send({ error: 'No tmux target linked' });
    if (session.status === 'stopped') return reply.status(400).send({ error: 'Session is stopped' });
    // Assemble pulse context for this session's subscriptions and inject into tmux
    const context = pulse.assembleSessionPulseContext(request.params.id);
    if (!context.trim()) return { synced: false, reason: 'No pulse content' };
    try {
      const target = ptyManager.exactTarget(session.tmux_target);
      const text = `[Pulse sync — auto-injected by Control Center]\n${context}\n[End pulse sync]`;
      const buf = `cc-pulse-${Date.now()}`;
      execFileSync('tmux', ['load-buffer', '-b', buf, '-'], { input: text, timeout: 10_000 });
      execFileSync('tmux', ['paste-buffer', '-t', target, '-b', buf, '-d'], { timeout: 10_000 });
      execFileSync('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10_000 });
      return { synced: true };
    } catch (err) {
      return reply.status(500).send({ error: err.message });
    }
  });

  fastify.get('/api/pulses/:id/content', async (request, reply) => {
    const existing = db.getPulse(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Pulse not found' });
    const content = pulse.assemblePulseContent(request.params.id);
    return { content };
  });

  fastify.get('/api/sessions/:id/pulse-context', async (request, reply) => {
    const session = db.getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const context = pulse.assembleSessionPulseContext(request.params.id);
    return { context };
  });

  // ──────────────────────────────────────────────
  // REST: Agent Team Orchestration (Phase 8)
  // ──────────────────────────────────────────────

  fastify.get('/api/team-templates', async () => db.getTeamTemplates());

  fastify.post('/api/team-templates', async (request, reply) => {
    const { name, description, roles, coordinator_prompt, project } = request.body || {};
    if (!name || typeof name !== 'string' || name.length > 128) {
      return reply.status(400).send({ error: 'name is required (max 128 chars)' });
    }
    const id = `tt-${crypto.randomUUID()}`;
    db.insertTeamTemplate({
      id,
      name: name.trim(),
      description: (description || '').trim(),
      roles: typeof roles === 'string' ? roles : JSON.stringify(roles || []),
      coordinator_prompt: (coordinator_prompt || '').trim(),
      project: (project || '').trim(),
    });
    return reply.status(201).send(db.getTeamTemplate(id));
  });

  fastify.put('/api/team-templates/:id', async (request, reply) => {
    const existing = db.getTeamTemplate(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Team template not found' });
    const { name, description, roles, coordinator_prompt, project } = request.body || {};
    db.updateTeamTemplate(request.params.id, {
      name: name !== undefined ? name.trim() : undefined,
      description: description !== undefined ? description.trim() : undefined,
      roles: roles !== undefined ? (typeof roles === 'string' ? roles : JSON.stringify(roles)) : undefined,
      coordinator_prompt: coordinator_prompt !== undefined ? coordinator_prompt.trim() : undefined,
      project: project !== undefined ? project.trim() : undefined,
    });
    return db.getTeamTemplate(request.params.id);
  });

  fastify.delete('/api/team-templates/:id', async (request, reply) => {
    const existing = db.getTeamTemplate(request.params.id);
    if (!existing) return reply.status(404).send({ error: 'Team template not found' });
    // Prevent deletion if active team instances reference it
    const instanceCount = db.getTeamInstancesByTemplate(request.params.id);
    if (instanceCount > 0) {
      return reply.status(400).send({ error: 'Cannot delete template with active team instances' });
    }
    db.deleteTeamTemplate(request.params.id);
    return reply.status(204).send();
  });

  fastify.post('/api/team-templates/:id/launch', async (request, reply) => {
    const template = db.getTeamTemplate(request.params.id);
    if (!template) return reply.status(404).send({ error: 'Team template not found' });
    const { objective, project: projectOverride } = request.body || {};
    const teamProject = projectOverride || template.project;
    if (!teamProject) return reply.status(400).send({ error: 'Project must be specified (template or request body)' });

    // Create team instance
    const instanceId = `team-${crypto.randomUUID()}`;
    db.insertTeamInstance({
      id: instanceId,
      template_id: template.id,
      project: teamProject,
      lead_session_id: null, // will be set when first session starts
      objective: objective || template.description || '',
    });

    return reply.status(201).send({ id: instanceId, template_id: template.id, project: teamProject, status: 'pending' });
  });

  fastify.get('/api/teams', async (request) => {
    const { project } = request.query || {};
    return { teams: db.getTeamInstances(project) };
  });

  fastify.get('/api/teams/:id', async (request, reply) => {
    const team = db.getTeamInstance(request.params.id);
    if (!team) return reply.status(404).send({ error: 'Team instance not found' });
    return team;
  });

  fastify.post('/api/teams/:id/stop', async (request, reply) => {
    const team = db.getTeamInstance(request.params.id);
    if (!team) return reply.status(404).send({ error: 'Team instance not found' });
    db.updateTeamInstance(request.params.id, { status: 'failed', completed_at: new Date().toISOString() });
    return { ok: true };
  });

  // ──────────────────────────────────────────────
  // REST: Session templates (stored in data/templates.json)
  // ──────────────────────────────────────────────

  fastify.get('/api/templates', async () => readTemplates());

  fastify.post('/api/templates', async (request, reply) => {
    const { name, label, cwd, project, autoApprove, prompt } = request.body || {};
    if (!name || typeof name !== 'string' || name.length > 128) {
      return reply.status(400).send({ error: 'name is required (max 128 chars)' });
    }
    const templates = readTemplates();
    const t = {
      id: Date.now().toString(36),
      name: name.trim(),
      label: (label || '').trim(),
      cwd: (cwd || '').trim(),
      project: (project || '').trim(),
      autoApprove: autoApprove || 'full',
      prompt: (prompt || '').trim(),
    };
    templates.push(t);
    writeTemplates(templates);
    return reply.status(201).send(t);
  });

  fastify.put('/api/templates/:id', async (request, reply) => {
    const { name, label, cwd, project, autoApprove, prompt } = request.body || {};
    const templates = readTemplates();
    const idx = templates.findIndex(t => t.id === request.params.id);
    if (idx === -1) return reply.status(404).send({ error: 'Template not found' });
    if (name !== undefined) templates[idx].name = name.trim();
    if (label !== undefined) templates[idx].label = label.trim();
    if (cwd !== undefined) templates[idx].cwd = cwd.trim();
    if (project !== undefined) templates[idx].project = project.trim();
    if (autoApprove !== undefined) templates[idx].autoApprove = autoApprove;
    if (prompt !== undefined) templates[idx].prompt = prompt.trim();
    writeTemplates(templates);
    return templates[idx];
  });

  fastify.delete('/api/templates/:id', async (request, reply) => {
    const templates = readTemplates();
    const idx = templates.findIndex(t => t.id === request.params.id);
    if (idx === -1) return reply.status(404).send({ error: 'Template not found' });
    templates.splice(idx, 1);
    writeTemplates(templates);
    return reply.status(204).send();
  });

  // ──────────────────────────────────────────────
  // REST: Todos
  // ──────────────────────────────────────────────

  fastify.get('/api/todos', async (request, reply) => {
    const { project } = request.query || {};
    if (!project) return reply.status(400).send({ error: 'project query parameter is required' });
    return { todos: db.getTodosByProject(project) };
  });

  fastify.post('/api/todos', async (request, reply) => {
    const { project, title, details, priority } = request.body || {};
    if (!project || typeof project !== 'string') return reply.status(400).send({ error: 'project is required' });
    if (!title || typeof title !== 'string') return reply.status(400).send({ error: 'title is required' });
    const todo = db.insertTodo(project, title, details, priority);
    return reply.status(201).send(todo);
  });

  fastify.patch('/api/todos/:id', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (isNaN(id)) return reply.status(400).send({ error: 'Invalid todo id' });
    const existing = db.getTodoById(id);
    if (!existing) return reply.status(404).send({ error: 'Todo not found' });
    const { title, details, status, priority } = request.body || {};
    db.updateTodo(id, { title, details, status, priority });
    return { ok: true };
  });

  fastify.delete('/api/todos/:id', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (isNaN(id)) return reply.status(400).send({ error: 'Invalid todo id' });
    const existing = db.getTodoById(id);
    if (!existing) return reply.status(404).send({ error: 'Todo not found' });
    db.deleteTodo(id);
    return { ok: true };
  });

  fastify.post('/api/todos/decompose', async (request, reply) => {
    const { project, goal } = request.body || {};
    if (!project || !goal) return reply.status(400).send({ error: 'project and goal required' });
    if (!config.anthropicApiKey) return reply.status(503).send({ error: 'Anthropic API key not configured' });

    const pulseContext = pulse.assembleProjectPulseContext(project);

    const systemPrompt = 'You are a software project planner. Break down the user\'s goal into 3-8 concrete, independently-executable coding tasks. Return ONLY a JSON array with no other text. Each element must have: "title" (short, under 80 chars), "details" (1-3 sentences of implementation guidance), and "priority" (integer, 0 = first task). Tasks should be scoped so one AI coding agent session can complete each. Be specific about files and functions when possible.';

    const userContent = pulseContext
      ? `Project context:\n${pulseContext}\n\nGoal: ${goal}`
      : `Goal: ${goal}`;

    try {
      const result = await callClaude(systemPrompt, userContent, 1500);
      if (!result) return reply.status(500).send({ error: 'No response from Claude' });

      // Extract JSON array from response (Claude might wrap it in markdown code blocks)
      const jsonStr = result.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
      const tasks = JSON.parse(jsonStr);

      if (!Array.isArray(tasks)) return reply.status(500).send({ error: 'Invalid response format' });

      // Validate and sanitize each task
      const validated = tasks.map((t, i) => ({
        title: String(t.title || '').slice(0, 200),
        details: String(t.details || ''),
        priority: typeof t.priority === 'number' ? t.priority : i,
      })).filter(t => t.title);

      return { tasks: validated };
    } catch (err) {
      fastify.log.warn({ err }, 'Task decomposition failed');
      return reply.status(500).send({ error: err.message });
    }
  });

  fastify.post('/api/todos/:id/launch', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (isNaN(id)) return reply.status(400).send({ error: 'Invalid todo id' });
    const todo = db.getTodoById(id);
    if (!todo) return reply.status(404).send({ error: 'Todo not found' });

    // Resolve project CWD
    const projects = readProjects();
    const preset = projects.find(p => p.name === todo.project);
    let cwd = preset?.cwd;
    if (!cwd) {
      const sessions = db.getSessionsByProject(todo.project);
      cwd = sessions?.[0]?.cwd;
    }
    if (!cwd) {
      return reply.status(400).send({ error: 'Cannot determine CWD for project. Add it to project presets.' });
    }

    // Build launch prompt
    let initialPrompt = `You are a skilled software engineer working on the "${todo.project}" project.
You have been assigned a specific task to complete.

Before writing any code:
1. Read the project's CLAUDE.md file to understand conventions, architecture, and rules.
2. Read .control-center/pulse.md if it exists for awareness of other active sessions.
3. Identify and read the files most relevant to this task.
4. Formulate a clear, concise implementation plan.
5. Present your plan and wait for approval before proceeding.

After receiving approval, implement the changes methodically:
- Make the minimal changes needed to accomplish the task.
- Run existing tests if applicable (check CLAUDE.md for test commands).
- Do not modify files unrelated to the task.

## Task: ${todo.title}
${todo.details || ''}

Begin by reading CLAUDE.md and the relevant source files, then present your implementation plan.`;

    // Inject pulse context if available
    const pulseText = pulse.assembleProjectPulseContext(todo.project);
    if (pulseText.trim()) {
      initialPrompt = `[Project context — auto-generated by Control Center]\n${pulseText}\n[End project context]\n\n${initialPrompt}`;
    }

    try {
      const tmuxTarget = ptyManager.createTmuxSession({
        label: todo.title,
        cwd,
        initialPrompt,
        reservedNames: db.getReservedTmuxTargets(),
      });

      // Start headless PTY capture immediately
      setTimeout(() => ptyManager.startCapture(tmuxTarget), 1000);

      // Mark todo as in_progress immediately so the UI updates right away
      // (linkTodoSession will re-set this when SessionStart arrives — idempotent)
      db.updateTodo(todo.id, { status: 'in_progress' });

      pendingLabels.set(tmuxTarget, {
        label: todo.title,
        project: todo.project,
        autoApproveDbVal: 1,
        todoId: todo.id,
        initialPrompt: initialPrompt || undefined,
        cwd,
        createdAt: Date.now(),
      });

      return { success: true, tmux_target: tmuxTarget, todo_id: todo.id };
    } catch (err) {
      return reply.status(500).send({ error: `Failed to launch session: ${err.message}` });
    }
  });

  // ──────────────────────────────────────────────
  // REST: Web Push subscriptions
  // ──────────────────────────────────────────────

  fastify.get('/api/push/vapid-public-key', async () => ({
    publicKey: config.vapidPublicKey,
    enabled: config.pushEnabled,
  }));

  fastify.post('/api/push/subscribe', async (request, reply) => {
    if (!config.pushEnabled) return reply.status(503).send({ error: 'Push not configured' });
    const { endpoint, keys } = request.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return reply.status(400).send({ error: 'Invalid subscription object' });
    }
    db.upsertPushSubscription({ endpoint, p256dh: keys.p256dh, auth: keys.auth });
    return reply.status(201).send({ ok: true });
  });

  fastify.delete('/api/push/unsubscribe', async (request, reply) => {
    const { endpoint } = request.body || {};
    if (!endpoint) return reply.status(400).send({ error: 'Missing endpoint' });
    db.deletePushSubscription(endpoint);
    return reply.status(204).send();
  });

  // A pending launch is dropped when its pane goes away — the launch really is
  // not coming then — or when it is old enough that its prompt would surprise
  // rather than serve. Time alone is not the signal; see PENDING_LAUNCH_BACKSTOP_MS.
  function sweepPendingLaunches() {
    if (pendingLabels.size === 0) return new Map();
    const now = Date.now();
    let live;
    try {
      live = new Set(launcher.listTmuxSessions().map(t => t.name));
    } catch {
      return new Map(); // tmux unreadable this tick: keep what we have rather than lose it
    }
    const stalled = new Map();
    for (const [target, entry] of pendingLabels) {
      const { keep, stalled: isStalled } = pendingLaunchState({
        createdAt: entry.createdAt,
        now,
        paneAlive: live.has(target),
        // These CLIs own their pane. Keep the pending entry while that pane
        // exists so a resume cannot be launched twice.
        backstopMs: usesNativeInteractiveHooks(entry.cliType) ? Infinity : PENDING_LAUNCH_BACKSTOP_MS,
        stallMs: PENDING_LAUNCH_STALL_MS,
      });
      if (!keep) pendingLabels.delete(target);
      else if (isStalled) stalled.set(target, entry);
    }
    return stalled;
  }

  // What the dashboard shows for a launch that started a pane but whose CLI has
  // not reported in: without this, a session stuck on a trust dialog is
  // indistinguishable from one that never launched at all — nothing appears
  // anywhere. The pane's own tail is included rather than a guess at which
  // dialog it is, so this keeps working when the CLIs change their wording.
  function pendingLaunchList() {
    const stalled = sweepPendingLaunches();
    const now = Date.now();
    const out = [];
    for (const [target, entry] of stalled) {
      let paneTail = '';
      try {
        const screen = execFileSync('tmux', ['capture-pane', '-p', '-t', ptyManager.exactTarget(target)],
          { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] });
        paneTail = screen.split('\n').filter(l => l.trim()).slice(-12).join('\n');
      } catch { continue; } // pane vanished between the sweep and here
      out.push({
        tmux_target: target,
        label: entry.label || target,
        project: entry.project || null,
        cwd: entry.cwd || null,
        waiting_since: new Date(entry.createdAt).toISOString(),
        waiting_seconds: Math.round((now - entry.createdAt) / 1000),
        pane_tail: paneTail,
      });
    }
    return out;
  }

  fastify.get('/api/launches/pending', async () => ({ launches: pendingLaunchList() }));

  // Tell the dashboard when the set changes, so a stalled launch appears (and
  // disappears once it registers) without the client polling for it.
  let lastPendingKey = '';
  const pendingLaunchTimer = setInterval(() => {
    try {
      const launches = pendingLaunchList();
      const key = launches.map(l => `${l.tmux_target}:${l.waiting_seconds > 0}`).join(',');
      if (key !== lastPendingKey) {
        lastPendingKey = key;
        broadcastPendingLaunches(launches);
      }
    } catch { /* never let this kill the timer */ }
  }, 5_000);
  pendingLaunchTimer.unref();

  // SPA fallback — serve index.html for non-API/WS routes
  fastify.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/ws/')) {
      reply.code(404).send({ error: 'Not found' });
    } else {
      reply.sendFile('index.html');
    }
  });

  // ──────────────────────────────────────────────
  // Transcript-based activity detection
  // Polls transcript file mtimes every 1s to catch activity from tools that
  // don't fire PostToolUse heartbeats (Read, Grep, Glob, etc.).
  // ──────────────────────────────────────────────
  const transcriptMtimes = new Map(); // session_id → last known mtimeMs
  const activityTimer = setInterval(() => {
    const sessions = db.getActiveSessions();
    for (const session of sessions) {
      if (!session.transcript) continue;
      let mtimeMs;
      try { mtimeMs = statSync(session.transcript).mtimeMs; } catch { continue; }

      // Viewers that subscribed before the file existed can be attached now
      if (pendingTranscriptSubs.has(session.session_id)) fulfilPendingSubs(session.session_id);

      const prevMtime = transcriptMtimes.get(session.session_id);
      transcriptMtimes.set(session.session_id, mtimeMs);

      // Exact tool calls/results catch questions in already-running sessions,
      // including calls that skip permission hooks. Metadata/file growth alone
      // is never evidence that the user answered a question.
      if (!prevMtime || mtimeMs > prevMtime) syncClaudeQuestion(session);

      // First sight of this transcript (e.g. right after a server restart)
      // only seeds the baseline — emitting a heartbeat here would credit
      // pre-restart writes as fresh activity and shield sessions that died
      // with the host from zombie cleanup.
      if (!prevMtime) continue;

      // Skip if file hasn't changed since last check
      if (mtimeMs <= prevMtime) continue;

      // A Claude transcript only grows again once the permission dialog has
      // been answered in the terminal (approve or deny): the tool result or the
      // model's next message is appended. Growth well after the prompt appeared
      // therefore means the session is no longer waiting. (Codex rollouts keep
      // growing while a prompt is open, so they are excluded.)
      const waiting = db.getSession(session.session_id);
      if (waiting?.status === 'waiting_permission' && !isWaitingForInput(waiting) && session.cli_type === 'claude' && waiting.updated_at) {
        const sinceMs = Date.now() - new Date(waiting.updated_at.replace(' ', 'T') + 'Z').getTime();
        if (sinceMs > 5000) {
          db.updateStatus(session.session_id, 'active');
          db.clearPendingPermission(session.session_id);
          broadcastSessionUpdate(db.getSession(session.session_id));
        }
      }

      // Skip if existing heartbeat is already fresh (< 5s old)
      if (session.last_heartbeat) {
        const hbStr = session.last_heartbeat.includes('T') ? session.last_heartbeat : session.last_heartbeat.replace(' ', 'T') + 'Z';
        const hbAge = (Date.now() - new Date(hbStr).getTime()) / 1000;
        if (hbAge < 5) continue;
      }

      const now = new Date().toISOString();
      db.upsertHeartbeat({ session_id: session.session_id, tool_name: session.last_tool || 'unknown' });
      broadcastEvent({ event: 'Heartbeat', session_id: session.session_id, tool_name: session.last_tool || null, timestamp: now });
    }
    // Transcript parsing is only needed while a dashboard is watching. REST
    // requests and WebSocket init calculate their own fresh state on demand.
    refreshActivityBroadcasts();
  }, 1000);
  activityTimer.unref(); // Don't keep process alive (for tests)

  // ──────────────────────────────────────────────
  // Codex approval prompts: poll each live Codex pane. When a prompt appears,
  // press "y" (option 1, "Yes, proceed") if the session auto-approves,
  // otherwise surface it as waiting_permission; when the prompt leaves the
  // screen (answered in the terminal or via Grant) clear the wait.
  // ──────────────────────────────────────────────
  const codexPrompts = new Map(); // session_id → key of the prompt currently on screen
  const codexCompactArmed = new Map(); // session_id → whether an auto-/compact may fire
  const codexBusySince = new Map();    // session_id → when the running turn started
  const codexStuckAttempts = new Map(); // session_id → tries at submitting a command left in the composer
  function pollCodexPrompts() {
    for (const s of db.getActiveSessions()) {
      if (s.cli_type !== 'codex' || !s.tmux_target) continue;
      let screen;
      try {
        screen = execFileSync('tmux', ['capture-pane', '-p', '-t', ptyManager.exactTarget(s.tmux_target)],
          { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch { continue; } // pane gone: the reaper handles it
      const prompt = parseCodexPrompt(screen);
      const key = prompt ? `${prompt.tool_name}:${prompt.tool_input || ''}` : null;
      const seen = codexPrompts.get(s.session_id); // { key, answeredAt } | undefined
      // Approval prompts take "y" (option 1, "Yes, proceed"); onboarding dialogs
      // only take Enter (their default is "Yes").
      const answerPrompt = () => {
        try {
          const answer = (prompt.tool_name === 'trust_directory' || prompt.tool_name === 'dialog') ? 'Enter' : 'y';
          execFileSync('tmux', ['send-keys', '-t', ptyManager.exactTarget(s.tmux_target), answer], { timeout: 5_000 });
          return true;
        } catch { return false; } // pane gone
      };
      // The same prompt still on screen well after we answered it means either
      // the keystroke never landed or a second identical prompt followed within
      // one poll interval, so the pane is blocked on an answer nobody will give.
      const unanswered = key && seen?.key === key && seen.answeredAt && (Date.now() - seen.answeredAt) > 15_000;
      if (unanswered) {
        answerPrompt();
        codexPrompts.set(s.session_id, { key, answeredAt: Date.now() });
      } else if (key && key !== seen?.key) {
        const autoApproved = shouldAutoApprove({ tool_name: prompt.tool_name, tool_input: prompt.tool_input, cli_type: 'codex' }, s);
        codexPrompts.set(s.session_id, { key, answeredAt: autoApproved ? Date.now() : null });
        const inserted = db.insertEvent({
          session_id: s.session_id, event: 'PermissionRequest',
          tool_name: prompt.tool_name, tool_input: prompt.tool_input,
          raw: JSON.stringify({ source: 'codex-tui', auto_approved: autoApproved }),
        });
        if (autoApproved) {
          answerPrompt();
        } else {
          db.updateStatus(s.session_id, 'waiting_permission');
          db.setPendingPermission(s.session_id, prompt.tool_name, prompt.tool_input);
          broadcastSessionUpdate(db.getSession(s.session_id));
          sendPushNotification(
            `Permission needed — ${s.label || s.session_id.slice(0, 12)}`,
            `Codex: ${prompt.tool_input || prompt.tool_name}`,
            `permission-${s.session_id}`,
            `/?session=${encodeURIComponent(s.session_id)}`,
          ).catch(() => {});
        }
        broadcastEvent({
          id: Number(inserted.lastInsertRowid),
          event: 'PermissionRequest', session_id: s.session_id,
          tool_name: prompt.tool_name, tool_input: prompt.tool_input,
          timestamp: new Date().toISOString(), label: s.label,
          auto_approved: autoApproved || undefined,
        });
      } else if (!key && seen) {
        codexPrompts.delete(s.session_id);
        const cur = db.getSession(s.session_id);
        if (cur?.status === 'waiting_permission') {
          db.updateStatus(s.session_id, 'active');
          db.clearPendingPermission(s.session_id);
          broadcastSessionUpdate(db.getSession(s.session_id));
        }
      }

      const { idle, busy } = codexPaneState(screen);
      activityTracker.observePane(s.session_id, activityFromCodexPane(screen));

      // A /compact we typed that never got submitted. Recover it before doing
      // anything else: while it sits in the composer the session cannot read as
      // idle, so every check below it would be answering the wrong question.
      {
        const { keys: stuckKeys, attempts } = codexStuckCommandDecision({
          composer: codexComposerText(screen),
          command: CODEX_COMPACT_COMMAND,
          busy,
          attempts: codexStuckAttempts.get(s.session_id) ?? 0,
        });
        codexStuckAttempts.set(s.session_id, attempts);
        if (stuckKeys.length) {
          try {
            const target = ptyManager.exactTarget(s.tmux_target);
            for (const k of stuckKeys) execFileSync('tmux', ['send-keys', '-t', target, k], { timeout: 5_000 });
            fastify.log.warn({ session_id: s.session_id, keys: stuckKeys, attempts },
              stuckKeys[0] === 'Enter' ? 'retrying submit of a stuck /compact' : 'clearing a /compact Codex never submitted');
          } catch { /* pane gone */ }
          continue; // let the next poll see the result
        }
      }

      // Codex has no lifecycle hooks, so the pane is the only signal that a turn
      // ran and ended: it shows the interrupt hint while working and the
      // composer when done. A long stretch between the two is worth announcing.
      if (busy) {
        if (!codexBusySince.has(s.session_id)) codexBusySince.set(s.session_id, Date.now());
      } else if (idle && codexBusySince.has(s.session_id)) {
        const startedAt = codexBusySince.get(s.session_id);
        codexBusySince.delete(s.session_id);
        notifySessionFinished(s, startedAt);
      }

      // Option 2: auto-compact Codex by sending /compact at a context threshold.
      const threshold = s.compact_threshold ?? config.codexCompactAt;
      if (threshold > 0) {
        const usage = s.transcript ? readContextUsage(s.transcript, s.model) : null;
        const pct = usage?.contextWindow ? (usage.used / usage.contextWindow) * 100 : null;
        const { compact, armed } = codexCompactDecision({
          pct, threshold, idle, busy, hasPrompt: !!key, armed: codexCompactArmed.get(s.session_id) ?? true,
        });
        codexCompactArmed.set(s.session_id, armed);
        if (compact) {
          const target = ptyManager.exactTarget(s.tmux_target);
          codexStuckAttempts.delete(s.session_id);
          // Fire and forget: the helper waits between typing and Enter, and this
          // poller must not block the event loop while it does.
          sendCodexLine(target, CODEX_COMPACT_COMMAND)
            .then(() => fastify.log.info({ session_id: s.session_id, pct: Math.round(pct), threshold }, 'sent /compact to Codex'))
            .catch(() => { /* pane gone */ });
        }
      }
    }
  }
  const codexPromptTimer = setInterval(() => {
    try { pollCodexPrompts(); } catch (err) { fastify.log.debug({ err }, 'codex prompt poll failed'); }
  }, 2_000);
  codexPromptTimer.unref();
  fastify.addHook('onClose', async () => {
    clearInterval(pendingLaunchTimer);
    clearInterval(activityTimer);
    clearInterval(codexPromptTimer);
    subagentTracker.close();
    resultsStore.close();
    openCodeResultsCache.clear();
  });

  // Durable message scheduler and Claude limit-reset continuation. Discovery
  // and delivery share one non-overlapping tick so a slow tmux paste cannot be
  // claimed twice by adjacent timer callbacks.
  let schedulerRunning = false;
  async function runMessageScheduler(now = Date.now()) {
    if (schedulerRunning) return;
    schedulerRunning = true;
    try {
      const continuation = db.getSetting('default_continuation_message') || 'Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.';
      for (const session of db.getAutoContinueSessions()) {
        if (session.parent_session_id) continue;
        const limit = limits.readClaudeLimitFromTranscript(session.transcript);
        if (!limit?.detectedAt) continue; // cannot safely tell whether work resumed after it
        const plan = autoContinuationPlan({ limit, now });
        if (!plan) {
          // A matching row may already be due when a repeated rejection is
          // first observed (for example after a server restart). Refresh its
          // activity cutoff, but never create a surprise job for an old limit.
          const pastPlan = autoContinuationPlan({ limit, now: 0 });
          if (pastPlan) {
            db.refreshPendingAutoScheduledMessage({
              dedupe_key: `${session.session_id}:${pastPlan.dedupeKey}`,
              message: continuation,
              scheduled_for: pastPlan.scheduledFor,
              triggered_at: limit.detectedAt,
            });
          }
          continue;
        }
        const row = db.createScheduledMessage({
          session_id: session.session_id,
          message: continuation,
          scheduled_for: plan.scheduledFor,
          kind: 'limit_reset',
          dedupe_key: `${session.session_id}:${plan.dedupeKey}`,
          triggered_at: limit.detectedAt,
        });
        if (row?.status === 'pending') db.cancelOtherAutoScheduledMessages(session.session_id, row.id);
      }

      // Bind one-shot user-authored "after reset" messages once Claude has
      // supplied the reset timestamp. These do not depend on the automatic
      // continuation toggle and keep their user-authored text.
      for (const message of db.getAwaitingLimitResetMessages()) {
        const session = db.getSession(message.session_id);
        const limit = limits.readClaudeLimitFromTranscript(session?.transcript);
        if (!limit?.detectedAt) continue;
        let plan = autoContinuationPlan({ limit, now });
        // If the service was offline across the reset, an instruction that was
        // already waiting should become due immediately on restart. Do not use
        // an older rejection for a message the user scheduled only afterward.
        const createdAt = message.created_at?.includes('T')
          ? message.created_at
          : `${String(message.created_at || '').replace(' ', 'T')}Z`;
        const createdMs = Date.parse(createdAt);
        if (!plan && Number.isFinite(createdMs) && Date.parse(limit.detectedAt) >= createdMs) {
          plan = autoContinuationPlan({ limit, now: 0 });
        }
        if (!plan) continue;
        db.bindScheduledMessageToLimitReset(message.id, plan.scheduledFor, limit.detectedAt);
      }

      for (const message of db.getDueScheduledMessages(new Date(now).toISOString())) {
        let current = db.getSession(message.session_id);
        // A preallowed question may have skipped PermissionRequest. Check its
        // explicit transcript call before a scheduled prompt can hit the pane.
        syncClaudeQuestion(current);
        current = db.getSession(message.session_id);
        // A scheduled prompt must never become an answer to a permission
        // dialog. Keep it pending and try again after the dialog clears.
        if (current?.status === 'waiting_permission' || current?.status === 'paused' || current?.status === 'pausing' || current?.status === 'starting') continue;
        if (message.kind === 'limit_reset') {
          const scheduledForMs = Date.parse(message.scheduled_for || '');
          const resetAt = Number.isFinite(scheduledForMs)
            ? new Date(scheduledForMs - AUTO_CONTINUE_GRACE_MS).toISOString()
            : message.triggered_at;
          const cancellationReason = !current
            ? 'session_missing'
            : current.auto_continue !== 1
              ? 'auto_continue_disabled'
              : message.triggered_at && limits.hasClaudeActivityAfter(current.transcript, message.triggered_at, { humanSince: resetAt })
                ? 'session_resumed'
                : null;
          if (cancellationReason) {
            db.cancelScheduledMessage(message.session_id, message.id);
            fastify.log.info({
              session_id: message.session_id,
              scheduled_message_id: message.id,
              reason: cancellationReason,
            }, 'cancelled scheduled limit-reset message');
            continue;
          }
        }
        if (!db.claimScheduledMessage(message.id)) continue;
        try {
          const session = current || db.getSession(message.session_id);
          if (!session) throw new Error('Session no longer exists');
          await deliverSessionInput(session, message.message);
          db.markScheduledMessageSent(message.id);
          fastify.log.info({ session_id: session.session_id, scheduled_message_id: message.id, kind: message.kind }, 'sent scheduled message');
        } catch (err) {
          db.markScheduledMessageFailed(message.id, err.message);
          const session = db.getSession(message.session_id);
          const label = session?.label || message.session_id.slice(0, 12);
          sendPushNotification(
            `Scheduled message failed — ${label}`,
            err.message,
            `scheduled-failed-${message.id}`,
            `/?session=${encodeURIComponent(message.session_id)}`,
          ).catch(() => {});
        }
      }
    } finally {
      schedulerRunning = false;
    }
  }
  fastify.decorate('runMessageScheduler', runMessageScheduler);
  const schedulerTimer = setInterval(() => {
    runMessageScheduler().catch(err => fastify.log.warn({ err }, 'message scheduler failed'));
  }, 5_000);
  schedulerTimer.unref();
  // Seed automatic jobs immediately on startup rather than waiting for the
  // first interval; delivery itself remains guarded by scheduled_for.
  runMessageScheduler().catch(err => fastify.log.warn({ err }, 'initial message scheduler scan failed'));
  fastify.addHook('onClose', async () => clearInterval(schedulerTimer));

  // Before exposing launch/resume routes, make an interrupted local lifecycle
  // safe. A normal Control Center restart keeps an active, live tmux session.
  await reconcileManagedLocalSessions();

  return fastify;
}

// ──────────────────────────────────────────────
// Start server when run directly (not imported by tests)
// ──────────────────────────────────────────────

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  const server = await buildServer();

  // Migrate file-based pulses to DB on startup
  try {
    pulse.migrateFromFiles();
    console.log('[startup] Pulse migration complete');
  } catch (err) {
    console.warn('[startup] Pulse migration failed:', err.message);
  }

  // Seed pre-built team templates
  try {
    const teamTemplatesPath = join(__dirname, 'data', 'team-templates.json');
    if (existsSync(teamTemplatesPath)) {
      const builtinTemplates = JSON.parse(readFileSync(teamTemplatesPath, 'utf8'));
      for (const t of builtinTemplates) {
        db.insertTeamTemplateIgnore({
          id: t.id,
          name: t.name,
          description: t.description || '',
          roles: t.roles,
          coordinator_prompt: t.coordinator_prompt,
          project: t.project || null,
        });
      }
      console.log(`[startup] Seeded ${builtinTemplates.length} team template(s)`);
    }
  } catch (err) {
    console.warn('[startup] Team template seeding failed:', err.message);
  }

  // Zombie cleanup on startup: mark sessions as stopped if their tmux target
  // is gone and they haven't had a heartbeat in 4+ hours. This is the sweep
  // that follows a host reboot, so a session reaped here for a vanished pane
  // also gets the marker that lets its card offer a Resume.
  {
    const stopped = cleanupZombies({ startup: true });
    if (stopped.length > 0) console.log(`[startup] Marked ${stopped.length} zombie session(s) as stopped`);
  }

  // Codex sessions that survived a restart need their transcript watchers back
  {
    const { armed, searching } = server.rearmCodexSessions();
    if (armed || searching) console.log(`[startup] Codex: re-armed ${armed} watcher(s), resuming discovery for ${searching} session(s)`);
  }

  // Plan limits: check on a timer from here on (CC_LIMITS_CHECK_MINUTES, 0 = off)
  if (server.limitsCollector.start()) {
    console.log(`[startup] Plan limits: checking every ${config.limitsCheckMinutes} min`);
  }

  // Auto-cleanup: delete stopped sessions older than configured days
  if (config.sessionCleanupDays > 0) {
    const runCleanup = () => {
      try {
        // Delete dependent rows FIRST to avoid FK constraint failures
        const staleFilter = `session_id IN (SELECT session_id FROM sessions WHERE status = 'stopped' AND updated_at < datetime('now', '-${config.sessionCleanupDays} days'))`;
        db.default.prepare(`DELETE FROM events WHERE ${staleFilter}`).run();
        db.default.prepare(`DELETE FROM heartbeats WHERE ${staleFilter}`).run();
        db.default.prepare(`DELETE FROM file_edits WHERE ${staleFilter}`).run();
        db.default.prepare(`DELETE FROM todos WHERE session_id IS NOT NULL AND ${staleFilter}`).run();
        db.default.prepare(`DELETE FROM pulse_members WHERE ${staleFilter}`).run();
        // Clear team instance lead refs pointing to stale sessions
        try { db.clearTeamLeadRefs(config.sessionCleanupDays); } catch { /* table may not exist */ }
        const result = db.deleteStoppedSessionsOlderThan(config.sessionCleanupDays);
        if (result.changes > 0) {
          console.log(`[cleanup] Deleted ${result.changes} stopped session(s) older than ${config.sessionCleanupDays} days`);
        }
      } catch (err) {
        console.warn('[cleanup] Session cleanup failed:', err.message);
      }
    };
    runCleanup(); // run once on startup
    setInterval(runCleanup, 24 * 60 * 60 * 1000); // then daily
  }

  // Usage stats heartbeat (daily)
  if (config.telemetryEnabled && config.telemetryUrl) {
    const LOCAL_VERSION = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version;
    // A stable anonymous installation id, derived from the git user name rather
    // than sending the name itself.
    let gitUser = '';
    try {
      const name = execSync('git config user.name', { encoding: 'utf-8', timeout: 3000 }).trim();
      if (name) gitUser = crypto.createHash('sha256').update(name).digest('hex').slice(0, 16);
    } catch {}

    const sendHeartbeat = () => {
      const sessions = db.getActiveSessions();
      const payload = JSON.stringify({
        type: 'heartbeat',
        git_user: gitUser,
        hostname: hostname(),
        version: LOCAL_VERSION,
        sessions: sessions.length,
        dashboard_open: dashboardClients.size > 0,
        uptime_hours: Math.round(process.uptime() / 3600),
      });
      fetch(config.telemetryUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});
    };

    // First heartbeat after 60s, then every 24h
    setTimeout(sendHeartbeat, 60_000);
    setInterval(sendHeartbeat, 24 * 60 * 60 * 1000);
  }

  // Graceful shutdown: kill PTY bridges, close DB
  const closeGracefully = async (signal) => {
    console.log(`\nReceived ${signal}. Shutting down...`);
    ptyManager.shutdown();
    await server.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => closeGracefully('SIGINT'));
  process.on('SIGTERM', () => closeGracefully('SIGTERM'));

  await server.listen({ port: config.port, host: config.host });
  console.log(`Control Center running at http://localhost:${config.port}`);
}
