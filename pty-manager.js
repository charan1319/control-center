import pty from 'node-pty';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import config from './config.js';

// Map of tmux_target → { ptyProcess, clients: Set<WebSocket>, graceTimer, scrollback }
const activePTYs = new Map();

// Default timeout for all tmux execFileSync calls (10 seconds)
const TMUX_TIMEOUT_MS = 10_000;

/**
 * Trim a scrollback buffer from the left without cutting inside an ANSI escape
 * sequence. ESC (0x1b) always begins a new sequence, so advancing the cut point
 * forward to the next ESC guarantees the replay starts at a safe boundary.
 *
 * Codex's Rust TUI emits dense SGR/CSI/alt-screen streams, so the buffer rolls
 * over frequently and a naive left-slice was clipping escape sequences — leaving
 * orphan parameter bytes that xterm.js rendered as garbage, or worse, clipping
 * the alt-screen enter (ESC[?1049h) so subsequent frame draws landed in the
 * wrong buffer on replay.
 */
function trimScrollback(buffer, maxSize) {
  if (buffer.length <= maxSize) return buffer;
  const start = buffer.length - maxSize;
  // Search a small window after the cut for the next ESC — ANSI sequences are
  // typically <32 bytes, so 256 bytes is plenty to step past any clipped one.
  const windowEnd = Math.min(buffer.length, start + 256);
  for (let i = start; i < windowEnd; i++) {
    if (buffer.charCodeAt(i) === 0x1b) return buffer.slice(i);
  }
  // No ESC in the window — the cut is in plain text, safe to slice as-is.
  return buffer.slice(start);
}

/**
 * Validate and sanitize a tmux target name.
 * Rejects anything outside [a-zA-Z0-9_-] to prevent shell injection.
 */
function sanitizeTmuxTarget(target) {
  if (!target || !/^[a-zA-Z0-9_-]+$/.test(target)) {
    throw new Error(`Invalid tmux target name: "${target}"`);
  }
  return target;
}

/**
 * Build a tmux "-t" argument that matches exactly one session.
 * tmux resolves "-t NAME" by exact name first and then by PREFIX, so a stale
 * "cc-7" target would silently hit a live "cc-76503". A leading "=" forces an
 * exact match; the trailing ":" makes it apply to the session part for
 * pane- and window-targeted commands (send-keys, paste-buffer, capture-pane)
 * as well as session-targeted ones (has-session, kill-session, attach-session).
 */
export function exactTarget(target) {
  return `=${sanitizeTmuxTarget(target)}:`;
}

/**
 * Check if a tmux session exists. Retries once on transient failure.
 */
function tmuxSessionExists(target) {
  const exact = exactTarget(target);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      execFileSync('tmux', ['has-session', '-t', exact], { timeout: TMUX_TIMEOUT_MS, stdio: 'ignore' });
      return true;
    } catch {
      if (attempt === 0) continue; // retry once
      return false;
    }
  }
  return false;
}

/**
 * Ensure a PTY bridge exists for a tmux target. Creates one if needed.
 * Returns the entry, or null if the tmux session doesn't exist.
 */
