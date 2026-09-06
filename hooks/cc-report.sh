#!/usr/bin/env bash
# Claude Code hook — reports lifecycle events to the control center.
# Used for: SessionStart, SessionEnd, Stop, PermissionRequest, Notification,
#           SubagentStart, SubagentStop, TeammateIdle
set -euo pipefail

# Skip reporting for headless/batch runs that shouldn't appear in the dashboard
[ "${CC_SKIP_REPORT:-0}" = "1" ] && exit 0

# Server URL — override with CC_SERVER_URL if using a non-default port
CC_SERVER="${CC_SERVER_URL:-http://127.0.0.1:7700}"

INPUT=$(cat)

# If running inside tmux, capture the session name for unambiguous linking
TMUX_SESSION_NAME=""
if [ -n "${TMUX:-}" ]; then
  TMUX_SESSION_NAME=$(tmux display-message -p '#S' 2>/dev/null || true)
fi

PAYLOAD=$(echo "$INPUT" | jq -c \
  --arg tmux_session "$TMUX_SESSION_NAME" \
  '{
  event: .hook_event_name,
  session_id: .session_id,
  cwd: .cwd,
  transcript_path: .transcript_path,
  tool_name: (.tool_name // null),
  tool_input: (.tool_input // null),
  permission_suggestions: (.permission_suggestions // null),
  source: (.source // null),
  model: (.model // null),
  stop_hook_active: (.stop_hook_active // false),
  agent_id: (.agent_id // null),
  parent_session_id: (.parent_session_id // null),
  reason: (.reason // null),
  task_description: (.task_description // null),
  last_assistant_message: ((.last_assistant_message // null) | if . == null then null else .[0:4000] end),
  timestamp: (now | todate),
  tmux_session: (if $tmux_session != "" then $tmux_session else null end)
}' 2>/dev/null) || { echo "cc-report: jq parse failed" >&2; exit 0; }

# Extract event name for conditional response handling
EVENT=$(echo "$PAYLOAD" | jq -r '.event' 2>/dev/null || true)

# Post to server with retry logic — PermissionRequest events are critical
# (a missed POST means the dashboard never shows the permission prompt).
RESPONSE=""
MAX_ATTEMPTS=3
for attempt in $(seq 1 $MAX_ATTEMPTS); do
  RESPONSE=$(curl -sS --max-time 10 \
    -X POST "$CC_SERVER/api/hooks" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD" 2>/dev/null) && break
  # Only retry for PermissionRequest — other events are less critical
  if [ "$EVENT" != "PermissionRequest" ] || [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
    exit 0
  fi
  sleep 2
done

# For PermissionRequest: if the server says auto_approve, tell Claude Code to approve
# so the TUI permission dialog is never shown. Claude Code validates this output as
# hookSpecificOutput.decision.behavior ("allow" | "deny"); the older top-level
# {"decision":"approve"} form is ignored for PermissionRequest hooks.
if [ "$EVENT" = "PermissionRequest" ]; then
  AUTO=$(echo "$RESPONSE" | jq -r '.auto_approve' 2>/dev/null || true)
  if [ "$AUTO" = "true" ]; then
    echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'
  fi
fi
