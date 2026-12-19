#!/usr/bin/env python3
"""Register (or unregister) Control Center's Claude Code hooks in a settings.json.

usage: register-claude-hooks.py <cc-report.sh> <cc-heartbeat.sh> <settings.json>
       register-claude-hooks.py --remove <cc-report.sh> <cc-heartbeat.sh> <settings.json>

Idempotent. Existing hooks are kept; ours are added only where the same command
is not already registered for the same event and matcher.

--remove takes out only the events an older Control Center cannot serve, and
only entries pointing at OUR script. A version that predates the subagent
payload sends no agent_id, and its server then reads a SubagentStop as the
parent session stopping — so a rollback must unregister these, not leave them.

The file is written atomically (temp file + rename) with a .bak alongside:
Claude Code may be writing the same settings.json, and a truncated write there
would cost the user their permissions, plugins and model settings.
"""
import json
import os
import shutil
import sys

args = sys.argv[1:]
remove = False
if args and args[0] == '--remove':
    remove = True
    args = args[1:]
if len(args) != 3:
    print(__doc__, file=sys.stderr)
    sys.exit(2)
report, heartbeat, path = args

try:
    with open(path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
except (ValueError, OSError) as e:
    print('Refusing to touch %s: %s' % (path, e), file=sys.stderr)
    sys.exit(1)


def lifecycle():
    return [{'hooks': [{'type': 'command', 'command': report}]}]


def matched_report(matcher):
    return [{'matcher': matcher,
             'hooks': [{'type': 'command', 'command': report}]}]


def matcher_key(group):
    """Treat Claude's three spellings of an all-events matcher as equivalent."""
    matcher = group.get('matcher')
    return None if matcher in (None, '', '*') else matcher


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
    'UserPromptSubmit': lifecycle(),
    'Elicitation': lifecycle(),
    'ElicitationResult': lifecycle(),
    'PreToolUse': matched_report('AskUserQuestion'),
    'PostToolUse': [
        {'matcher': 'Bash|Write|Edit|MultiEdit',
         'hooks': [{'type': 'command', 'command': heartbeat, 'timeout': 5}]},
        *matched_report('AskUserQuestion'),
    ],
    'PostToolUseFailure': matched_report('AskUserQuestion'),
}

# Events the pre-subagent server misreads; everything else is safe to leave.
REMOVE_EVENTS = ['SubagentStart', 'SubagentStop', 'TeammateIdle', 'SessionEnd']

cfg.setdefault('hooks', {})

if remove:
    ours = {report, heartbeat}
    touched = []
    for event in REMOVE_EVENTS:
        groups = cfg['hooks'].get(event)
        if not groups:
            continue
        kept = []
        for g in groups:
            hooks = [h for h in g.get('hooks', []) if h.get('command', '') not in ours]
            if hooks:
                ng = dict(g)
                ng['hooks'] = hooks
                kept.append(ng)
        if kept:
            cfg['hooks'][event] = kept
        else:
            del cfg['hooks'][event]
        touched.append(event)
    message = 'Unregistered hook events: ' + (', '.join(touched) if touched else '(none present)')
else:
    for event, handlers in new_hooks.items():
        if event not in cfg['hooks']:
            cfg['hooks'][event] = handlers
            continue
        for g in handlers:
            matcher = matcher_key(g)
            existing = {
                h.get('command', '')
                for current in cfg['hooks'][event]
                if matcher_key(current) == matcher
                for h in current.get('hooks', [])
            }
            for h in g.get('hooks', []):
                if h.get('command', '') not in existing:
                    entry = {'hooks': [h]}
                    if 'matcher' in g:
                        entry['matcher'] = g['matcher']
                    cfg['hooks'][event].append(entry)
    message = 'Registered hook events: ' + ', '.join(new_hooks)

if os.path.exists(path):
    try:
        shutil.copy2(path, path + '.bak')
    except OSError:
        pass  # a missing backup must not stop the update

tmp = path + '.tmp'
with open(tmp, 'w') as f:
    json.dump(cfg, f, indent=2)
    f.write('\n')
    f.flush()
    os.fsync(f.fileno())
os.replace(tmp, path)  # atomic: a reader sees the old or the new file, never a partial one

print(message)
