#!/usr/bin/env python3
"""Register (or unregister) Control Center's status line script in a Claude Code settings.json.

usage: register-claude-statusline.py <cc-statusline.sh> <settings.json>
       register-claude-statusline.py --remove <cc-statusline.sh> <settings.json>

Claude Code has one status line, so this cannot simply add itself the way the
hooks do. If a status line command is already configured it is kept: the
command is written to cc-statusline.next beside the script, and the script runs
it after reporting the plan limits, so the terminal shows exactly what it
showed before. Other statusLine keys (padding, refreshInterval) are left as
they are.

--remove puts the earlier command back, or removes the statusLine entry if
there was none. It only acts when the configured command is OUR script.

Idempotent. The file is written atomically (temp file + rename) with a .bak
alongside, as register-claude-hooks.py does: Claude Code may be writing the
same settings.json.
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
if len(args) != 2:
    print(__doc__, file=sys.stderr)
    sys.exit(2)
script, path = args
next_file = os.path.join(os.path.dirname(os.path.abspath(script)), 'cc-statusline.next')

try:
    with open(path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
except (ValueError, OSError) as e:
    print('Refusing to touch %s: %s' % (path, e), file=sys.stderr)
    sys.exit(1)
if not isinstance(cfg, dict):
    print('Refusing to touch %s: not a JSON object' % path, file=sys.stderr)
    sys.exit(1)

current = cfg.get('statusLine')
if current is not None and not isinstance(current, dict):
    print('Refusing to touch %s: statusLine is not an object' % path, file=sys.stderr)
    sys.exit(1)
command = current.get('command') if current else None
if command is not None and not isinstance(command, str):
    print('Refusing to touch %s: statusLine.command is not a string' % path, file=sys.stderr)
    sys.exit(1)
command = (command or '').strip()


def is_ours(cmd):
    """Our script, however it was spelled when it was registered."""
    return cmd == script or cmd.split(' ')[0].endswith('/cc-statusline.sh')


def read_next():
    try:
        with open(next_file) as f:
            return f.read().strip()
    except OSError:
        return ''


if remove:
    if not is_ours(command):
        print('Status line is not Control Center\'s; nothing to remove')
        sys.exit(0)
    earlier = read_next()
    if earlier:
        cfg['statusLine'] = dict(current, command=earlier)
        message = 'Restored the earlier status line command'
    else:
        del cfg['statusLine']
        message = 'Removed the status line entry'
    try:
        os.remove(next_file)
    except OSError:
        pass
else:
    if is_ours(command):
        print('Status line already registered')
        sys.exit(0)
    if current and current.get('type', 'command') != 'command':
        print('Refusing to touch %s: statusLine.type is %r, not "command"' % (path, current.get('type')),
              file=sys.stderr)
        sys.exit(1)
    if command:
        # Keep the user's own status line: our script runs it after reporting.
        tmp_next = next_file + '.tmp'
        with open(tmp_next, 'w') as f:
            f.write(command + '\n')
        os.replace(tmp_next, next_file)
        cfg['statusLine'] = dict(current, type='command', command=script)
        message = 'Registered status line (the earlier command still runs after it)'
    else:
        # Nothing to chain to, so a leftover from an earlier install must not
        # bring back a status line the user has since removed.
        try:
            os.remove(next_file)
        except OSError:
            pass
        cfg['statusLine'] = dict(current or {}, type='command', command=script)
        message = 'Registered status line'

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
