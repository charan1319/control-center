#!/usr/bin/env bash
# Start a cloud OpenCode session with Control-Center-owned durable state. This
# runner deliberately has no local-provider config and never starts or stops a
# model service: Union Alpha is served by OpenCode's keyless cloud provider.
set -euo pipefail

: "${CC_OPENCODE_SESSION_DIR:?Control Center did not provide an OpenCode session directory}"
: "${CC_OPENCODE_PORT:?Control Center did not provide an isolated OpenCode port}"
if [[ ! "$CC_OPENCODE_PORT" =~ ^[0-9]+$ ]] \
  || (( CC_OPENCODE_PORT < 1024 || CC_OPENCODE_PORT > 65535 || CC_OPENCODE_PORT == 4096 )); then
  echo "Cloud OpenCode received an unsafe control port: $CC_OPENCODE_PORT" >&2
  exit 1
fi

OPENCODE_BIN="${CC_OPENCODE_BIN:-/home/zapperz/local-coding-lab/frontend/node_modules/.bin/opencode}"
OPENCODE_MODEL="${CC_OPENCODE_MODEL:-opencode/union-alpha}"

if [[ ! -x "$OPENCODE_BIN" ]]; then
  echo "Cloud OpenCode binary is not executable: $OPENCODE_BIN" >&2
  exit 127
fi

mkdir -p "$CC_OPENCODE_SESSION_DIR/config" "$CC_OPENCODE_SESSION_DIR/data" \
  "$CC_OPENCODE_SESSION_DIR/state" "$CC_OPENCODE_SESSION_DIR/cache"

export XDG_CONFIG_HOME="$CC_OPENCODE_SESSION_DIR/config"
export XDG_DATA_HOME="$CC_OPENCODE_SESSION_DIR/data"
export XDG_STATE_HOME="$CC_OPENCODE_SESSION_DIR/state"
export XDG_CACHE_HOME="$CC_OPENCODE_SESSION_DIR/cache"
export OPENCODE_DISABLE_AUTOUPDATE=true

# Do not inherit the lab's local-only profile (enabled_providers=["local"]).
# The isolated XDG config starts clean; -m pins the temporary cloud model.
unset OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT OPENCODE_CONFIG_DIR

# Control Center asks the kernel for this ephemeral port immediately before
# launch. It must never share the fixed 4096 local-GPU control port.
exec "$OPENCODE_BIN" --hostname 127.0.0.1 --port "$CC_OPENCODE_PORT" --model "$OPENCODE_MODEL" "$@"
