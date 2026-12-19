import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const reportScript = join(repoRoot, 'hooks', 'cc-report.sh');
const registerScript = join(repoRoot, 'hooks', 'register-claude-hooks.py');

let fixtureDir;
let fakeBin;

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'cc-claude-hooks-'));
  fakeBin = join(fixtureDir, 'bin');
  mkdirSync(fakeBin);

  const fakeCurl = `#!/bin/sh
payload=''
has_fail=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --fail|-f|--fail-with-body) has_fail=1 ;;
    -d|--data|--data-raw) shift; payload="$1" ;;
  esac
  shift
done
printf '%s\\n' "$payload" >> "$FAKE_CURL_CAPTURE"
attempt=0
if [ -f "$FAKE_CURL_COUNTER" ]; then attempt=$(cat "$FAKE_CURL_COUNTER"); fi
attempt=$((attempt + 1))
printf '%s' "$attempt" > "$FAKE_CURL_COUNTER"
if [ "$attempt" -le "${'${FAKE_CURL_HTTP_FAILURES:-0}'}" ] && [ "$has_fail" -eq 1 ]; then
  exit 22
fi
printf '%s' "${'${FAKE_CURL_RESPONSE:-{}}'}"
`;
  writeFileSync(join(fakeBin, 'curl'), fakeCurl);
  writeFileSync(join(fakeBin, 'sleep'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(fakeBin, 'curl'), 0o755);
  chmodSync(join(fakeBin, 'sleep'), 0o755);
});

afterEach(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function runReport(input, extraEnv = {}) {
  const capture = join(fixtureDir, 'payloads.jsonl');
  const counter = join(fixtureDir, 'attempts');
  const { TMUX, ...withoutTmux } = process.env;
  const result = spawnSync(reportScript, [], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...withoutTmux,
      PATH: `${fakeBin}:${withoutTmux.PATH}`,
      CC_SKIP_REPORT: '0',
      CC_SERVER_URL: 'http://invalid.test:1',
      FAKE_CURL_CAPTURE: capture,
      FAKE_CURL_COUNTER: counter,
      ...extraEnv,
    },
  });
  if (result.error) {
    throw new Error(`report hook failed to execute: ${result.error.message}; stderr=${result.stderr}`);
  }
  const payloads = readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { ...result, payloads, attempts: Number(readFileSync(counter, 'utf8')) };
}

describe('Claude report hook', () => {
  it('allowlists and bounds notification and correlation fields while tool hooks stay silent', () => {
    const result = runReport({
      hook_event_name: 'PreToolUse',
      session_id: 'session-1',
      cwd: '/work',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Choose?', options: ['A', 'B'] }] },
      tool_use_id: 'u'.repeat(700),
      request_id: 'r'.repeat(700),
      notification_type: 'n'.repeat(200),
      message: 'm'.repeat(5000),
      title: 't'.repeat(700),
      arbitrary_private_field: 'must not be forwarded',
    });

    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.attempts, 1);
    assert.equal(result.payloads.length, 1);
    const payload = result.payloads[0];
    assert.equal(payload.event, 'PreToolUse');
    assert.equal(payload.tool_use_id, 'u'.repeat(512));
    assert.equal(payload.request_id, 'r'.repeat(512));
    assert.equal(payload.notification_type, 'n'.repeat(128));
    assert.equal(payload.message, 'm'.repeat(4000));
    assert.equal(payload.title, 't'.repeat(500));
    assert.deepEqual(payload.tool_input, { questions: [{ question: 'Choose?', options: ['A', 'B'] }] });
    assert.equal('arbitrary_private_field' in payload, false);
  });

  it('counts HTTP errors as failures, retries PermissionRequest, and keeps its allow output valid', () => {
    const result = runReport({
      hook_event_name: 'PermissionRequest',
      session_id: 'session-2',
      tool_name: 'Bash',
      tool_input: { command: 'true' },
    }, {
      FAKE_CURL_HTTP_FAILURES: '2',
      FAKE_CURL_RESPONSE: '{"auto_approve":true}',
    });

    assert.equal(result.status, 0);
    assert.equal(result.attempts, 3);
    assert.equal(result.stdout.trim(), '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}');
  });

  it('retries attention-critical Notification HTTP failures and emits no hook decision', () => {
    const result = runReport({
      hook_event_name: 'Notification',
      session_id: 'session-3',
      notification_type: 'permission_prompt',
      message: 'Claude needs attention',
      title: 'Permission needed',
    }, { FAKE_CURL_HTTP_FAILURES: '2' });

    assert.equal(result.status, 0);
    assert.equal(result.attempts, 3);
    assert.equal(result.stdout, '');
  });

  it('keeps PostToolUse reporting observational', () => {
    const result = runReport({
      hook_event_name: 'PostToolUse',
      session_id: 'session-post-tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu-question',
      tool_input: { questions: [{ question: 'Choose?' }] },
    });

    assert.equal(result.status, 0);
    assert.equal(result.attempts, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.payloads[0].tool_use_id, 'toolu-question');
  });

  it('does not retry a noncritical lifecycle event', () => {
    const result = runReport({
      hook_event_name: 'SessionStart',
      session_id: 'session-4',
    }, { FAKE_CURL_HTTP_FAILURES: '3' });

    assert.equal(result.status, 0);
    assert.equal(result.attempts, 1);
    assert.equal(result.stdout, '');
  });
});

