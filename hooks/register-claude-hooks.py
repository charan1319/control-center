#!/usr/bin/env python3
"""Register Control Center's Claude Code hooks in a settings.json (idempotent).

usage: register-claude-hooks.py <cc-report.sh> <cc-heartbeat.sh> <settings.json>

Used by install.sh and update.sh so both register the same set of events.
Existing hooks are kept; ours are added only where the same command is not
already registered for that event.
"""
import json
import sys

report, heartbeat, path = sys.argv[1], sys.argv[2], sys.argv[3]

try:
    with open(path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}


def lifecycle():
    return [{'hooks': [{'type': 'command', 'command': report}]}]


# Every lifecycle event the server understands (see the /api/hooks handler in server.js).
new_hooks = {
    'SessionStart': lifecycle(),
    'SessionEnd': lifecycle(),
    'Stop': lifecycle(),
    'PermissionRequest': lifecycle(),
    'Notification': lifecycle(),
    'SubagentStart': lifecycle(),
    'SubagentStop': lifecycle(),
    'TeammateIdle': lifecycle(),
    'PostToolUse': [{'matcher': 'Bash|Write|Edit|MultiEdit',
                     'hooks': [{'type': 'command', 'command': heartbeat, 'timeout': 5}]}],
}

cfg.setdefault('hooks', {})
for event, handlers in new_hooks.items():
    if event not in cfg['hooks']:
        cfg['hooks'][event] = handlers
        continue
    existing = {h.get('command', '') for g in cfg['hooks'][event] for h in g.get('hooks', [])}
    for g in handlers:
        for h in g.get('hooks', []):
            if h.get('command', '') not in existing:
                entry = {'hooks': [h]}
                if 'matcher' in g:
                    entry['matcher'] = g['matcher']
                cfg['hooks'][event].append(entry)

with open(path, 'w') as f:
    json.dump(cfg, f, indent=2)
    f.write('\n')

print('Registered hook events: ' + ', '.join(new_hooks))
