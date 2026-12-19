#!/usr/bin/env bash
# Compatibility entry point for existing AfterTool registrations.
# Native payloads include hook_event_name; all filtering and mapping lives here.
exec bash "$(dirname "${BASH_SOURCE[0]}")/gc-report.sh"