describe('Claude hook registration', () => {
  it('is additive and idempotent per event and matcher', () => {
    const settingsPath = join(fixtureDir, 'settings.json');
    const report = '/opt/control-center/cc-report.sh';
    const heartbeat = '/opt/control-center/cc-heartbeat.sh';
    const unrelated = '/opt/other/hook.sh';
    const initial = {
      model: 'claude-opus',
      permissions: { allow: ['Read'] },
      hooks: {
        Notification: [{
          matcher: '*',
          hooks: [
            { type: 'command', command: unrelated },
            { type: 'command', command: report },
          ],
        }],
        PreToolUse: [{ matcher: 'OtherTool', hooks: [{ type: 'command', command: report }] }],
        PostToolUse: [
          { matcher: 'Bash|Write', hooks: [{ type: 'command', command: unrelated }] },
          {
            matcher: 'Bash|Write|Edit|MultiEdit',
            hooks: [{ type: 'command', command: heartbeat, timeout: 5 }],
          },
          { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: unrelated }] },
          { matcher: 'OtherTool', hooks: [{ type: 'command', command: report }] },
        ],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(initial, null, 2));

    const runRegister = () => execFileSync('python3', [registerScript, report, heartbeat, settingsPath], {
      encoding: 'utf8',
    });
    runRegister();
    const once = JSON.parse(readFileSync(settingsPath, 'utf8'));
    runRegister();
    const twice = JSON.parse(readFileSync(settingsPath, 'utf8'));

    assert.deepEqual(twice, once);
    assert.equal(twice.model, initial.model);
    assert.deepEqual(twice.permissions, initial.permissions);
    assert.ok(twice.hooks.Notification[0].hooks.some(hook => hook.command === unrelated));

    const commandsFor = (event, matcher) => twice.hooks[event]
      .filter(group => group.matcher === matcher)
      .flatMap(group => group.hooks)
      .map(hook => hook.command);
    const count = (values, wanted) => values.filter(value => value === wanted).length;

    assert.equal(count(commandsFor('PreToolUse', 'AskUserQuestion'), report), 1);
    assert.equal(count(commandsFor('PostToolUse', 'AskUserQuestion'), report), 1);
    assert.equal(count(commandsFor('PostToolUseFailure', 'AskUserQuestion'), report), 1);
    assert.equal(count(commandsFor('PostToolUse', 'Bash|Write|Edit|MultiEdit'), heartbeat), 1);
    assert.equal(count(commandsFor('PostToolUse', 'OtherTool'), report), 1,
      'an existing report command under a different matcher must be preserved');

    for (const event of ['UserPromptSubmit', 'Elicitation', 'ElicitationResult']) {
      assert.equal(count(commandsFor(event, undefined), report), 1, `${event} should use the report hook`);
    }
    assert.equal(twice.hooks.Notification
      .flatMap(group => group.hooks)
      .filter(hook => hook.command === report).length, 1,
      'omitted and wildcard all-event matchers should be idempotent');
    assert.equal(count(commandsFor('PostToolUse', 'AskUserQuestion'), unrelated), 1);
  });
});
