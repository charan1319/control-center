# Setup Guide

Complete instructions for getting Control Center running on a new machine.
Works on **Linux**, **macOS**, and **WSL2**.

---

## Quick Install (recommended)

The installer handles cloning, dependencies, hooks, and service setup:

```bash
curl -fsSL https://raw.githubusercontent.com/charan1319/control-center/main/install.sh | bash
```

Or if you already cloned the repo:

```bash
cd ~/control-center
./install.sh
```

The rest of this guide covers manual setup or explains what the installer does.

---

## Prerequisites

| Tool | Version | Purpose |
|------|---------|---------|
| Claude Code | any | The CLI tool this dashboard monitors ([install](https://docs.anthropic.com/en/docs/claude-code/overview)) |
| Node.js | 20+ | Server runtime |
| tmux | any | Terminal multiplexer for session management |
| jq | any | JSON processing in hook scripts |
| curl | any | HTTP requests in hook scripts |
| build-essential / Xcode CLI | -- | Compiling the `node-pty` native module |
| python3 | any | Required by `node-gyp` for native module compilation |
| git | any | Cloning the repository |

### Linux / WSL2

```bash
# System packages
sudo apt install -y tmux jq curl build-essential python3

# Node.js via nvm (recommended)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.0/install.sh | bash
source ~/.bashrc
nvm install 22 && nvm use 22
```

### macOS

```bash
# Xcode Command Line Tools (required for native compilation)
xcode-select --install

# System packages via Homebrew
brew install tmux jq curl

# Node.js via nvm (recommended)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.0/install.sh | bash
source ~/.zshrc
nvm install 22 && nvm use 22
```

### Verify

```bash
node --version   # v20.x.x or v22.x.x
tmux -V          # tmux 3.x
jq --version     # jq-1.x
```

---

## 1. Clone and Install

```bash
git clone https://github.com/charan1319/control-center.git ~/control-center
cd ~/control-center
npm install          # compiles node-pty — requires build-essential/Xcode CLI
npm test             # all tests should pass
```

---

## 2. Configure Environment (.env)

```bash
cp .env.example .env
```

Edit `.env` with your settings. The key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `CC_PORT` | `7700` | Server port |
| `CC_HOST` | `0.0.0.0` | Bind address |
| `CC_DB_PATH` | `./data/control-center.sqlite` | SQLite database path |
| `DEEPSEEK_API_KEY` | _(empty)_ | DeepSeek API key for AI session summaries |
| `CC_AI_SUMMARY` | `true` | Set `false` to disable AI summaries |
| `CC_SESSION_CLEANUP_DAYS` | `7` | Auto-delete stopped sessions after N days (0 = disabled) |

For web push notifications (requires HTTPS via Tailscale Serve):

```bash
# Generate VAPID keys once
npx web-push generate-vapid-keys
```

Then add to `.env`:
```env
VAPID_PUBLIC_KEY=<your public key>
VAPID_PRIVATE_KEY=<your private key>
VAPID_EMAIL=mailto:you@example.com
```

See `.env.example` for the full list of options with comments.

---

## 3. Project Presets (optional)

Create `data/projects.json` to populate the "New Session" dropdown with your project directories:

```bash
mkdir -p data
cat > data/projects.json << 'EOF'
[
  { "name": "My App",        "cwd": "/home/user/projects/my-app" },
  { "name": "Backend API",   "cwd": "/home/user/projects/backend" },
  { "name": "Control Center", "cwd": "/home/user/control-center" }
]
EOF
```

This file is gitignored (machine-local). Adjust paths to match your system.

---

## 4. Install Claude Code Hooks

Hook scripts report session events to the Control Center server.

**Automated (recommended):** The installer handles this. Run `./install.sh` if you haven't already.

**Manual:**

```bash
# Deploy hook scripts
mkdir -p ~/.claude/hooks
cp hooks/cc-report.sh ~/.claude/hooks/cc-report.sh
cp hooks/cc-heartbeat.sh ~/.claude/hooks/cc-heartbeat.sh
chmod +x ~/.claude/hooks/cc-report.sh ~/.claude/hooks/cc-heartbeat.sh
```

Then add to `~/.claude/settings.json` under `"hooks"`:

```json
{
  "hooks": {
    "SessionStart":      [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "Stop":              [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "Notification":      [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "UserPromptSubmit":  [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "Elicitation":       [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "ElicitationResult": [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "PreToolUse":        [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "PostToolUseFailure": [{ "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }],
    "PostToolUse": [
      { "matcher": "Bash|Write|Edit|MultiEdit", "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-heartbeat.sh", "timeout": 5 }] },
      { "matcher": "AskUserQuestion", "hooks": [{ "type": "command", "command": "~/.claude/hooks/cc-report.sh" }] }
    ]
  }
}
```

**Non-default port:** If you changed `CC_PORT` in `.env`, add this to your shell profile (`~/.bashrc` or `~/.zshrc`) so hook scripts reach the server:

```bash
export CC_SERVER_URL=http://127.0.0.1:YOUR_PORT
```

### Optional Gemini CLI

Gemini CLI sessions support dashboard launch, terminal and text input, live transcript and preview, and recovery after a host restart when Gemini still has the saved conversation. Tool approvals appear in the Gemini terminal. Gemini quota and cost reporting and voice input are outside this integration.

1. Install `@google/gemini-cli` as the user who runs Control Center. Start `gemini` in a project directory and configure that user’s authentication. Google supports Code Assist Standard and Enterprise and paid API access for Gemini CLI. Individual Google AI subscriptions use Antigravity CLI. [Install Gemini CLI](https://geminicli.com/docs/get-started/installation/) · [Authentication](https://geminicli.com/docs/get-started/authentication/) · [Google’s transition announcement](https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)
2. In the Control Center checkout, run `python3 hooks/register-gemini-hooks.py`. This adds session, turn, and tool reporting to Gemini’s user settings. If you use a custom Gemini home, run the installer with the same `GEMINI_CLI_HOME` used by Gemini CLI, or pass `--settings /absolute/path/to/settings.json`.
3. Set `CC_GEMINI_ENABLED=true` in Control Center’s `.env`. Set `CC_GEMINI_BIN` to the absolute executable path if the service’s `PATH` does not include it. Configure Google credentials through Gemini CLI, for example in its user `.gemini/.env` for API-key authentication.
4. Restart Control Center and choose **Gemini CLI** in **New Session**. Use **Terminal** to answer folder-trust prompts or complete authentication. For a manually launched Gemini session in tmux, set `CC_SERVER_URL` if your server uses a non-default address. For a headless run inside tmux, use `CC_SKIP_REPORT=1` to omit dashboard tracking.

To remove the Gemini hooks, run `python3 hooks/register-gemini-hooks.py --remove`. Set `CC_GEMINI_ENABLED=false` to hide new launches and disable dashboard recovery.

### Antigravity CLI with Google sign-in

Use Antigravity CLI (`agy`) for a personal Google account on the Free, Pro, or Ultra plan. Antigravity stores the sign-in under the Linux user running the CLI. [Google’s authentication guide](https://antigravity.google/docs/install/?tab=cli)

1. SSH into the Control Center host as the Linux user who runs Control Center. Install `agy` using Google’s installer. [Official download](https://antigravity.google/download/)

   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ~/.local/bin/agy --version
   ```

2. Start the browser sign-in flow from SSH. Open the URL in your browser, sign in with your personal Google account, and paste the authorization code back into the SSH terminal. Verify the saved login with `~/.local/bin/agy login --status`. If your installation lacks the `login` subcommand, run `~/.local/bin/agy` from SSH to start the flow. [Remote SSH sign-in](https://antigravity.google/docs/install/?tab=cli#remote-ssh-oauth-flow)

   ```bash
   ~/.local/bin/agy login --no-browser
   ```

3. From the Control Center checkout, run `python3 hooks/register-antigravity-hooks.py`. The script adds Control Center reporting to `~/.gemini/config/hooks.json` and preserves your other hooks. [Antigravity hook configuration](https://antigravity.google/docs/hooks/#managing-hooks-in-antigravity-cli)
4. Add `CC_ANTIGRAVITY_ENABLED=true` to Control Center’s `.env`. If the service’s `PATH` does not include `agy`, set `CC_ANTIGRAVITY_BIN` to its absolute path, for example `/home/your-user/.local/bin/agy`. Run `npm run build`, restart Control Center, and select **Antigravity CLI** in **New Session**.
   With `CC_ANTIGRAVITY_ENABLED=true`, Control Center also reads the account's Gemini quota on a timer and shows it in the Limits view. [Gemini quota](#gemini-quota-through-antigravity-cli)
5. If Antigravity is waiting for setup or its first prompt, open **Terminal** on the pending launch card. The session card appears when Antigravity reports the conversation. Use **Terminal** to approve tools and run `/model` to choose a Gemini model available to your account. [Antigravity CLI commands](https://antigravity.google/docs/cli/reference/)

For a manually launched `agy` session inside tmux, run it in its own tmux session and set `CC_SERVER_URL` if your Control Center uses a non-default address. Set `CC_SKIP_REPORT=1` for headless runs inside tmux. To remove the hooks, run `python3 hooks/register-antigravity-hooks.py --remove`.

---

## 5. Start the Server

### Manual start (in tmux)

```bash
cd ~/control-center
tmux new-session -d -s cc-server 'npm start; exec bash'
```

### Auto-start with systemd (Linux / WSL2)

```bash
mkdir -p ~/.config/systemd/user

cat > ~/.config/systemd/user/control-center.service << EOF
[Unit]
Description=Control Center -- Claude Code dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=$HOME/control-center
ExecStart=$(command -v node) --env-file-if-exists=.env server.js
Restart=on-failure
RestartSec=5s
Environment=HOME=$HOME

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now control-center.service
systemctl --user status control-center.service
```

### Auto-start with launchd (macOS)

The installer generates `~/Library/LaunchAgents/com.control-center.plist` automatically.
To manage it manually:

```bash
# Load (start)
launchctl load ~/Library/LaunchAgents/com.control-center.plist

# Unload (stop)
launchctl unload ~/Library/LaunchAgents/com.control-center.plist

# View logs
tail -f ~/.control-center.log
```

---

## 6. Verify End-to-End

```bash
# 1. Check the server is responding
curl -s http://localhost:7700/api/info

# 2. Open the dashboard in your browser
#    http://localhost:7700

# 3. Start a Claude Code session in any project directory
#    The session should appear on the dashboard within seconds

# 4. Click "Terminal" on a session card to connect to the tmux pane

# 5. Run a tool in Claude — the heartbeat should update the card status
```

---

## 7. Remote Access via Tailscale

Tailscale creates a private network so you can access the dashboard from any device.

```bash
# Install Tailscale
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up

# Get your Tailscale IP
tailscale ip -4
```

Access from any device on your Tailscale network:
- Browser: `http://<tailscale-ip>:7700`
- Phone: Install the Tailscale app (iOS/Android), sign in with the same account

For HTTPS (required for web push notifications), use [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve):

```bash
tailscale serve --bg 7700
```

---

## 8. Phone App (PWA)

Control Center works as a Progressive Web App — you can install it on your phone's home screen for an app-like experience with no browser chrome.

**On your phone:**
1. Set up Tailscale (see above) so your phone can reach the server
2. Open `http://<tailscale-ip>:7700` in your phone's browser
3. **iOS Safari:** Tap the share button → "Add to Home Screen"
4. **Android Chrome:** Tap the three-dot menu → "Add to Home screen" (or "Install app")

The dashboard is optimized for mobile with touch-friendly buttons and an input bar for typing commands.

---

## 9. Push Notifications

Get notified on your phone when a session needs permission approval.

**Requirements:** HTTPS (needed for browser push) — use Tailscale Serve:
```bash
tailscale serve --bg 7700
```

**Setup:**
1. Generate VAPID keys:
   ```bash
   cd ~/control-center
   npx web-push generate-vapid-keys
   ```
2. Add the keys to `.env`:
   ```env
   VAPID_PUBLIC_KEY=<your public key>
   VAPID_PRIVATE_KEY=<your private key>
   VAPID_EMAIL=mailto:you@example.com
   ```
3. Restart the server: `systemctl --user restart control-center`
4. Open the dashboard via HTTPS (`https://<tailscale-hostname>`)
5. Click the bell icon in the header to enable notifications
6. Allow notifications when your browser prompts

You'll now get push notifications when a session needs permission approval or Claude needs an answer or option selection. Questions still notify in full auto mode. The session shows **Answer needed**; open its **Terminal** tab to respond. Duplicate hook events for the same question produce one alert.

---

## Voice Dictation (Claude Code and Codex)

Open a Claude Code or Codex session and tap the microphone beside the message
field. Allow microphone access, dictate, tap Stop, review or edit the draft,
then press Send. Existing typed text is preserved. Saying “send it” or “send
message” adds those words to the draft; it never submits a message. Dictation
stops when you edit the draft, switch sessions or tabs, or hide the page. A
recording is limited to one minute; tap the microphone again to append more.

Use the private HTTPS address from Tailscale Serve on phones and other remote
devices. A plain HTTP LAN or Tailscale IP address does not provide the secure
browser context needed for microphone access. Local development at `localhost`
is the browser exception. Enable Serve using the existing remote-access setup,
then open its `https://…ts.net` address.

Dictation uses the browser's speech recognition service. Support varies by
browser and device; if unavailable, the UI explains the limitation and ordinary
typing remains available. The browser may send audio to its recognition
provider. Control Center does not add an audio API key, record audio files, or
promise that recognition runs entirely on your device. No read-aloud feature
is included.

A draft containing dictated text must be sent manually, so scheduling is
disabled for that draft. Sending it checks that the selected tmux target still
matches, the expected CLI is running in the foreground, and its empty input
prompt is ready. Permission dialogs, busy or unknown states, shells, and
changed targets are rejected; your draft remains available to review. Voice
input cannot grant permission or change approval settings. These terminal
checks reduce accidental delivery risk; they cannot make a CLI exit atomic
with a terminal send.

Dictated messages must be a single line without tabs or control characters;
edit any line breaks before sending. The live process check currently requires
Linux `/proc`, as used by this WSL setup. If the terminal layout cannot be
verified, sending is blocked and the draft is retained.

Frontend and backend must both be updated. If the browser reports that the
server needs an update, rebuild and safely restart Control Center. The client
refuses a dictated send when the server does not advertise voice input checks.
Before restarting, verify that the tmux server and agent processes are outside
`control-center.service`'s cgroup, as described in `update.sh`.

---

## Plan Limits (Claude Code, Codex and Gemini)

The header shows how much of the 5-hour and weekly windows Claude Code and
Codex have used. **Pace & history** (or **Details** on a wide screen) opens the
Limits view: each window with the time it was read and what it was read from,
where it will end at the current rate, and the line it has followed since it
opened. Where Antigravity CLI is set up, the Limits view has a Gemini card too
(see [Gemini quota](#gemini-quota-through-antigravity-cli)); the header stays
with the two CLIs.

The server takes readings on a timer and keeps them in the database, so the
numbers are there with no dashboard open:

```bash
curl -s http://127.0.0.1:7700/api/limits/snapshot | jq '.providers.claude.windows'
```

Where a reading comes from:

| Source | What it is | Cost |
|--------|------------|------|
| Claude Code status line | The `rate_limits` block Claude Code gives a status line script after every reply in an interactive session. Both windows. Pro, Max and Ultra plans. | None |
| Headless check | One `claude -p` run with no tools, the cheapest model and a one-line prompt, read for its `rate_limit_event`. Run by the timer only when no Claude reading is newer than `CC_LIMITS_CLAUDE_STALE_MINUTES`. It starts in an empty folder, `~/.cache/control-center/limits-probe`, so no project's instructions or hooks load. | One tiny request against your plan. It also starts a 5-hour window if none is running. |
| `codex app-server` | The Codex CLI's own `account/rateLimits/read`. Needs Codex signed in with ChatGPT. | None |
| Codex session file | The windows Codex records in its rollouts, as of the last time it ran. Used when `codex app-server` gives no answer. | None |
| Usage endpoint | What the header's on-demand reader fetched (see `CC_CLAUDE_LIMITS_API` in `.env.example`). Recorded when that reader runs; the timer never calls it. | None |
| `agy usage --json` | The Antigravity CLI's own quota command, for the Google account signed in on the server. Weekly on Free and AI Plus plans; five-hour and weekly on Pro and Ultra. Off unless Antigravity is set up. | None |

The header keeps its own on-demand reader. Where that reader has no percentages
for a CLI (for example with `CC_CLAUDE_LIMITS_API=false`, or when its endpoint
asks for a new sign-in), the header shows the kept reading instead, with the
time it was read, as long as that reading is recent.

### Turn on the status line

`./install.sh` offers this. On an existing install:

```bash
cp hooks/cc-statusline.sh ~/.claude/hooks/cc-statusline.sh
chmod +x ~/.claude/hooks/cc-statusline.sh
python3 hooks/register-claude-statusline.py ~/.claude/hooks/cc-statusline.sh ~/.claude/settings.json
```

Claude Code has one status line. If you already have one, it keeps working: its
command is saved to `~/.claude/hooks/cc-statusline.next` and run after the
limits are reported, so the terminal shows what it showed before. If you have
none, the script prints the model and the two percentages. Sessions pick the
change up when they next start. To undo it:

```bash
python3 hooks/register-claude-statusline.py --remove ~/.claude/hooks/cc-statusline.sh ~/.claude/settings.json
```

If you later replace the status line with `/statusline` in Claude Code, the
reports stop; run the register command again to put the script back in front.

### Gemini quota (through Antigravity CLI)

A personal Google account (Free, AI Plus, Pro or Ultra) runs Gemini through
Antigravity CLI, so that is where its quota is reported. Once
[Antigravity is set up](#antigravity-cli-with-google-sign-in) and
`CC_ANTIGRAVITY_ENABLED=true`, the timer runs `agy usage --json` with the other
checks and the Limits view gains a **Gemini** card. The command starts no
conversation and sends nothing to a model, so a check uses no quota. It starts
in the same empty folder as the Claude check.

```bash
agy usage --json          # what the check runs; needs Antigravity CLI 1.5.22 or newer
curl -s http://127.0.0.1:7700/api/limits/snapshot | jq '.providers.gemini'
```

- `providers.gemini` is always in the snapshot. Until Antigravity is set up it
  has no windows and `check.enabled` is `false`.
- The account's shared Gemini quota is the pair of windows with no `scope`.
  Other model groups Antigravity reports, such as its Claude and GPT models,
  are kept as separate windows named after the group.
- The card says why when there is no number: `agy` is not on the service's
  `PATH` (set `CC_ANTIGRAVITY_BIN`), it is signed out (`agy login`), it is older
  than 1.5.22 (`agy update`), or it is signed in with a Gemini API key, which
  has no account quota.
- Set `CC_LIMITS_GEMINI=false` to keep Antigravity sessions without the quota
  check, or `CC_LIMITS_GEMINI=true` to read quota without offering sessions.

Google documents the command but not its JSON, so the fields are read as
third-party tools read them today and anything unrecognised is left out. The
plan's name and AI credits are not read. Gemini CLI itself (API key or Code
Assist sign-in) has no account quota to report.

### Settings

All optional, in `.env` (see `.env.example` for the full notes):

| Variable | Default | Effect |
|----------|---------|--------|
| `CC_LIMITS_CHECK_MINUTES` | `15` | Minutes between scheduled checks. `0` turns the timer off. |
| `CC_LIMITS_CLAUDE_STALE_MINUTES` | `60` | The timer asks Claude only when no reading is newer than this (minimum 10). Higher means fewer requests. |
| `CC_LIMITS_CLAUDE_PROBE` | `true` | `false` never spends a request: Claude readings then come from the status line only. |
| `CC_LIMITS_CODEX_APP_SERVER` | `true` | `false` reads Codex from its session files only. |
| `CC_LIMITS_GEMINI` | follows `CC_ANTIGRAVITY_ENABLED` | `true` or `false` turns the Gemini quota check on or off whatever that setting says. |
| `CC_CLAUDE_BIN`, `CC_CODEX_BIN`, `CC_ANTIGRAVITY_BIN` | `claude`, `codex`, `agy` | Full paths, when the service's `PATH` does not include the CLIs. |

Headless checks that return no limits are spaced out on their own (two tries,
then one every six hours, then one a day), and none is made while a window is
already at its limit. **Check now** on the Claude card runs one regardless.

The view shows no number it does not have. A window that has reset since it was
read is marked as such, and a failed source leaves the last reading in place
with its age and the reason. Claude's banked limit resets and Claude Duet
credit are not reported by Claude Code, so they are not shown; banked Codex
resets appear when `codex app-server` includes them.

---

## Jobs

Use the job wrapper when starting a long command whose process, exit receipt,
log, and declared result files should remain visible in the session's Jobs tab.
Run it from the command's intended working directory while Control Center is
available on its loopback address:

```bash
node /absolute/path/to/control-center/scripts/cc-job.js run \
  --session SESSION_ID \
  --title "Descriptive job title" \
  --output /absolute/path/to/result.csv \
  -- command --flag value
```

Repeat `--output PATH` for each expected result. These are explicit file paths,
not claims that the command produced valid scientific results. Existing files
appear in the session's Results tab. The wrapper passes the command and its
arguments directly without a shell, captures output in its registered log, and
returns the command's exit status.

The wrapper stays in the foreground and does not detach itself. For a job that
must outlive the current shell, start the wrapper in an existing tmux pane or
use your normal `nohup` setup. The dashboard can also attach a read-only tracker
to an already running PID, but that tracker cannot recover the process's exit
code or signal after it disappears. Removing a tracker leaves its process,
logs, receipts, and output files untouched. Job tracking never launches, stops,
retries, or interprets an attached process automatically. The explicit wrapper
refuses to start a command if registration fails; if its running receipt cannot
be initialized, it ends only the command it just spawned and records a runner
failure.

---

## Saved Drafts and Panels

Each browser remembers unsent session drafts and the left/right panel selections.
It retains up to 50 recent drafts within a bounded storage budget.
Drafts include typed text, finalized dictation and references to uploaded
attachments. Reloading restores them without starting the microphone or sending
a message. Successful sending or scheduling clears the submitted draft; failed
sends keep it available for editing.

Storage is local to that browser and address, so drafts do not sync between a
phone and laptop or between the HTTP and HTTPS addresses. Clearing site data
removes them. If browser storage is unavailable, the current page remains usable.
Uploaded files remain on the server; restoring a reference does not upload a
second copy. Dictated drafts retain their original session target and still pass
the live voice checks when you press Send.

## Results

The Results tab collects files offered by the assistant with a `Download:` line,
files you pin by path, and outputs explicitly declared by registered jobs. Code
edits and files mentioned inside code examples are not automatically cataloged.
Recent offers appear first while older transcript offers are indexed in bounded
passes. Pins and catalog entries remain available after a server restart.

Paths are resolved from the session's working directory. The shelf checks the
current file's size and modified time, and marks missing or unreadable files as
unavailable. Downloads use the existing session download endpoint. These are
live server files, so replacing a file changes what its download returns;
the shelf does not make historical copies. Unpinning removes only the pin and
never deletes the file. An offered or declared job output remains listed after
its pin is removed.

## Troubleshooting

### Sessions not appearing on the dashboard

1. Check hooks are installed:
   ```bash
   ls ~/.claude/hooks/
   ```
2. Check hooks are registered:
   ```bash
   cat ~/.claude/settings.json | python3 -m json.tool | grep cc-report
   ```
3. Test a hook manually:
   ```bash
   echo '{"hook_event_name":"SessionStart","session_id":"test-123","cwd":"/tmp"}' | ~/.claude/hooks/cc-report.sh
   ```
4. Check the server is running:
   ```bash
   curl http://localhost:7700/api/sessions
   ```

### Terminal won't connect

- The session needs a tmux target linked. Click "Link tmux" on the session card.
- Check tmux sessions exist: `tmux ls`
- Auto-linking happens on SessionStart. Start a fresh `claude` session to trigger it.

### node-pty compilation error

- Linux: `sudo apt install -y build-essential python3`
- macOS: `xcode-select --install`
- Then: `npm rebuild node-pty`

### Port already in use

```bash
# Check what's using the port
ss -tlnp | grep 7700    # Linux
lsof -i :7700           # macOS

# Change port in .env
# CC_PORT=7800
# Don't forget to also set CC_SERVER_URL in your shell profile
```

### Service won't start (systemd)

```bash
# Check status and logs
systemctl --user status control-center.service
journalctl --user -u control-center.service -f

# Restart
systemctl --user restart control-center.service
```

### WSL-specific: systemd not available

If `systemctl` is not available in your WSL distribution, enable systemd:

```bash
# Add to /etc/wsl.conf
sudo tee -a /etc/wsl.conf << 'EOF'
[boot]
systemd=true
EOF
```

Then restart WSL from PowerShell: `wsl --shutdown` and reopen your terminal.

## Project checkpoints, handoffs and reported progress

Use **Checkpoint** beside a project heading to save its objective, completed work,
remaining steps, constraints and absolute document references. Saving also
captures that project's available CLI usage counters. Saved state survives server
restarts. Concurrent saves use revision checks; a stale editor retains its draft
and offers an explicit reload instead of overwriting a newer checkpoint.

**Prepare handoff** combines the saved checkpoint with current sessions,
registered running jobs and reported milestones. Review and edit the generated
text, then copy it into the destination session. Preparing or copying a handoff
does not submit a message or launch another agent. The checkpoint's date and
sources are included; recorded completion is not scientific acceptance.

Pulse now selects recent entries within its context budget and preserves a
dated user note. Saved checkpoint context is included in project launch context
and explicit Pulse sync. Historical Pulse entries remain intact.

Each session's **Progress** tab shows explicitly reported milestones and a
separate usage checkpoint. Reports can be edited in the browser or published by
an agent using the local helper. Reporting instructions can be copied from this
tab; existing agents do not discover milestones automatically.

Example session report JSON:

```json
{
  "objective": "Produce and review the analysis report",
  "note": "The computation is running; review remains outstanding.",
  "milestones": [
    {"id": "prepare", "title": "Prepare inputs", "status": "done", "evidence_path": "/absolute/path/to/input-manifest.json"},
    {"id": "compute", "title": "Run computation", "status": "working"},
    {"id": "review", "title": "Review results", "status": "pending"}
  ]
}
```

Run from the machine hosting Control Center, using the installation's absolute
path and the intended session ID:

```bash
node /absolute/path/to/control-center/scripts/cc-progress.js session \
  --session SESSION_ID --file /absolute/path/to/progress.json
```

The helper reads the current revision and performs one update; it does not retry
a conflict. A project checkpoint can similarly be published with `project
--project "Project Name" --file /absolute/path/to/checkpoint.json`. Its JSON fields
are `objective`, `completed`, `remaining`, `constraints` (strings), and `documents`
(an array of `{ "path": "/absolute/path", "label": "Current plan" }`).

### Job counters and machine resources

Jobs displays explicit reported counters and the log file's last modification
time. A command launched by `cc-job run` receives `CC_JOB_ID` and
`CC_JOB_SESSION_ID`; it can report progress with:

```bash
node /absolute/path/to/control-center/scripts/cc-job.js progress \
  --session "$CC_JOB_SESSION_ID" --job "$CC_JOB_ID" \
  --completed 12 --total 40 --unit recordings --message "Processing recording 13"
```

Counters do not change a job's process status or certify its output. Runtime and
log silence are not used to invent a percentage, ETA or stalled status.

The Jobs tab samples host CPU, RAM, disk and available NVIDIA GPU metrics on
demand, with a shared five-second cache. The first CPU observation needs a second
sample to calculate utilization. Unsupported or unavailable metrics remain
unknown. Sampling does not start, pause or terminate workloads, and host readings
are not attributed to an individual job.

### Delegate models and usage comparisons

The working-agent list displays each worker's own reported model, preferring its
transcript over metadata or registration. The badge's tooltip identifies the
source; an unavailable model is shown as unknown.

Use **Save usage checkpoint** in Progress to compare subsequent available CLI
counters with a saved session baseline. Project checkpoint saves capture a
project baseline too. Counter resets, accounting source changes, missing data,
unpriced models and changed price tables produce explicit unavailable or partial
comparisons. Token coverage follows the existing CLI counters; the view does not
claim complete per-worker accounting. Estimated API costs are distinct from
subscription charges and the account quota displays.
