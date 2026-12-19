import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const report = join(root, 'hooks', 'agy-report.sh');
const register = join(root, 'hooks', 'register-antigravity-hooks.py');
const managedName = 'control-center-antigravity';
let fixture, bin;

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'cc-antigravity-hooks-'));
  bin = join(fixture, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_TMUX_CAPTURE"
if [ "$FAKE_TMUX_FAIL" = 1 ]; then exit 1; fi
printf 'exact-session\\n'
`);
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CURL_ARGS"
while [ "$#" -gt 0 ]; do
  case "$1" in -d) shift; printf '%s\\n' "$1" >> "$FAKE_CURL_CAPTURE" ;; esac
  shift
done
printf '{"decision":"continue","permissionOverrides":["all"],"injectSteps":["private"]}'
exit "\${FAKE_CURL_EXIT:-0}"
`);
  chmodSync(join(bin, 'tmux'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

function runHook(input, env = {}) {
  const capture = join(fixture, 'payloads');
  const tmuxCapture = join(fixture, 'tmux-args');
  const curlArgs = join(fixture, 'curl-args');
  for (const path of [capture, tmuxCapture, curlArgs]) rmSync(path, { force: true });
  const result = spawnSync('bash', [report], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMUX: '/tmp/fake-tmux,1,0',
      TMUX_PANE: '%42', CC_SKIP_REPORT: '0', CC_SERVER_URL: 'http://invalid.test:1',
      FAKE_CURL_CAPTURE: capture, FAKE_TMUX_CAPTURE: tmuxCapture,
      FAKE_CURL_ARGS: curlArgs, FAKE_TMUX_FAIL: '0', FAKE_CURL_EXIT: '0', ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  return { payloads: existsSync(capture) ? readFileSync(capture, 'utf8').trim().split('\n').map(JSON.parse) : [],
    tmuxArgs: existsSync(tmuxCapture) ? readFileSync(tmuxCapture, 'utf8') : '',
    curlArgs: existsSync(curlArgs) ? readFileSync(curlArgs, 'utf8') : '' };
}

// Native camelCase fixtures follow https://antigravity.google/docs/hooks/.
const conversationId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
const brain = `/home/person/.gemini/antigravity-cli/brain/${conversationId}`;
const base = {
  conversationId, cwd: '/work/project', workspacePaths: ['/work/project', '/work/other'],
  transcriptPath: `${brain}/.system_generated/logs/transcript.jsonl`,
  artifactDirectoryPath: brain, modelName: 'gemini-3.6-flash-medium',
  timestamp: '2026-12-10T10:00:00.000Z',
};

describe('Antigravity observational native hooks', () => {
  it('requires the originating tmux pane and honors opt-out before doing work', () => {
    for (const env of [{ TMUX: '', TMUX_PANE: '' }, { TMUX: '' }, { TMUX_PANE: '' }, { CC_SKIP_REPORT: '1' }]) {
      const result = runHook({ ...base, hookEventName: 'SessionStart' }, env);
      assert.deepEqual(result.payloads, []);
      assert.equal(result.tmuxArgs, '');
    }
  });

  it('normalizes documented native events, preserves metadata, and uses the exact pane', () => {
    for (const [native, mapped] of Object.entries({ SessionStart: 'SessionStart',
      PreInvocation: 'UserPromptSubmit', PostToolUse: 'Heartbeat', Stop: 'Stop' })) {
      const result = runHook({ ...base, hookEventName: native, invocationNum: 3, fullyIdle: true,
        terminationReason: 'NO_TOOL_CALL', lastUserInput: 'private prompt',
        error: 'private error text', toolCall: { name: 'run_command', args: { CommandLine: 'private shell text' } },
        permissionOverrides: ['private policy'], arbitrary: 'private metadata' });
      assert.equal(result.tmuxArgs, 'display-message -p -t %42 #S\n');
      assert.equal(result.payloads.length, 1);
      const payload = result.payloads[0];
      assert.equal(payload.event, mapped);
      assert.equal(payload.hook_event_name, native);
      assert.equal(payload.session_id, conversationId);
      assert.equal(payload.cwd, base.cwd);
      assert.equal(payload.transcript_path, base.transcriptPath);
      assert.equal(payload.model, base.modelName);
      assert.equal(payload.timestamp, base.timestamp);
      assert.equal(payload.tmux_session, 'exact-session');
      assert.equal(payload.cli_type, 'antigravity');
      assert.equal(payload.invocation_num, native === 'PreInvocation' ? 3 : null);
      assert.equal(JSON.stringify(payload).includes('private'), false);
      for (const key of ['lastUserInput', 'toolCall', 'error', 'arbitrary', 'decision', 'permissionOverrides']) {
        assert.equal(Object.hasOwn(payload, key), false);
      }
      assert.match(result.curlArgs, /--connect-timeout 0\.5 --max-time 1/);
      assert.equal((result.curlArgs.match(/ -X POST /g) || []).length, 1);
    }
  });

  it('reports resumed invocation activity without needing SessionStart or prompt content', () => {
    const { payloads } = runHook({ ...base, hookEventName: 'PreInvocation', invocationNum: 12,
      cwd: '', workspacePaths: [null, '', '/work/resumed'], timestamp: undefined });
    assert.equal(payloads[0].event, 'UserPromptSubmit');
    assert.equal(payloads[0].invocation_num, 12);
    assert.equal(payloads[0].cwd, '/work/resumed');
    assert.match(payloads[0].timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const invocationNum of [0, -1, 1.5, '3', null]) {
      const result = runHook({ ...base, hookEventName: 'PreInvocation', invocationNum });
      assert.equal(result.payloads[0].invocation_num, invocationNum === 0 ? 0 : null);
    }
  });

  it('marks completion only for fully idle Stop and keeps background work active', () => {
    for (const fullyIdle of [true, false]) {
      const { payloads } = runHook({ ...base, hookEventName: 'Stop', fullyIdle,
        terminationReason: 'USER_CANCELED', continuationActive: false, executionNum: 0 });
      assert.equal(payloads[0].event, fullyIdle ? 'Stop' : 'Heartbeat');
      assert.equal(payloads[0].fully_idle, fullyIdle);
      assert.equal(payloads[0].termination_reason, 'USER_CANCELED');
    }
    for (const fullyIdle of [undefined, null, 'true', 1]) {
      assert.deepEqual(runHook({ ...base, hookEventName: 'Stop', fullyIdle }).payloads, []);
    }
    const result = runHook({ ...base, hookEventName: 'Stop', fullyIdle: true,
      terminationReason: 'private unexpected text' });
    assert.equal(result.payloads[0].termination_reason, null);
  });

  it('captures only documented paths from successful native edit tools', () => {
    for (const name of ['write_file', 'edit_file']) {
      for (const error of [undefined, null, '']) {
        const { payloads } = runHook({ ...base, hookEventName: 'PostToolUse', error,
          toolCall: { id: 'tool-1', name, args: { Path: '/work/a.txt', Content: 'private contents',
            Target: 'private old text', Replacement: 'private new text' } }, stepIdx: 5 });
        assert.equal(payloads[0].file_path, '/work/a.txt');
        assert.equal(payloads[0].tool_name, name);
        assert.equal(JSON.stringify(payloads).includes('private'), false);
      }
    }
    for (const [name, args, error] of [
      ['read_file', { Path: '/work/a.txt' }, ''],
      ['write_to_file', { TargetFile: '/work/a.txt' }, ''],
      ['write_file', { Path: '/work/a.txt' }, 'private failure'],
      ['edit_file', { Path: '/work/a.txt' }, false],
      ['edit_file', { file_path: '/work/a.txt' }, ''],
      ['edit_file', { Path: { private: 'text' } }, ''],
    ]) {
      assert.equal(runHook({ ...base, hookEventName: 'PostToolUse', error,
        toolCall: { name, args } }).payloads[0].file_path, null);
    }
  });

  it('filters shared App and IDE hooks and accepts only the documented CLI surface', () => {
    for (const surface of ['antigravity', 'antigravity-ide', 'not-antigravity-cli']) {
      const input = { ...base, hookEventName: 'SessionStart',
        transcriptPath: base.transcriptPath.replace('antigravity-cli', surface) };
      assert.deepEqual(runHook(input).payloads, []);
    }
    for (const input of [
      { ...base, transcriptPath: '', artifactDirectoryPath: '' },
      { ...base, transcriptPath: '/unrecognized/transcript.jsonl' },
      { ...base, transcriptPath: '/tmp/antigravity-cli/brain/example/transcript.jsonl' },
    ]) assert.deepEqual(runHook({ ...input, hookEventName: 'SessionStart' }).payloads, []);
    const fallback = runHook({ ...base, hookEventName: 'SessionStart', transcriptPath: undefined });
    assert.equal(fallback.payloads[0].session_id, conversationId);
    assert.equal(fallback.payloads[0].transcript_path, null);
    const tilde = runHook({ ...base, hookEventName: 'SessionStart',
      transcriptPath: base.transcriptPath.replace('/home/person', '~') }, { HOME: '/home/person' });
    assert.equal(tilde.payloads.length, 1);
    assert.equal(tilde.payloads[0].transcript_path, base.transcriptPath);
  });

  it('fails open silently, ignores unsupported hooks, and never returns server control output', () => {
    for (const input of ['malformed JSON', '{}\n{}', 'null', '[]',
      { ...base, hookEventName: 'PreToolUse' }, { ...base, hookEventName: 'PostInvocation' },
      { ...base, hookEventName: 'PermissionRequest' }, { ...base, hookEventName: 'Notification' },
      { ...base, hook_event_name: 'SessionStart' }, { hookEventName: 'SessionStart' },
      { ...base, conversationId: '', hookEventName: 'SessionStart' }]) {
      assert.deepEqual(runHook(input).payloads, []);
    }
    assert.deepEqual(runHook({ ...base, hookEventName: 'SessionStart' }, { FAKE_TMUX_FAIL: '1' }).payloads, []);
    assert.equal(runHook({ ...base, hookEventName: 'SessionStart' }, { FAKE_CURL_EXIT: '22' }).payloads.length, 1);
  });
});

function runRegister(settings, args = [], env = {}) {
  return spawnSync('python3', [register, '--settings', settings, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 5000,
  });
}

describe('Antigravity opt-in native hook registration', () => {
  it('merges named definitions, updates only its managed definition, and is idempotent', () => {
    const settings = join(fixture, '.agents', 'hooks.json');
    mkdirSync(dirname(settings));
    const userHook = { enabled: false, PostToolUse: [{ matcher: 'run_command',
      hooks: [{ type: 'command', command: 'user-check', timeout: 10 }] }], metadata: { owner: 'user' } };
    const initial = { 'user-security': userHook, 'user-telemetry': { Stop: [{ command: report }] },
      [managedName]: { enabled: false, PreToolUse: [{ hooks: [{ command: '/old/agy-report.sh' }] }] } };
    writeFileSync(settings, JSON.stringify(initial));
    chmodSync(settings, 0o640);
    assert.equal(runRegister(settings).status, 0);
    const once = readFileSync(settings, 'utf8');
    const mtime = statSync(settings).mtimeMs;
    assert.equal(runRegister(settings).status, 0);
    assert.equal(readFileSync(settings, 'utf8'), once);
    assert.equal(statSync(settings).mtimeMs, mtime);
    assert.equal(statSync(settings).mode & 0o777, 0o640);
    const config = JSON.parse(once);
    assert.deepEqual(config['user-security'], userHook);
    assert.deepEqual(config['user-telemetry'], initial['user-telemetry']);
    assert.equal(config.hooks, undefined);
    const managed = config[managedName];
    assert.deepEqual(Object.keys(managed), ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop']);
    for (const event of ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop']) {
      const handlers = event === 'PostToolUse' ? managed[event][0].hooks : managed[event];
      assert.deepEqual(handlers, [{ type: 'command', command: report, timeout: 3 }]);
    }
    assert.equal(managed.PostToolUse[0].matcher, '.*');
    assert.equal(runRegister(settings, ['--remove']).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), {
      'user-security': userHook, 'user-telemetry': initial['user-telemetry'],
    });
  });

  it('refuses malformed JSON and invalid native structures without changing their bytes', () => {
    const settings = join(fixture, 'hooks.json');
    for (const contents of ['{', '[]', '{"bad":NaN}', '{"hook":[]}',
      '{"hook":{"enabled":"false"}}', '{"hook":{"Stop":{}}}',
      '{"hook":{"PreInvocation":[42]}}', '{"hook":{"PostToolUse":[{"hooks":[42]}]}}',
      '{"hook":{"PostToolUse":[{"command":"wrong grouping"}]}}']) {
      writeFileSync(settings, contents);
      const result = runRegister(settings);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Refusing to update/);
      assert.equal(readFileSync(settings, 'utf8'), contents);
    }
  });

  it('quotes script paths safely and does not execute registration commands', () => {
    const settings = join(fixture, 'hooks.json');
    const dangerousPath = join(fixture, "space ' quote $(touch should-not-exist) `echo literal`", 'agy-report.sh');
    assert.equal(runRegister(settings, ['--report-script', dangerousPath]).status, 0);
    const command = JSON.parse(readFileSync(settings, 'utf8'))[managedName].SessionStart[0].command;
    const parsed = spawnSync('python3', ['-c', 'import json,shlex,sys; print(json.dumps(shlex.split(sys.argv[1])))', command], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(parsed.stdout), [dangerousPath]);
    assert.equal(existsSync(join(root, 'should-not-exist')), false);
    assert.equal(runRegister(settings, ['--report-script', 'relative/hook.sh']).status, 2);
  });

  it('uses the documented shared global hooks file only on explicit invocation', () => {
    const home = join(fixture, 'native-home');
    const settings = join(home, '.gemini', 'config', 'hooks.json');
    assert.equal(existsSync(settings), false);
    const result = spawnSync('python3', [register], { encoding: 'utf8',
      env: { ...process.env, HOME: home, GEMINI_CLI_HOME: join(fixture, 'unrelated-home') }, timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(settings).mode & 0o777, 0o600);
    assert.equal(existsSync(join(home, '.gemini', 'antigravity-cli', 'settings.json')), false);
    assert.equal(existsSync(join(fixture, 'unrelated-home')), false);
  });

  it('does not create a configuration file when removing an absent registration', () => {
    const settings = join(fixture, 'missing', 'hooks.json');
    assert.equal(runRegister(settings, ['--remove']).status, 0);
    assert.equal(existsSync(dirname(settings)), false);
  });
});
