#!/usr/bin/env bash
# Claude Code hook — reports lifecycle events to the control center.
# Used for lifecycle, notification, prompt, and selected tool events registered
# by register-claude-hooks.py.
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
  'def bounded($limit):
     if type == "string" then .[0:$limit] else null end;
  {
  event: .hook_event_name,
  session_id: .session_id,
  cwd: .cwd,
  transcript_path: .transcript_path,
  tool_name: (.tool_name // null),
  tool_input: (.tool_input // null),
  tool_use_id: ((.tool_use_id // null) | bounded(512)),
  request_id: ((.request_id // null) | bounded(512)),
  permission_suggestions: (.permission_suggestions // null),
  notification_type: ((.notification_type // null) | bounded(128)),
  message: ((.message // null) | bounded(4000)),
  title: ((.title // null) | bounded(500)),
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

# Post to server with retry logic. PermissionRequest and Notification events
# require attention, so a missed POST must get the same bounded retry window.
RESPONSE=""
MAX_ATTEMPTS=3
for attempt in $(seq 1 $MAX_ATTEMPTS); do
  RESPONSE=$(curl --fail -sS --max-time 10 \
    -X POST "$CC_SERVER/api/hooks" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD" 2>/dev/null) && break
  if { [ "$EVENT" != "PermissionRequest" ] && [ "$EVENT" != "Notification" ]; } \
      || [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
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
