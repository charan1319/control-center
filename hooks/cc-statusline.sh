#!/usr/bin/env bash
# Claude Code status line — reports plan limits to the control center.
#
# Claude Code hands a status line script the session's state as JSON on stdin.
# For Pro, Max and Ultra plans that includes how much of the 5-hour and weekly
# windows is used and when each resets (rate_limits, documented at
# https://code.claude.com/docs/en/statusline). This forwards those numbers to
# the control center, then prints the status line itself: the command that was
# configured before this one, if register-claude-statusline.py found one (it is
# kept in cc-statusline.next beside this script), otherwise a short line of its
# own.
#
# It has to be quick and must never fail. Claude Code cancels a status line
# that is still running when the next update arrives, and shows a blank row if
# the script errors — so there is no `set -e` here and nothing waits on the
# network.

INPUT=$(cat)
SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)

# Server URL — override with CC_SERVER_URL if using a non-default port
CC_SERVER="${CC_SERVER_URL:-http://127.0.0.1:7700}"

# CC_SKIP_REPORT marks runs that must stay out of the dashboard (see cc-report.sh).
if [ "${CC_SKIP_REPORT:-0}" != "1" ] && command -v jq >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then
  # Only the limits and four counters leave this script. The counters tell the
  # server whether the session has had a new reply since the last render: the
  # status line also redraws when nothing happened, repeating old numbers.
  PAYLOAD=$(printf '%s' "$INPUT" | jq -c 'select(.rate_limits != null) | {
    session_id: (.session_id // null),
    version: (.version // null),
    rate_limits: {
      five_hour: (.rate_limits.five_hour // null | if . then {used_percentage, resets_at} else null end),
      seven_day: (.rate_limits.seven_day // null | if . then {used_percentage, resets_at} else null end)
    },
    fingerprint: {
      api_ms: (.cost.total_api_duration_ms // null),
      requests: (.prompt_cache.requests // null),
      input: (.context_window.total_input_tokens // null),
      output: (.context_window.total_output_tokens // null)
    }
  }' 2>/dev/null)
  if [ -n "$PAYLOAD" ]; then
    # Detached, with nothing left attached to this script's output: a cancelled
    # status line still delivers its reading, and a slow server never holds the
    # line up.
    DETACH=""
    command -v setsid >/dev/null 2>&1 && DETACH="setsid"
    ( $DETACH curl -sS --max-time 3 \
        -X POST "$CC_SERVER/api/hooks/statusline" \
        -H "Content-Type: application/json" \
        -d "$PAYLOAD" </dev/null >/dev/null 2>&1 & ) >/dev/null 2>&1
  fi
fi

# The status line that was configured before this one keeps working: it gets
# the same input and its output is what Claude Code shows.
NEXT_FILE="$SELF_DIR/cc-statusline.next"
if [ -n "$SELF_DIR" ] && [ -s "$NEXT_FILE" ]; then
  printf '%s' "$INPUT" | bash -c "$(cat "$NEXT_FILE")"
  exit 0
fi

# No earlier status line: the model, and the two windows when they are known.
if command -v jq >/dev/null 2>&1; then
  printf '%s' "$INPUT" | jq -r '[
    "[" + (.model.display_name // "Claude") + "]",
    (.rate_limits.five_hour.used_percentage // empty | "5h \(. | round)%"),
    (.rate_limits.seven_day.used_percentage // empty | "7d \(. | round)%")
  ] | join("  ")' 2>/dev/null
fi
exit 0
