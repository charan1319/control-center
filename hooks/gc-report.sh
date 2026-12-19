#!/usr/bin/env bash
# Observational Gemini CLI hooks. Never returns flow-control or permission output.
# Opt in with register-gemini-hooks.py; headless runs in tmux can set CC_SKIP_REPORT=1.
set -uo pipefail

[ "${CC_SKIP_REPORT:-0}" = "1" ] && exit 0

# A native hook's stdin is a pipe even in interactive mode. Only report when its
# originating tmux pane is known; do not guess using the active client/session.
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
TMUX_SESSION_NAME=$(tmux display-message -p -t "$TMUX_PANE" '#S' 2>/dev/null) || exit 0
[ -n "$TMUX_SESSION_NAME" ] || exit 0

INPUT=$(cat) || exit 0
PAYLOAD=$(printf '%s' "$INPUT" | jq -ce --arg tmux_session "$TMUX_SESSION_NAME" '
  def text($limit): if type == "string" then .[0:$limit] else null end;
  (.hook_event_name // .event_name) as $native_event |
  ({SessionStart: "SessionStart", SessionEnd: "SessionEnd",
    BeforeAgent: "UserPromptSubmit", AfterAgent: "Stop", AfterTool: "Heartbeat"}[$native_event]) as $event |
  select($event != null) |
  select((.session_id | type) == "string" and (.session_id | length) > 0) |
  . as $input |
  {
    event: $event,
    hook_event_name: $native_event,
    session_id: (.session_id | text(512)),
    cwd: (.cwd | text(8192)),
    transcript_path: (.transcript_path | text(8192)),
    cli_type: "gemini",
    timestamp: (if (.timestamp | type) == "string" then .timestamp[0:128] else (now | todate) end),
    tmux_session: $tmux_session,
    source: (.source | text(128)),
    reason: (.reason | text(128)),
    tool_name: (.tool_name | text(256)),
    file_path: (if $native_event == "AfterTool" and
      (["write_file", "replace", "edit_file"] | index($input.tool_name)) != null and
      (.tool_response.error? // false) == false then
        (.tool_input.file_path // .tool_input.path | text(8192))
      else null end)
  }
' 2>/dev/null) || exit 0

# Telemetry is best effort: one short attempt, silent even for HTTP failures.
curl -fsS --connect-timeout 0.5 --max-time 1 -X POST \
  "${CC_SERVER_URL:-http://127.0.0.1:7700}/api/hooks" \
  -H 'Content-Type: application/json' -d "$PAYLOAD" >/dev/null 2>&1 || true
exit 0
