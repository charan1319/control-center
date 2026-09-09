import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Environment variables are loaded via Node's --env-file=.env flag in package.json scripts.
// If running directly (node server.js), set variables in your shell or use: node --env-file=.env server.js

const config = {
  // Server
  port: parseInt(process.env.CC_PORT || '7700', 10),
  host: process.env.CC_HOST || '0.0.0.0',

  // Database
  dbPath: process.env.CC_DB_PATH || './data/control-center.sqlite',

  // PTY
  ptyGracePeriodMs: 86_400_000,  // Keep PTY alive 24h after last client disconnects
  scrollbackBufferSize: 1_000_000, // ~1MB of scrollback to replay on connect

  // tmux
  tmuxSessionPrefix: 'cc-',

  // AI summaries via DeepSeek (OpenAI-compatible API)
  // Set CC_AI_SUMMARY=false in .env to disable without removing the key
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || '',
  deepseekBaseUrl: 'https://api.deepseek.com/v1',
  deepseekModel: 'deepseek-chat',
  aiSummaryEnabled: process.env.CC_AI_SUMMARY !== 'false',

  // Anthropic Claude API — used for pulse briefings and task decomposition
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.CC_ANTHROPIC_MODEL || 'claude-sonnet-4-6',

  // Session cleanup: auto-delete stopped sessions older than N days (0 = disabled)
  sessionCleanupDays: parseInt(process.env.CC_SESSION_CLEANUP_DAYS || '7', 10),

  // Web Push (PWA notifications) — requires HTTPS (Tailscale Serve)
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
  vapidEmail: process.env.VAPID_EMAIL || '',
  pushEnabled: !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),

  // Project Pulse — write pulse document into project directory
  pulseWriteToProject: process.env.CC_PULSE_WRITE_TO_PROJECT === 'true',

  // Cost pricing — the per-token price table is refreshed from this public,
  // maintained source (LiteLLM) on startup and daily; set CC_PRICING_REFRESH=false
  // to pin the bundled snapshot, or CC_PRICING_URL to use a mirror.
  pricingRefreshEnabled: process.env.CC_PRICING_REFRESH !== 'false',
  pricingUrl: process.env.CC_PRICING_URL || 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',

  // Auto-compaction to fight context rot.
  // Claude: the auto-compact window passed to launched sessions as
  //   `claude --autocompact <tokens>` ('auto' = the model default, or 100k–1M).
  // Default 500k: half of the 1M window, so a session compacts well before it
  // fills and the model keeps working from a fresh context.
  claudeAutocompact: (() => {
    const v = (process.env.CC_CLAUDE_AUTOCOMPACT || '500000').trim().toLowerCase();
    if (v === 'auto' || v === '') return 'auto';
    // Accept the same shorthand Claude Code's own flag documents: "500k", "1m".
    const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(v);
    if (!m) return 'auto';
    const scale = m[2] === 'k' ? 1_000 : m[2] === 'm' ? 1_000_000 : 1;
    const n = Math.round(parseFloat(m[1]) * scale);
    return Number.isFinite(n) && n >= 100_000 && n <= 1_000_000 ? n : 'auto';
  })(),
  // Codex has no window flag, so the server sends `/compact` to a launched
  // Codex session when its context passes this percent (0 = off, max 95).
  codexCompactAt: (() => {
    const n = parseInt(process.env.CC_CODEX_COMPACT_AT || '0', 10);
    return Number.isInteger(n) && n >= 0 && n <= 95 ? n : 0;
  })(),

  // Push a notification when a session finishes a stretch of work that ran at
  // least this many minutes. Only long jobs qualify, so a normal back-and-forth
  // never notifies. 0 disables it.
  notifyAfterMinutes: (() => {
    const n = parseInt(process.env.CC_NOTIFY_AFTER_MINUTES || '10', 10);
    return Number.isInteger(n) && n >= 0 && n <= 1440 ? n : 10;
  })(),

  // How long a subagent's own transcript may go unwritten before it is treated
  // as no longer running. A subagent that dies with its parent — a usage limit,
  // a crash — never sends SubagentStop, so its row would otherwise claim to be
  // working forever. Generous, because a subagent sitting in one long command
  // writes nothing meanwhile and must not be declared dead for it.
  subagentStaleMinutes: (() => {
    const n = parseInt(process.env.CC_SUBAGENT_STALE_MINUTES || '30', 10);
    return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 30;
  })(),

  // Claude Code publishes no usage percentage locally, so the dashboard asks
  // the same endpoint its own /usage view uses, with the OAuth token the CLI
  // already stores. Set CC_CLAUDE_LIMITS_API=false to stop it touching those
  // credentials; the view then falls back to the local "limit was hit" record.
  claudeLimitsApi: process.env.CC_CLAUDE_LIMITS_API !== 'false',

  // Usage stats — disable with CC_TELEMETRY=false in .env
  telemetryEnabled: process.env.CC_TELEMETRY !== 'false',
  telemetryUrl: 'https://script.google.com/macros/s/AKfycbxn6CpA0OA04C095757DIkFhT13z5E4B0Eddhf44SdcmHdTwDE9RYrENUgj5PpJtETc/exec',
};

// Ensure data directory exists
mkdirSync(dirname(config.dbPath), { recursive: true });

export default config;
