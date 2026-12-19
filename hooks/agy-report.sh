#!/usr/bin/env bash
# Observational Antigravity CLI hooks. Never returns agent or permission output.
# Opt in with register-antigravity-hooks.py; set CC_SKIP_REPORT=1 to opt out.
set -uo pipefail

[ "${CC_SKIP_REPORT:-0}" = "1" ] && exit 0

# Resolve the originating pane, never whichever tmux client happens to be active.
[ -n "${TMUX:-}" ] && [ -n "${TMUX_PANE:-}" ] || exit 0
TMUX_SESSION_NAME=$(tmux display-message -p -t "$TMUX_PANE" '#S' 2>/dev/null) || exit 0
[ -n "$TMUX_SESSION_NAME" ] || exit 0

INPUT=$(cat 2>/dev/null) || exit 0
PAYLOAD=$(printf '%s' "$INPUT" | jq -sce --arg tmux_session "$TMUX_SESSION_NAME" --arg user_home "${HOME:-}" '
  def text($limit): if type == "string" then .[0:$limit] else null end;
  def sequence: if type == "number" and . >= 0 and floor == . then . else null end;
  # Native examples use ~/ even though transcriptPath is documented as absolute.
  def expand_home: if type == "string" and startswith("~/") and $user_home != "" then
                     $user_home + .[1:] else . end;
  select(length == 1) | .[0] | select(type == "object") |
  .hookEventName as $native_event |
  (if $native_event == "Stop" then
     if .fullyIdle == true then "Stop" elif .fullyIdle == false then "Heartbeat" else null end
   else {SessionStart: "SessionStart", PreInvocation: "UserPromptSubmit",
         PostToolUse: "Heartbeat"}[$native_event] end) as $event |
  select($event != null) |
  select((.conversationId | type) == "string" and (.conversationId | length) > 0) |
  # Hooks are shared with App/IDE. Their documented data directories differ;
  # absent or unrecognized surface metadata must not be labeled CLI telemetry.
  (if (.transcriptPath | type) == "string" and .transcriptPath != "" then .transcriptPath
   else .artifactDirectoryPath end) as $surface_path |
  select(($surface_path | type) == "string") |
  select($surface_path | test("(^|/)\\.gemini/antigravity-cli/brain/")) |
  . as $input |
  {
    event: $event,
    hook_event_name: $native_event,
    session_id: (.conversationId | text(512)),
    cwd: ((if (.cwd | type) == "string" and .cwd != "" then .cwd
           elif (.workspacePaths | type) == "array" then
             [.workspacePaths[] | select(type == "string" and length > 0)][0]
           else null end) | text(8192)),
    transcript_path: (.transcriptPath | expand_home | text(8192)),
    model: (.modelName | text(256)),
    cli_type: "antigravity",
    timestamp: (if (.timestamp | type) == "string" then .timestamp[0:128] else (now | todate) end),
    tmux_session: $tmux_session,
    invocation_num: (if $native_event == "PreInvocation" then (.invocationNum | sequence) else null end),
    fully_idle: (if $native_event == "Stop" then .fullyIdle else null end),
    termination_reason: (if $native_event == "Stop" and
      (["NO_TOOL_CALL", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED",
        "ERROR", "USER_CANCELED", "TERMINAL_STEP_TYPE", "TERMINAL_CUSTOM_HOOK", "INJECTED_RESPONSE"] |
       index($input.terminationReason)) != null then .terminationReason else null end),
    tool_name: (if $native_event == "PostToolUse" then (.toolCall.name | text(256)) else null end),
    file_path: (if $native_event == "PostToolUse" and
      (["write_file", "edit_file"] | index($input.toolCall.name)) != null and
      (.error == null or .error == "") then (.toolCall.args.Path | text(8192)) else null end)
  }
' 2>/dev/null) || exit 0

# One short, silent attempt. Server output cannot affect Antigravity execution.
curl -fsS --connect-timeout 0.5 --max-time 1 -X POST \
  "${CC_SERVER_URL:-http://127.0.0.1:7700}/api/hooks" \
  -H 'Content-Type: application/json' -d "$PAYLOAD" >/dev/null 2>&1 || true
exit 0
