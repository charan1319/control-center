# Control Center

A self-hosted web dashboard for monitoring and managing multiple Claude Code sessions.

## What It Does

If you run more than one Claude Code session at a time, you know the pain: switching between terminals to check progress, missing permission prompts that block work, losing track of which session is doing what. It gets worse when you step away from your desk.

Control Center gives you a single dashboard where every Claude Code session on your machine appears automatically with real-time status. You can grant permissions with one click from your phone, open a full browser terminal into any session, and let safe tools auto-approve so your agents keep moving. The dashboard runs locally on your machine. Optional AI summaries and browser speech recognition can use external services.

It works by hooking into Claude Code's lifecycle events. Sessions register themselves when they start, report tool usage as they work, and surface permission requests the moment they happen. The dashboard updates in real time over WebSocket, so what you see is always current.

## Key Features

- **Real-time session monitoring** — color-coded status cards with live tool tracking and transcript previews. Activity includes working subagents; orange outlines mark both sessions open in split view, while dots and labels retain each session's status
- **One-click permission grants** — approve prompts from the dashboard on any device, no terminal switching
- **Auto-approve for safe tools** — configurable allowlist (Read, Glob, Grep, etc.) and Bash pattern matching so read-only operations never block
- **Browser terminal** — full xterm.js terminal connected to each session's tmux pane
- **Mobile-friendly** — installable as a phone app (PWA) with input bar and quick-action buttons (Ctrl+C, Tab, arrow keys)
- **Voice dictation for Claude Code and Codex** — append speech to an editable draft, review it, then send through live session checks
- **Gemini CLI sessions** — launch an interactive session, follow its transcript, and resume its saved conversation after a host restart. [Gemini CLI setup](SETUP.md#optional-gemini-cli)
- **Antigravity CLI sessions** — use a personal Google account to launch and monitor Antigravity in Control Center. [Antigravity setup](SETUP.md#antigravity-cli-with-google-sign-in)
- **Saved drafts and panels** — keep a separate draft for each session and restore both open panels after a reload in the same browser
- **Job tracking** — monitor registered long commands or attach existing processes, with runtimes, logs and recorded exit outcomes
- **Results shelf** — collect explicitly offered downloads, pinned files and declared job outputs in each session's Results tab
- **Project checkpoints and handoffs** — save the current objective, completed work, remaining steps, constraints and document references; review and copy a handoff with live sessions, jobs and reported milestones
- **Progress and resources** — view explicitly reported milestones and job counters alongside CPU, RAM, disk and available GPU readings
- **Delegate models and usage checkpoints** — see each worker's reported model and compare available CLI token counters and estimated API costs against a saved checkpoint
- **Scheduled messages** — queue a prompt for an exact time or one minute after a Claude usage reset, or opt individual Claude sessions into an automatic, user-editable continuation prompt one minute after reset
- **Managed local OpenCode sessions** — launch one local GPU-backed OpenCode session at a time, pause only between turns to release GPU memory, then resume its durable conversation later
- **Union Alpha via OpenCode** — launch the temporary free, keyless `opencode/union-alpha` cloud model without starting or reserving the local GPU
- **Push notifications** — get notified on your phone when a session needs permission approval or Claude needs an answer or option selection, including in full auto mode
- **Session launcher** — start new Claude Code sessions from the dashboard with project presets and initial prompts
- **AI session summaries** — optional 2-3 sentence status summaries via any OpenAI-compatible API (DeepSeek, OpenAI, etc.)
- **Plan limits** — 5-hour and weekly usage for Claude Code and Codex in the header, and a Limits view with when each number was read, its pace against the reset, and its history. Where Antigravity CLI is set up, the Limits view also shows the Google account's Gemini quota. Readings are taken on a schedule and kept, so `/api/limits/snapshot` has them with no dashboard open. [Plan limits setup](SETUP.md#plan-limits-claude-code-codex-and-gemini)
- **Usage analytics** — sessions per week, tool counts, average duration, AI cost tracking
- **Project grouping** — organize sessions by project with collapsible stopped-session section
- **Works from any device** — access over your local network or remotely via Tailscale

## Quick Start

```bash
curl -fsSL https://raw.githubusercontent.com/charan1319/control-center/main/install.sh | bash
```

Open `http://localhost:7700`. Start a Claude Code session anywhere on your machine — it appears on the dashboard automatically.

Or install manually:

```bash
git clone https://github.com/charan1319/control-center.git
cd control-center
./install.sh
```

## How It Works

Claude Code fires shell hooks on lifecycle events (session start, stop, permission requests, tool use). The hook scripts POST to the Control Center server, which stores everything in SQLite and pushes updates to the browser over WebSocket. Browser terminals connect to tmux panes via node-pty, so you get a real terminal in your browser with full scrollback.

## Requirements

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview) CLI
- Node.js 20+
- tmux
- jq, curl (used by hook scripts)
- Linux or macOS (WSL works)

## Configuration

Copy `.env.example` to `.env` and edit as needed. Key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `CC_PORT` | `7700` | Server port |
| `DEEPSEEK_API_KEY` | _(empty)_ | API key for AI summaries (any OpenAI-compatible endpoint) |
| `CC_AI_SUMMARY` | `true` | Set `false` to disable AI summaries |
| `CC_GEMINI_ENABLED` | `false` | Offer Gemini CLI launches after installing and registering Gemini CLI |
| `CC_GEMINI_BIN` | `gemini` | Gemini CLI executable on the server’s `PATH` or an absolute path |
| `CC_ANTIGRAVITY_ENABLED` | `false` | Offer Antigravity CLI launches |
| `CC_ANTIGRAVITY_BIN` | `agy` | Antigravity CLI executable on the server’s `PATH` or an absolute path |
| `CC_LIMITS_CHECK_MINUTES` | `15` | Minutes between scheduled plan-limit checks (`0` = off) |
| `CC_LIMITS_CLAUDE_STALE_MINUTES` | `60` | A scheduled check asks Claude for its limits only when no reading is newer than this |
| `CC_LIMITS_CLAUDE_PROBE` | `true` | Set `false` to never spend a request on a Claude limit check |
| `CC_LIMITS_GEMINI` | follows `CC_ANTIGRAVITY_ENABLED` | Read the Google account's Gemini quota with `agy usage --json` on the same schedule |
| `CC_LOCAL_MODEL_SERVICE` | `local-coding-lab-llama-server.service` | On-demand llama.cpp user service for managed local OpenCode sessions |
| `CC_UNION_ALPHA_ENABLED` | `true` | Show/allow the temporary Union Alpha launch option |
| `CC_UNION_ALPHA_MODEL` | `opencode/union-alpha` | Cloud OpenCode model used by that option |

Local OpenCode sessions use isolated durable state beneath `data/local-opencode`. The dashboard starts the configured model service only when that session launches or resumes; **Pause GPU** verifies OpenCode and llama.cpp are idle, closes the TUI, and stops the service. Only one managed local session can own the GPU at a time.

Union Alpha sessions use a separate isolated state root beneath `data/cloud-opencode`, OpenCode's keyless cloud provider, and a random loopback control port. They never call the local model service and can run alongside the managed GPU session. Disable the option with `CC_UNION_ALPHA_ENABLED=false` or replace its temporary model id with `CC_UNION_ALPHA_MODEL`.

Collects basic usage statistics (session count, uptime) to help improve the tool. Disable with `CC_TELEMETRY=false` in `.env`.

See [SETUP.md](SETUP.md) for the full installation and configuration guide.

## Remote Access

Install [Tailscale](https://tailscale.com) on your server and any device you want to access it from. Then open `http://<tailscale-ip>:7700`. No port forwarding, no DNS configuration, no certificates to manage.

For browser microphone access on your phone, use the HTTPS address supplied by
[Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve). See
[Voice dictation in the setup guide](SETUP.md#voice-dictation-claude-code-and-codex)
for browser support, privacy, and sending behavior.

## Documentation

- [SETUP.md](SETUP.md) — full installation and configuration guide
