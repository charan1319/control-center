#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "Pulling latest changes..."
git pull --ff-only || { echo "Cannot fast-forward — manual intervention needed"; exit 1; }

echo "Installing dependencies..."
npm install --silent

echo "Building frontend..."
cd "$(dirname "$0")" && npm run build

echo "Deploying hook scripts..."
HOOKS_DIR="$HOME/.claude/hooks"
mkdir -p "$HOOKS_DIR"
for h in cc-report.sh cc-heartbeat.sh; do
  # A symlink into this checkout is already live; copying onto it would only
  # rewrite the source file through the link.
  if [[ -L "$HOOKS_DIR/$h" ]]; then continue; fi
  cp "hooks/$h" "$HOOKS_DIR/$h"
  chmod +x "$HOOKS_DIR/$h"
done
# The status line script is refreshed only where it is already installed:
# turning it on is a choice made in install.sh (or by hand, see SETUP.md).
if [[ -f "$HOOKS_DIR/cc-statusline.sh" && ! -L "$HOOKS_DIR/cc-statusline.sh" ]]; then
  cp "hooks/cc-statusline.sh" "$HOOKS_DIR/cc-statusline.sh"
  chmod +x "$HOOKS_DIR/cc-statusline.sh"
fi
# Register any lifecycle events added since the last install (idempotent)
if command -v python3 >/dev/null 2>&1; then
  python3 hooks/register-claude-hooks.py "$HOOKS_DIR/cc-report.sh" "$HOOKS_DIR/cc-heartbeat.sh" "$HOME/.claude/settings.json" \
    || echo "Could not update hook registration in ~/.claude/settings.json (continuing)"
else
  echo "python3 not found: hook events were not re-registered (run install.sh once python3 is available)"
fi

# A tmux server that was started from inside control-center.service lives in
# the service's cgroup, so restarting the service would kill it and every agent
# session it hosts. (Newer Control Center starts tmux in its own scope, so this
# only applies until that older tmux server exits.)
tmux_server_in_service_cgroup() {
  local pid
  pid=$(tmux display-message -p '#{pid}' 2>/dev/null) || return 1   # no tmux server: safe
  grep -q 'control-center.service' "/proc/$pid/cgroup" 2>/dev/null
}

echo "Restarting server..."
if tmux_server_in_service_cgroup; then
  echo "NOT restarting: the running tmux server (and every agent session inside it) belongs to"
  echo "control-center.service's cgroup, so a restart would kill those sessions."
  echo "If the service runs with --watch the new code is already live; otherwise run"
  echo "  systemctl --user restart control-center.service"
  echo "once no agent sessions are running."
# Try systemd first, then launchd, then just inform
elif systemctl --user restart control-center.service 2>/dev/null; then
  echo "Server restarted via systemd"
elif launchctl kickstart -k gui/$(id -u)/com.control-center 2>/dev/null; then
  echo "Server restarted via launchd"
else
  echo "Could not auto-restart. Please restart the server manually."
fi

echo "Update complete!"