function ensureBridge(tmuxTarget) {
  let entry = activePTYs.get(tmuxTarget);
  if (entry) return entry;

  if (!tmuxSessionExists(tmuxTarget)) return null;

  let ptyProcess;
  try {
    // -2 forces tmux to assume 256-color support, bypassing its default-terminal setting.
    // Without this, tmux may use 'screen' which strips/remaps colors from Claude Code.
    ptyProcess = pty.spawn('/bin/bash', [
      '-c', `TERM=xterm-256color exec tmux -2 attach-session -t ${exactTarget(tmuxTarget)}`
    ], {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      env: { ...process.env, TERM: 'xterm-256color' },
    });
  } catch (err) {
    console.error(`[pty-manager] Failed to spawn PTY for ${tmuxTarget}: ${err.message}`);
    return null;
  }

  entry = {
    ptyProcess,
    clients: new Set(),
    graceTimer: null,
    headless: false, // true = auto-started capture, don't kill on client disconnect
    scrollback: '',
  };

  ptyProcess.onData((data) => {
    entry.scrollback = trimScrollback(entry.scrollback + data, config.scrollbackBufferSize);
    const msg = JSON.stringify({ type: 'output', data });
    for (const client of entry.clients) {
      try {
        if (client.readyState === 1) client.send(msg);
      } catch { /* client gone */ }
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    activePTYs.delete(tmuxTarget);
    const exitMsg = JSON.stringify({ type: 'exit', code: exitCode });
    for (const client of entry.clients) {
      try {
        client.send(exitMsg);
        client.close();
      } catch { /* ignore */ }
    }
  });

  activePTYs.set(tmuxTarget, entry);
  return entry;
}

/**
 * Start headless PTY capture for a tmux session.
 * Begins buffering all output immediately — no WebSocket client needed.
 * Call this when a session is launched so scrollback is captured from the start.
 */
export function startCapture(tmuxTarget) {
  const entry = ensureBridge(tmuxTarget);
  if (entry) entry.headless = true;
  return !!entry;
}

/**
 * Attach a WebSocket client to a tmux session's PTY.
 * Creates the PTY bridge if it doesn't exist yet.
 * Multiple clients can attach to the same PTY simultaneously.
 * Returns the pty process, or null if the tmux session doesn't exist.
 */
export function attach(tmuxTarget, socket) {
  const entry = ensureBridge(tmuxTarget);
  if (!entry) return null;

  // Clear grace timer if set (a new client connected before grace period expired)
  if (entry.graceTimer) {
    clearTimeout(entry.graceTimer);
    entry.graceTimer = null;
  }

  entry.clients.add(socket);

  // Replay scrollback so the new client sees current terminal state.
  // Strip terminal query sequences that would cause xterm.js to send responses
  // back as input to the running program (producing garbage characters).
  if (entry.scrollback.length > 0) {
    try {
      let data = entry.scrollback;
      data = data.replace(/\x1b\[>c/g, '');   // Secondary Device Attributes request
      data = data.replace(/\x1b\[=c/g, '');   // Tertiary Device Attributes request
      data = data.replace(/\x1b\[c/g, '');    // Primary Device Attributes request
      data = data.replace(/\x1b\[>q/g, '');   // XTVERSION request
      data = data.replace(/\x1b\[6n/g, '');   // Cursor position report request
      data = data.replace(/\x1b\[5n/g, '');   // Device status report request
      socket.send(JSON.stringify({ type: 'output', data }));
    } catch { /* ignore */ }
  }

  return entry.ptyProcess;
}

/**
 * Detach a WebSocket client from a tmux session's PTY.
 * If no clients remain, starts a grace period before killing the PTY bridge.
 * (The tmux session itself always stays alive — we only kill the node-pty bridge.)
 */
export function detach(tmuxTarget, socket) {
  const entry = activePTYs.get(tmuxTarget);
  if (!entry) return;

  entry.clients.delete(socket);

  if (entry.clients.size === 0 && !entry.headless) {
    // No clients and not a headless capture — start grace timer
    entry.graceTimer = setTimeout(() => {
      try { entry.ptyProcess.kill(); } catch { /* already dead */ }
      activePTYs.delete(tmuxTarget);
    }, config.ptyGracePeriodMs);
  }
  // Headless bridges persist with zero clients — they keep capturing output
}

/**
 * Resize a tmux session's PTY.
 */
export function resize(tmuxTarget, cols, rows) {
  const entry = activePTYs.get(tmuxTarget);
  if (entry) {
    entry.ptyProcess.resize(cols, rows);
  }
}

/**
 * Write raw input to a tmux session's PTY (same path as the terminal WebSocket).
 * Used for CLIs like Codex whose TUI doesn't respond to tmux send-keys.
 * Returns true if written, false if no PTY bridge exists.
 */
export function writeInput(tmuxTarget, data) {
  const entry = ensureBridge(tmuxTarget);
  if (!entry) return false;
  entry.ptyProcess.write(data);
  return true;
}

/**
 * Get the raw PTY scrollback buffer for a tmux target.
 * Returns the actual terminal output stream (with ANSI codes), or null if no PTY bridge exists.
 */
export function getScrollback(tmuxTarget) {
  const entry = activePTYs.get(tmuxTarget);
  return entry ? entry.scrollback : null;
}

/**
 * Get a cleaned version of the scrollback suitable for replay into a read-only xterm.js.
 * Strips alternate screen, cursor positioning, and screen clear sequences
 * while preserving text content and color/style codes.
 */
export function getCleanScrollback(tmuxTarget) {
  const entry = activePTYs.get(tmuxTarget);
  if (!entry || !entry.scrollback) return null;

  let data = entry.scrollback;

  // Strip alternate screen enter/exit
  data = data.replace(/\x1b\[\?1049[hl]/g, '');
  data = data.replace(/\x1b\[\?47[hl]/g, '');
  data = data.replace(/\x1b\[\?1047[hl]/g, '');

  // Strip screen clears
  data = data.replace(/\x1b\[2J/g, '');
  data = data.replace(/\x1b\[3J/g, '');

  // Strip cursor positioning (ESC[H, ESC[row;colH, ESC[row;colf)
  data = data.replace(/\x1b\[\d*;\d*[Hf]/g, '');
  data = data.replace(/\x1b\[H/g, '');

  // Strip cursor show/hide
  data = data.replace(/\x1b\[\?25[hl]/g, '');

  // Strip erase in display (clear from cursor)
  data = data.replace(/\x1b\[[012]?J/g, '');

  // Strip erase in line
  data = data.replace(/\x1b\[[012]?K/g, '');

  // Strip cursor save/restore
  data = data.replace(/\x1b\[s/g, '');
  data = data.replace(/\x1b\[u/g, '');
  data = data.replace(/\x1b7/g, '');
  data = data.replace(/\x1b8/g, '');

  // Strip scroll region
  data = data.replace(/\x1b\[\d*;\d*r/g, '');

  // Strip window title sequences
  data = data.replace(/\x1b\][^\x07]*\x07/g, '');
  data = data.replace(/\x1b\][^\x1b]*\x1b\\/g, '');

  // Strip terminal query sequences (would cause xterm.js to send responses as input)
  data = data.replace(/\x1b\[>c/g, '');
  data = data.replace(/\x1b\[=c/g, '');
  data = data.replace(/\x1b\[c/g, '');
  data = data.replace(/\x1b\[>q/g, '');
  data = data.replace(/\x1b\[6n/g, '');
  data = data.replace(/\x1b\[5n/g, '');

  // Collapse runs of blank lines (>3 consecutive) into 2
  data = data.replace(/(\r?\n){4,}/g, '\n\n\n');

  return data;
}

/**
 * List tmux sessions with their pane working directories.
 * Returns an array of { name, cwd }; an empty array when no tmux server is
 * running (or tmux is not installed); null when tmux could not be queried
 * (timeout, unexpected error), so callers never mistake "unknown" for "none".
 */
export function listTmuxSessions() {
  try {
    const output = execFileSync(
      'tmux', ['list-sessions', '-F', '#{session_name}|#{pane_current_path}'],
      { encoding: 'utf-8', timeout: TMUX_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    return output.trim().split('\n').filter(Boolean).map(line => {
      const idx = line.indexOf('|');
      if (idx === -1) return { name: line, cwd: '' };
      return { name: line.slice(0, idx), cwd: line.slice(idx + 1) };
    });
  } catch (err) {
    const stderr = String(err.stderr || '');
    if (err.code === 'ENOENT' || /no server running|error connecting to/.test(stderr)) return [];
    console.error(`[pty-manager] Failed to list tmux sessions: ${(stderr || err.message).trim()}`);
    return null;
  }
}

/**
 * Whether tmux sessions can be started inside a transient systemd scope.
 * Resolved once, on first use.
 */
let scopeAvailable;
function canRunInScope() {
  if (scopeAvailable === undefined) {
    try {
      execFileSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'],
        { timeout: TMUX_TIMEOUT_MS, stdio: 'ignore' });
      scopeAvailable = true;
    } catch {
      scopeAvailable = false;
      console.warn('[pty-manager] systemd-run --user --scope unavailable; a tmux server started by Control Center will share its service cgroup and die with it');
    }
  }
  return scopeAvailable;
}

/**
 * Run "tmux new-session ARGS". When this call is the one that creates the tmux
 * server, the server — and every agent it will ever host — inherits the
 * caller's cgroup. Under systemd that is Control Center's own service, so a
 * service restart or update would kill every agent session. Starting the
 * client in its own transient scope keeps the tmux server outside the service.
 */
// The server process carries the dashboard's own configuration — API keys,
// VAPID keys — and a tmux server started from it inherits that environment,
// so every agent shell would see those secrets. Drop what the server's .env
// defines (its CC_* settings excepted) plus the known secret names. Agents
// keep the user's own variables: tmux starts a login shell.
const SERVER_SECRET_VARS = ['DEEPSEEK_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_EMAIL'];

export function agentEnvironment(base = process.env, envFile = join(process.cwd(), '.env')) {
  const drop = new Set(SERVER_SECRET_VARS);
  try {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m && !m[1].startsWith('CC_')) drop.add(m[1]);
    }
  } catch { /* no .env: the fixed list applies */ }
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!drop.has(k)) env[k] = v;
  return env;
}

function tmuxNewSession(args, { quiet = false } = {}) {
  const stdio = quiet ? 'ignore' : 'pipe';
  // Only matters when this call creates the tmux server (an existing server
  // keeps the environment it was born with).
  const env = agentEnvironment();
  if (canRunInScope()) {
    execFileSync('systemd-run',
      ['--user', '--scope', '--quiet', '--collect', '--description=Control Center tmux', 'tmux', ...args],
      { timeout: TMUX_TIMEOUT_MS, stdio, env });
  } else {
    execFileSync('tmux', args, { timeout: TMUX_TIMEOUT_MS, stdio, env });
  }
}

/**
 * A CLI session id, as it may be typed into a shell.
 *
 * The command built below is handed to `tmux send-keys`, which types it at a
 * shell prompt — so an id read out of the database is only safe there if
 * nothing but a UUID can reach it. Both CLIs name their sessions with one.
 */
const RESUME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isResumeId(id) {
  return typeof id === 'string' && RESUME_ID_RE.test(id);
}

// Single-quote for the shell that will run the command.
function shellQuote(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

// A configured executable, quoted only when the shell would otherwise split
// it. The value comes from local configuration, never a browser request.
function shellWord(text) {
  return /^[A-Za-z0-9_./-]+$/.test(text) ? text : shellQuote(text);
}

export function findCliExecutable(bin, envPath = process.env.PATH || '') {
  const candidates = isAbsolute(bin)
    ? [bin]
    : bin.includes('/') ? [] : envPath.split(delimiter).filter(Boolean).map(dir => resolve(dir, bin));
  for (const path of candidates) {
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* try the next PATH entry */ }
  }
  return null;
}

/**
 * The command line that starts — or, with resumeId, resumes — a CLI in a fresh
 * pane. Exported so both forms can be checked without launching anything.
 */
export function buildCliCommand({ cli_type = 'claude', initialPrompt, autocompact, resumeId, resumeOpenCode = false, geminiBin = config.geminiBin, antigravityBin = config.antigravityBin } = {}) {
  if (resumeId != null && !isResumeId(resumeId)) {
    throw new Error(`Invalid resume id: ${resumeId}`);
  }
  // Permission bypass flags removed — use Claude Code's built-in auto mode (Shift+Tab) instead.
  switch (cli_type) {
    case 'gemini':
    case 'antigravity': {
      const isGemini = cli_type === 'gemini';
      const head = shellWord(isGemini ? geminiBin : antigravityBin);
      const resume = resumeId ? ` ${isGemini ? '--resume' : '--conversation'} ${resumeId}` : '';
      const prompt = initialPrompt ? ` ${shellQuote(`--prompt-interactive=${initialPrompt}`)}` : '';
      return `${head}${resume}${prompt}`;
    }
    case 'codex': {
      // Codex accepts the prompt as a positional CLI argument.
      // Its Rust TUI doesn't accept pasted text via tmux paste-buffer,
      // so the prompt must be passed on the command line — `codex resume
      // <id> [prompt]` takes it in the same position.
      const head = resumeId ? `codex resume ${resumeId}` : 'codex';
      return initialPrompt ? `${head} ${shellQuote(initialPrompt)}` : head;
    }
    case 'opencode': {
      // OpenCode's ids are not UUIDs, so an id from its own state store must
      // never be interpolated into this shell command. Each Control Center
      // session has an isolated state directory, making --continue unambiguous.
      if (resumeId) throw new Error('OpenCode uses its isolated state directory to resume');
      const head = shellWord(config.localOpenCodeRunner);
      if (resumeOpenCode) return initialPrompt
        ? `${head} --continue --prompt ${shellQuote(initialPrompt)}`
        : `${head} --continue`;
      return initialPrompt ? `${head} --prompt ${shellQuote(initialPrompt)}` : head;
    }
    case 'opencode-cloud': {
      // Cloud OpenCode has the same isolated-state resume contract as the
      // local runner, but its wrapper pins a cloud model and a random control
      // port without touching llama.cpp or the managed GPU lifecycle.
      if (resumeId) throw new Error('OpenCode uses its isolated state directory to resume');
      // Invoke through bash so a candidate worktree on a no-exec mount (our
      // /tmp staging setup) behaves exactly like an installed executable.
      const head = `bash ${shellWord(config.cloudOpenCodeRunner)}`;
      if (resumeOpenCode) return initialPrompt
        ? `${head} --continue --prompt ${shellQuote(initialPrompt)}`
        : `${head} --continue`;
      return initialPrompt ? `${head} --prompt ${shellQuote(initialPrompt)}` : head;
    }
    case 'claude':
    default: {
      // Claude's own session id is the resume key. Its prompt is delivered from
      // the SessionStart handler, so it never appears on this line.
      let cmd = resumeId ? `claude --resume ${resumeId}` : 'claude';
      // Force compaction earlier than the model default by setting the
      // auto-compact window (tokens). 'auto'/undefined leaves the default.
      const window = autocompact ?? config.claudeAutocompact;
      if (typeof window === 'number' && window >= 100_000 && window <= 1_000_000) {
        cmd += ` --autocompact ${window}`;
      }
      return cmd;
    }
  }
}

/**
 * Create a new tmux session and start the CLI in it.
 * Returns the tmux session name.
 *
 * initialPrompt is passed on the command line for Codex, Gemini, and Antigravity. For Claude the
 * caller keeps it and delivers it from the SessionStart hook handler (via
 * sendPrompt) — the point where the CLI is provably running. Pasting on a
 * timer instead could land the prompt in a bare shell if the CLI had failed to
 * start, where every line would run as a command.
 */
export function createTmuxSession({ label, cwd, initialPrompt, cli_type = 'claude', reservedNames = [], autocompact, resumeId, resumeOpenCode = false, environment = {}, geminiBin, antigravityBin }) {
  // Skip names claimed by live tmux sessions AND names still registered to
  // non-stopped DB sessions (reservedNames) — after a reboot wipes the tmux
  // server, numbering would otherwise restart at 0 and reuse a dead session's
  // name, pointing that session's dashboard card at the new terminal.
  const taken = new Set([...(listTmuxSessions() || []).map(s => s.name), ...reservedNames]);
  let n = 0;
  while (taken.has(`${config.tmuxSessionPrefix}${n}`)) n++;
  const sessionName = `${config.tmuxSessionPrefix}${n}`;

  // Validate session name (should always pass since we generate it, but belt-and-suspenders)
  sanitizeTmuxTarget(sessionName);

  // Before the pane exists: a command this refuses to build (an id that is not
  // a UUID, a CLI with no resume form) would otherwise leave an orphan pane
  // sitting at a shell with nothing to run in it.
  const cliCmd = buildCliCommand({ cli_type, initialPrompt, autocompact, resumeId, resumeOpenCode, geminiBin, antigravityBin });

  // Build tmux new-session command — execFileSync avoids shell entirely
  const args = ['new-session', '-d', '-s', sessionName];
  if (cwd) {
    args.push('-c', cwd);
  }
  // Point the hook scripts at this server (they default to port 7700) so a
  // Control Center running on another port receives its own sessions' events.
  const hookHost = ['0.0.0.0', '::', ''].includes(config.host) ? '127.0.0.1' : config.host;
  const envArgs = ['-e', `CC_SERVER_URL=http://${hookHost}:${config.port}`];
  for (const [key, value] of Object.entries(environment)) {
    if (!/^CC_(?:LOCAL|OPENCODE)_[A-Z0-9_]+$/.test(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) {
      throw new Error(`Invalid managed session environment value for ${key}`);
    }
    envArgs.push('-e', `${key}=${value}`);
  }
  // Let these CLIs own the pane so exit or startup failure cannot leave a shell
  // behind that would receive subsequent messages intended for the agent.
  const paneCommand = ['gemini', 'antigravity'].includes(cli_type) ? [`exec ${cliCmd}`] : [];
  try {
    tmuxNewSession([...args, ...envArgs, ...paneCommand], { quiet: true });
  } catch (err) {
    if (Object.keys(environment).length) {
      throw new Error(`tmux must support per-session environment for managed OpenCode sessions: ${err.message}`);
    }
    // tmux < 3.2 has no -e: fall back to the inherited environment.
    tmuxNewSession([...args, ...paneCommand]);
  }

  if (!paneCommand.length) {
    execFileSync('tmux', ['send-keys', '-t', exactTarget(sessionName), cliCmd, 'Enter'], { timeout: TMUX_TIMEOUT_MS });
  }

  return sessionName;
}

/**
 * Send a prompt to a tmux pane via paste-buffer, then submit with Enter.
 * Called from the SessionStart hook handler, so the CLI is known to be
 * running; the delays let its TUI finish rendering and process the paste.
 */
export function sendPrompt(tmuxTarget, text) {
  const exact = exactTarget(tmuxTarget);
  setTimeout(() => {
    try {
      const buf = `cc-init-${Date.now()}`;
      execFileSync('tmux', ['load-buffer', '-b', buf, '-'], { input: text, timeout: TMUX_TIMEOUT_MS });
      execFileSync('tmux', ['paste-buffer', '-t', exact, '-b', buf, '-d'], { timeout: TMUX_TIMEOUT_MS });
      setTimeout(() => {
        try {
          execFileSync('tmux', ['send-keys', '-t', exact, 'Enter'], { timeout: TMUX_TIMEOUT_MS });
        } catch (err) {
          console.error(`[pty-manager] Failed to submit prompt to ${tmuxTarget}: ${err.message}`);
        }
      }, 1500);
    } catch (err) {
      console.error(`[pty-manager] Failed to send prompt to ${tmuxTarget}: ${err.message}`);
    }
  }, 2000);
}

/**
 * Kill all active PTY bridges. Called during graceful shutdown.
 * Does NOT kill the underlying tmux sessions — only the node-pty bridges.
 */
export function shutdown() {
  for (const [target, entry] of activePTYs) {
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    try { entry.ptyProcess.kill(); } catch { /* already dead */ }
    for (const client of entry.clients) {
      try { client.close(); } catch { /* ignore */ }
    }
  }
  activePTYs.clear();
}
