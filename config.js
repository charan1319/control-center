import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

  // Gemini CLI runs under the same user as Control Center and uses its own
  // authentication and hook settings.
  geminiEnabled: process.env.CC_GEMINI_ENABLED === 'true',
  geminiBin: process.env.CC_GEMINI_BIN || 'gemini',

  // Antigravity CLI uses Google's account sign-in under the server user.
  antigravityEnabled: process.env.CC_ANTIGRAVITY_ENABLED === 'true',
  antigravityBin: process.env.CC_ANTIGRAVITY_BIN || 'agy',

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

  // Managed local coding model. The model server stays in its own user
  // service, so Control Center can release the GPU without disrupting its own
  // process or any cloud-agent tmux sessions.
  localModelEnabled: process.env.CC_LOCAL_MODEL_ENABLED !== 'false',
  localModelService: process.env.CC_LOCAL_MODEL_SERVICE || 'local-coding-lab-llama-server.service',
  localModelHealthUrl: process.env.CC_LOCAL_MODEL_HEALTH_URL || 'http://127.0.0.1:8080/health',
  // One managed local session is permitted, so its OpenCode control server can
  // use a fixed loopback port. It is used only to verify a turn is actually
  // idle before releasing the GPU.
  localOpenCodeUrl: process.env.CC_LOCAL_OPENCODE_URL || 'http://127.0.0.1:4096',
  localOpenCodeHost: process.env.CC_LOCAL_OPENCODE_HOST || '127.0.0.1',
  localOpenCodePort: (() => {
    const n = parseInt(process.env.CC_LOCAL_OPENCODE_PORT || '4096', 10);
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : 4096;
  })(),
  localModelStartupTimeoutMs: (() => {
    const n = parseInt(process.env.CC_LOCAL_MODEL_STARTUP_TIMEOUT_MS || '120000', 10);
    return Number.isInteger(n) && n >= 10_000 && n <= 600_000 ? n : 120_000;
  })(),
  localModelStateRoot: process.env.CC_LOCAL_MODEL_STATE_ROOT || join(process.cwd(), 'data', 'local-opencode'),
  localOpenCodeRunner: process.env.CC_LOCAL_OPENCODE_RUNNER
    || join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'opencode-local-session.sh'),
  localOpenCodeBin: process.env.CC_LOCAL_OPENCODE_BIN
    || '/home/zapperz/local-coding-lab/frontend/node_modules/.bin/opencode',
  localOpenCodeConfigDir: process.env.CC_LOCAL_OPENCODE_CONFIG_DIR
    || '/home/zapperz/local-coding-lab/configs/opencode-isolated',
  localModelProfileFile: process.env.CC_LOCAL_MODEL_PROFILE_FILE
    || '/home/zapperz/local-coding-lab/audit/current-profile.txt',

  // Keyless cloud OpenCode preview. Keep the model id and feature flag in
  // configuration because Union Alpha is explicitly temporary and may be
  // renamed or withdrawn without a Control Center code change.
  unionAlphaEnabled: process.env.CC_UNION_ALPHA_ENABLED !== 'false',
  unionAlphaModel: process.env.CC_UNION_ALPHA_MODEL || 'opencode/union-alpha',
  cloudOpenCodeStateRoot: process.env.CC_CLOUD_OPENCODE_STATE_ROOT
    || join(process.cwd(), 'data', 'cloud-opencode'),
  cloudOpenCodeRunner: process.env.CC_CLOUD_OPENCODE_RUNNER
    || join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'opencode-cloud-session.sh'),
  cloudOpenCodeBin: process.env.CC_CLOUD_OPENCODE_BIN
    || '/home/zapperz/local-coding-lab/frontend/node_modules/.bin/opencode',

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
  // credentials; the header then shows the reading the scheduled checks keep
  // (see below), or failing that the local "limit was hit" record.
  claudeLimitsApi: process.env.CC_CLAUDE_LIMITS_API !== 'false',

  // Plan limits kept on a schedule (limits-collector.js), so the numbers are
  // there with no dashboard open. Every reading it goes and gets comes from the
  // CLIs' own reports: Claude Code's status line and a one-line `claude -p`,
  // Codex's `app-server` and its rollouts.
  //
  // How often the timer runs, in minutes (0 = no timer). A Codex check costs no
  // usage. A Claude check is one tiny request to the cheapest model, and is
  // only made when no Claude reading is newer than CC_LIMITS_CLAUDE_STALE_MINUTES
  // — with the status line installed that means only when no Claude Code
  // session on this machine has had a reply for that long.
  limitsCheckMinutes: (() => {
    const n = parseInt(process.env.CC_LIMITS_CHECK_MINUTES || '15', 10);
    return Number.isInteger(n) && n >= 0 && n <= 1440 ? n : 15;
  })(),
  limitsClaudeProbe: process.env.CC_LIMITS_CLAUDE_PROBE !== 'false',
  limitsClaudeStaleMinutes: (() => {
    const n = parseInt(process.env.CC_LIMITS_CLAUDE_STALE_MINUTES || '60', 10);
    return Number.isInteger(n) && n >= 10 && n <= 1440 ? n : 60;
  })(),
  limitsClaudeProbeModel: process.env.CC_LIMITS_CLAUDE_PROBE_MODEL || 'haiku',
  limitsCodexAppServer: process.env.CC_LIMITS_CODEX_APP_SERVER !== 'false',
  // Gemini quota for a personal Google account is read with the Antigravity
  // CLI's own `agy usage --json` (CC_ANTIGRAVITY_BIN), which costs no quota.
  // It follows CC_ANTIGRAVITY_ENABLED unless set either way here.
  limitsGemini: process.env.CC_LIMITS_GEMINI === 'true' ? true
    : process.env.CC_LIMITS_GEMINI === 'false' ? false
      : process.env.CC_ANTIGRAVITY_ENABLED === 'true',
  limitsHistoryDays: (() => {
    const n = parseInt(process.env.CC_LIMITS_HISTORY_DAYS || '30', 10);
    return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 30;
  })(),
  // The CLIs these checks run. Set a full path when the service's PATH does
  // not include them (a systemd unit does not read your shell profile).
  claudeBin: process.env.CC_CLAUDE_BIN || 'claude',
  codexBin: process.env.CC_CODEX_BIN || 'codex',

  // Usage stats — disable with CC_TELEMETRY=false in .env
  telemetryEnabled: process.env.CC_TELEMETRY !== 'false',
  telemetryUrl: 'https://script.google.com/macros/s/AKfycbxn6CpA0OA04C095757DIkFhT13z5E4B0Eddhf44SdcmHdTwDE9RYrENUgj5PpJtETc/exec',
};

// Ensure data directory exists
mkdirSync(dirname(config.dbPath), { recursive: true });
mkdirSync(config.localModelStateRoot, { recursive: true });
mkdirSync(config.cloudOpenCodeStateRoot, { recursive: true });

export default config;
