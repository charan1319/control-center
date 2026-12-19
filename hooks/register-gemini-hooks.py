#!/usr/bin/env python3
"""Opt in to observational Gemini CLI hooks without changing native permissions.

Usage: python3 hooks/register-gemini-hooks.py [--settings PATH] [--report-script PATH]
       python3 hooks/register-gemini-hooks.py --remove [--settings PATH]

Defaults to $GEMINI_CLI_HOME/.gemini/settings.json (or ~/.gemini/settings.json)
and gc-report.sh alongside this file. No settings are changed until invoked.
"""

import argparse
import json
import os
from pathlib import Path
import shlex
import stat
import sys
import tempfile


EVENTS = ("SessionStart", "SessionEnd", "BeforeAgent", "AfterAgent", "AfterTool")
NAMES = {event: "control-center-gemini-" + event for event in EVENTS}


def invalid_constant(value):
    raise ValueError("invalid JSON constant: " + value)


def validate(config):
    if not isinstance(config, dict):
        raise ValueError("settings must be a JSON object")
    hooks = config.get("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError("hooks must be an object")
    for groups in hooks.values():
        if not isinstance(groups, list):
            raise ValueError("each hook event must contain an array")
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
                raise ValueError("each hook group must contain a hooks array")
            if not all(isinstance(hook, dict) for hook in group["hooks"]):
                raise ValueError("hook configurations must be objects")


def register(config, report, remove=False):
    validate(config)
    hooks = config.setdefault("hooks", {})
    # Migrate earlier untagged registrations of these exact scripts, including
    # obsolete BeforeTool hooks. Unrelated user hooks and group options survive.
    legacy = {str(report), shlex.quote(str(report)),
              str(report.with_name("gc-heartbeat.sh")),
              shlex.quote(str(report.with_name("gc-heartbeat.sh")))}
    managed_names = set(NAMES.values())
    for event, groups in list(hooks.items()):
        remaining = []
        for group in groups:
            kept = [hook for hook in group["hooks"]
                    if hook.get("name") not in managed_names
                    and hook.get("command") not in legacy]
            if kept:
                remaining.append({**group, "hooks": kept})
            elif not group["hooks"]:
                remaining.append(group)
        if remaining:
            hooks[event] = remaining
        else:
            del hooks[event]
    if not remove:
        for event in EVENTS:
            group = {"hooks": [{"name": NAMES[event], "type": "command",
                                "command": shlex.quote(str(report)), "timeout": 3000}]}
            if event == "AfterTool":
                group["matcher"] = ".*"
            hooks.setdefault(event, []).append(group)


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    default_home = Path(os.environ.get("GEMINI_CLI_HOME", str(Path.home())))
    parser.add_argument("--settings", type=Path,
                        default=default_home / ".gemini" / "settings.json")
    parser.add_argument("--report-script", type=Path,
                        default=Path(__file__).resolve().with_name("gc-report.sh"))
    parser.add_argument("--remove", action="store_true")
    args = parser.parse_args()
    if not args.report_script.is_absolute():
        parser.error("--report-script must be an absolute path")
    report = args.report_script.resolve()
    path = args.settings.expanduser().resolve()
    try:
        try:
            original = path.read_bytes()
        except FileNotFoundError:
            original = None
        config = json.loads(original, parse_constant=invalid_constant) if original is not None else {}
        register(config, report, args.remove)
        result = (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        if original is not None and json.loads(original) == config:
            print("Gemini hooks already up to date: " + str(path))
            return 0
        if args.remove and original is None:
            return 0
        path.parent.mkdir(parents=True, exist_ok=True)
        mode = stat.S_IMODE(path.stat().st_mode) if original is not None else 0o600
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".cc-gemini-", delete=False) as handle:
                temporary = Path(handle.name)
                os.fchmod(handle.fileno(), mode)
                handle.write(result)
                handle.flush()
                os.fsync(handle.fileno())
            # Detect common concurrent edits instead of replacing newer settings.
            current = path.read_bytes() if path.exists() else None
            if current != original:
                raise ValueError("settings changed during registration; retry explicitly")
            os.replace(temporary, path)
            temporary = None
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    except (ValueError, OSError) as error:
        print("Refusing to update %s: %s" % (path, error), file=sys.stderr)
        return 1
    print(("Removed" if args.remove else "Registered") + " Gemini telemetry hooks: " + str(path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
