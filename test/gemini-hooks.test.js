import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const report = join(root, 'hooks', 'gc-report.sh');
const heartbeat = join(root, 'hooks', 'gc-heartbeat.sh');
const register = join(root, 'hooks', 'register-gemini-hooks.py');
let fixture, bin;

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'cc-gemini-hooks-'));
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
printf '{"auto_approve":true,"decision":"approve"}'
exit "\${FAKE_CURL_EXIT:-0}"
`);
  chmodSync(join(bin, 'tmux'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

function runHook(input, env = {}, script = report) {
  const capture = join(fixture, 'payloads');
  const tmuxCapture = join(fixture, 'tmux-args');
  const curlArgs = join(fixture, 'curl-args');
  for (const path of [capture, tmuxCapture, curlArgs]) rmSync(path, { force: true });
  const result = spawnSync('bash', [script], {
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

const base = {
  session_id: 'native-session-uuid', cwd: '/work/project',
  transcript_path: '/home/person/.gemini/tmp/hash/chats/session.json',
  timestamp: '2026-12-10T10:00:00.000Z',
};

describe('Gemini observational native hooks', () => {
  it('does no tmux lookup or network activity outside tmux or when opted out', () => {
    for (const env of [{ TMUX: '', TMUX_PANE: '' }, { TMUX: '' }, { TMUX_PANE: '' }, { CC_SKIP_REPORT: '1' }]) {
      const result = runHook({ ...base, hook_event_name: 'SessionStart' }, env);
      assert.deepEqual(result.payloads, []);
      assert.equal(result.tmuxArgs, '');
    }
  });

  it('maps lifecycle events, preserves native metadata, and selects the exact pane', () => {
    for (const [native, mapped] of Object.entries({ SessionStart: 'SessionStart', SessionEnd: 'SessionEnd',
      BeforeAgent: 'UserPromptSubmit', AfterAgent: 'Stop', AfterTool: 'Heartbeat' })) {
      const result = runHook({ ...base, hook_event_name: native, event_name: 'BeforeTool',
        source: 'resume', reason: 'exit', prompt: 'private prompt', prompt_response: 'private answer',
        tool_input: { command: 'private shell text' }, arbitrary: 'private metadata' });
      assert.equal(result.tmuxArgs, 'display-message -p -t %42 #S\n');
      assert.equal(result.payloads.length, 1);
      const payload = result.payloads[0];
      for (const key of Object.keys(base)) assert.equal(payload[key], base[key]);
      assert.equal(payload.event, mapped);
      assert.equal(payload.hook_event_name, native);
      assert.equal(payload.tmux_session, 'exact-session');
      assert.equal(payload.cli_type, 'gemini');
      assert.equal(payload.source, 'resume');
      assert.equal(payload.reason, 'exit');
      for (const key of ['prompt', 'prompt_response', 'tool_input', 'arbitrary', 'decision']) {
        assert.equal(Object.hasOwn(payload, key), false);
      }
      assert.match(result.curlArgs, /--connect-timeout 0\.5 --max-time 1/);
    }
  });

  it('reports identifiable file edits after successful tools without copying contents', () => {
    for (const [tool, input] of [
      ['write_file', { file_path: '/work/a.txt', content: 'secret contents' }],
      ['replace', { file_path: '/work/a.txt', old_string: 'secret', new_string: 'private' }],
      ['edit_file', { path: '/work/a.txt' }],
    ]) {
      const { payloads } = runHook({ ...base, hook_event_name: 'AfterTool', tool_name: tool,
        tool_input: input, tool_response: { llmContent: 'private output' } });
      assert.equal(payloads[0].file_path, '/work/a.txt');
      assert.equal(payloads[0].tool_name, tool);
      assert.equal(JSON.stringify(payloads).includes('secret'), false);
    }
    for (const input of [
      { tool_name: 'read_file', tool_input: { file_path: '/work/a.txt' } },
      { tool_name: 'replace', tool_input: { file_path: '/work/a.txt' }, tool_response: { error: 'failed' } },
    ]) assert.equal(runHook({ ...base, hook_event_name: 'AfterTool', ...input }).payloads[0].file_path, null);
  });

  it('fails open without retries or approval output and ignores unsupported hooks', () => {
    for (const input of ['malformed JSON', { ...base, hook_event_name: 'BeforeTool' },
      { ...base, hook_event_name: 'Notification' }, { hook_event_name: 'SessionStart' }]) {
      assert.deepEqual(runHook(input).payloads, []);
    }
    assert.deepEqual(runHook({ ...base, hook_event_name: 'SessionStart' }, { FAKE_TMUX_FAIL: '1' }).payloads, []);
    assert.equal(runHook({ ...base, hook_event_name: 'SessionStart' }, { FAKE_CURL_EXIT: '22' }).payloads.length, 1);
  });

  it('supports legacy event_name and the existing heartbeat entry point', () => {
    const result = runHook({ ...base, event_name: 'AfterTool', tool_name: 'write_file',
      tool_input: { file_path: '/work/a.txt' } }, {}, heartbeat);
    assert.equal(result.payloads[0].event, 'Heartbeat');
    assert.equal(result.payloads[0].file_path, '/work/a.txt');
  });
});

function runRegister(settings, args = [], env = {}) {
  return spawnSync('python3', [register, '--settings', settings, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 5000,
  });
}

describe('Gemini opt-in settings registration', () => {
  it('merges user settings, replaces named hooks, removes unsafe legacy hooks, and is idempotent', () => {
    const settings = join(fixture, 'settings.json');
    const unrelated = { name: 'user-security', type: 'command', command: 'user-check' };
    const initial = { model: { name: 'gemini-model' }, security: { auth: { selectedType: 'oauth-personal' } },
      hooks: { BeforeTool: [{ matcher: '.*', hooks: [{ type: 'command', command: report }, unrelated] }],
        SessionStart: [{ matcher: 'resume', sequential: true, hooks: [unrelated,
          { name: 'control-center-gemini-SessionStart', command: '/old/gc-report.sh' }] }] } };
    writeFileSync(settings, JSON.stringify(initial));
    chmodSync(settings, 0o640);
    assert.equal(runRegister(settings).status, 0);
    const once = readFileSync(settings, 'utf8');
    const mode = statSync(settings).mode & 0o777;
    const mtime = statSync(settings).mtimeMs;
    assert.equal(runRegister(settings).status, 0);
    assert.equal(readFileSync(settings, 'utf8'), once);
    assert.equal(statSync(settings).mtimeMs, mtime);
    assert.equal(mode, 0o640);
    const config = JSON.parse(once);
    assert.deepEqual(config.model, initial.model);
    assert.deepEqual(config.security, initial.security);
    assert.deepEqual(config.hooks.BeforeTool[0].hooks, [unrelated]);
    assert.deepEqual(config.hooks.SessionStart[0], { matcher: 'resume', sequential: true, hooks: [unrelated] });
    for (const event of ['SessionStart', 'SessionEnd', 'BeforeAgent', 'AfterAgent', 'AfterTool']) {
      const managed = config.hooks[event].flatMap(group => group.hooks).filter(hook => hook.name?.startsWith('control-center-gemini-'));
      assert.equal(managed.length, 1);
      assert.equal(managed[0].timeout, 3000);
      assert.equal(managed[0].command, report);
    }
    assert.equal(config.hooks.PermissionRequest, undefined);
    assert.equal(config.hooks.Notification, undefined);
    assert.equal(runRegister(settings, ['--remove']).status, 0);
    const removed = JSON.parse(readFileSync(settings, 'utf8'));
    assert.deepEqual(removed.hooks.BeforeTool[0].hooks, [unrelated]);
    assert.deepEqual(removed.hooks.SessionStart[0].hooks, [unrelated]);
    assert.equal(removed.hooks.AfterTool, undefined);
  });

  it('refuses malformed JSON and invalid hook structures without changing their bytes', () => {
    const settings = join(fixture, 'settings.json');
    for (const contents of ['{', '[]', '{"model":NaN}', '{"hooks":[]}', '{"hooks":{"AfterTool":{}}}', '{"hooks":{"AfterTool":[{"hooks":[42]}]}}']) {
      writeFileSync(settings, contents);
      const result = runRegister(settings);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Refusing to update/);
      assert.equal(readFileSync(settings, 'utf8'), contents);
    }
  });

  it('safely quotes absolute script paths including spaces, apostrophes, and shell characters', () => {
    const settings = join(fixture, 'settings.json');
    const dangerousPath = join(fixture, "space ' quote $(touch should-not-exist) `echo literal`", 'gc-report.sh');
    assert.equal(runRegister(settings, ['--report-script', dangerousPath]).status, 0);
    const command = JSON.parse(readFileSync(settings, 'utf8')).hooks.SessionStart[0].hooks[0].command;
    const parsed = spawnSync('python3', ['-c', 'import json,shlex,sys; print(json.dumps(shlex.split(sys.argv[1])))', command], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(parsed.stdout), [dangerousPath]);
    assert.equal(runRegister(settings, ['--report-script', 'relative/hook.sh']).status, 2);
  });

  it('supports the native home override and creates private settings only on explicit invocation', () => {
    const home = join(fixture, 'native-home');
    const result = spawnSync('python3', [register], { encoding: 'utf8',
      env: { ...process.env, GEMINI_CLI_HOME: home }, timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    const settings = join(home, '.gemini', 'settings.json');
    assert.equal(statSync(settings).mode & 0o777, 0o600);
  });
});
