#!/usr/bin/env python3
"""Opt in to observational Antigravity CLI telemetry without changing permissions.

Usage: python3 hooks/register-antigravity-hooks.py [--settings PATH] [--report-script PATH]
       python3 hooks/register-antigravity-hooks.py --remove [--settings PATH]

Defaults to ~/.gemini/config/hooks.json. For project-only registration, pass
--settings /absolute/project/.agents/hooks.json. These native files are shared
with Antigravity App and IDE; agy-report.sh reports only documented CLI payloads.
~/.gemini/antigravity-cli/settings.json does not load native hooks.
No configuration is changed until this script is explicitly invoked.

Native schema and timeout units (seconds): https://antigravity.google/docs/hooks/
"""

import argparse
import json
import os
from pathlib import Path
import shlex
import stat
import sys
import tempfile


NAME = "control-center-antigravity"
NATIVE_EVENTS = {"SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"}


def invalid_constant(value):
    raise ValueError("invalid JSON constant: " + value)


def validate(config):
    if not isinstance(config, dict):
        raise ValueError("hooks file must be a JSON object of named hook definitions")
    for definition in config.values():
        if not isinstance(definition, dict):
            raise ValueError("each named hook definition must be an object")
        if "enabled" in definition and not isinstance(definition["enabled"], bool):
            raise ValueError("hook enabled must be a boolean")
        for event, handlers in definition.items():
            if event not in NATIVE_EVENTS:
                continue  # Preserve future native fields and user metadata.
            if not isinstance(handlers, list):
                raise ValueError("each hook event must contain an array")
            for handler in handlers:
                if not isinstance(handler, dict):
                    raise ValueError("hook handlers must be objects")
                if event in {"PreToolUse", "PostToolUse"}:
                    if not isinstance(handler.get("hooks"), list):
                        raise ValueError("tool hook groups must contain a hooks array")
                    if not all(isinstance(hook, dict) for hook in handler["hooks"]):
                        raise ValueError("tool hook handlers must be objects")


def register(config, report, remove=False):
    validate(config)
    # Only our named definition is managed. User hooks, even those pointing at
    # the same script under another name, remain exactly as configured.
    if remove:
        config.pop(NAME, None)
        return
    command = {"type": "command", "command": shlex.quote(str(report)), "timeout": 3}
    config[NAME] = {
        "SessionStart": [dict(command)],
        "PreInvocation": [dict(command)],
        "PostToolUse": [{"matcher": ".*", "hooks": [dict(command)]}],
        "Stop": [dict(command)],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--settings", type=Path,
                        default=Path.home() / ".gemini" / "config" / "hooks.json")
    parser.add_argument("--report-script", type=Path,
                        default=Path(__file__).resolve().with_name("agy-report.sh"))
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
            print("Antigravity hooks already up to date: " + str(path))
            return 0
        if args.remove and original is None:
            return 0
        path.parent.mkdir(parents=True, exist_ok=True)
        mode = stat.S_IMODE(path.stat().st_mode) if original is not None else 0o600
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".cc-antigravity-", delete=False) as handle:
                temporary = Path(handle.name)
                os.fchmod(handle.fileno(), mode)
                handle.write(result)
                handle.flush()
                os.fsync(handle.fileno())
            current = path.read_bytes() if path.exists() else None
            if current != original:
                raise ValueError("hooks file changed during registration; retry explicitly")
            os.replace(temporary, path)
            temporary = None
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    except (ValueError, OSError) as error:
        print("Refusing to update %s: %s" % (path, error), file=sys.stderr)
        return 1
    print(("Removed" if args.remove else "Registered") + " Antigravity CLI telemetry hooks: " + str(path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
