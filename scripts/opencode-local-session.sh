#!/usr/bin/env bash
# Start OpenCode with durable, Control-Center-owned state for exactly one local
# session. The model server is intentionally external: this client does not
# claim or stop GPU resources itself.
set -euo pipefail

: "${CC_LOCAL_SESSION_DIR:?Control Center did not provide a local session directory}"

LAB="${CC_LOCAL_MODEL_LAB:-/home/zapperz/local-coding-lab}"
PROFILE_FILE="${CC_LOCAL_MODEL_PROFILE_FILE:-$LAB/audit/current-profile.txt}"
OPENCODE_BIN="${CC_LOCAL_OPENCODE_BIN:-$LAB/frontend/node_modules/.bin/opencode}"
OPENCODE_CONFIG_DIR="${CC_LOCAL_OPENCODE_CONFIG_DIR:-$LAB/configs/opencode-isolated}"

if [[ ! -x "$OPENCODE_BIN" ]]; then
  echo "Local OpenCode binary is not executable: $OPENCODE_BIN" >&2
  exit 127
fi
if [[ ! -r "$PROFILE_FILE" ]]; then
  echo "Local model profile pointer is unavailable: $PROFILE_FILE" >&2
  exit 1
fi

PROFILE="$(<"$PROFILE_FILE")"
CONFIG="$PROFILE/opencode.json"
if [[ ! -r "$CONFIG" ]]; then
  echo "Local OpenCode profile is unavailable: $CONFIG" >&2
  exit 1
fi

mkdir -p "$CC_LOCAL_SESSION_DIR/config" "$CC_LOCAL_SESSION_DIR/data" \
  "$CC_LOCAL_SESSION_DIR/state" "$CC_LOCAL_SESSION_DIR/cache"

export XDG_CONFIG_HOME="$CC_LOCAL_SESSION_DIR/config"
export XDG_DATA_HOME="$CC_LOCAL_SESSION_DIR/data"
export XDG_STATE_HOME="$CC_LOCAL_SESSION_DIR/state"
export XDG_CACHE_HOME="$CC_LOCAL_SESSION_DIR/cache"
export OPENCODE_CONFIG_DIR
export OPENCODE_CONFIG="$CONFIG"
export OPENCODE_DISABLE_AUTOUPDATE=true
unset OPENCODE_CONFIG_CONTENT

# The TUI starts an authenticated loopback control server at this address. The
# Control Center reads only its health/status endpoints to reject an unsafe
# pause in the middle of an agent/tool loop; no browser is exposed to it.
exec "$OPENCODE_BIN" --hostname "${CC_LOCAL_OPENCODE_HOST:-127.0.0.1}" \
  --port "${CC_LOCAL_OPENCODE_PORT:-4096}" "$@"
