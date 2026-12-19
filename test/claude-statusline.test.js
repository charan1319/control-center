import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const registerScript = join(repoRoot, 'hooks', 'register-claude-statusline.py');

// The input Claude Code documents for a status line script, trimmed to the
// parts this one reads (https://code.claude.com/docs/en/statusline).
const INPUT = {
  session_id: 'session-1',
  version: '2.1.340',
  cwd: '/work/private-project',
  transcript_path: '/home/me/.claude/projects/x/session-1.jsonl',
  model: { id: 'claude-opus-5-5', display_name: 'Opus' },
  cost: { total_cost_usd: 1.25, total_api_duration_ms: 2300 },
  context_window: { total_input_tokens: 15500, total_output_tokens: 1200 },
  prompt_cache: { requests: 14 },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
    seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
  },
};

let fixtureDir;
let fakeBin;
let hooksDir;
let script;
let capture;

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'cc-statusline-'));
  fakeBin = join(fixtureDir, 'bin');
  hooksDir = join(fixtureDir, 'hooks');
  mkdirSync(fakeBin);
  mkdirSync(hooksDir);
  // The script looks for the earlier command beside itself, so it is run from a
  // copy: the checkout must never gain a cc-statusline.next.
  script = join(hooksDir, 'cc-statusline.sh');
  copyFileSync(join(repoRoot, 'hooks', 'cc-statusline.sh'), script);
  chmodSync(script, 0o755);
  capture = join(fixtureDir, 'posted.jsonl');
  writeFileSync(join(fakeBin, 'curl'), `#!/bin/sh
url=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d|--data|--data-raw) shift; payload="$1" ;;
    http*) url="$1" ;;
  esac
  shift
done
printf '%s\\t%s\\n' "$url" "$payload" >> "$FAKE_CURL_CAPTURE"
`);
  chmodSync(join(fakeBin, 'curl'), 0o755);
});

afterEach(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function run(input, extraEnv = {}) {
  const result = spawnSync(script, [], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      CC_SKIP_REPORT: '0',
      CC_SERVER_URL: 'http://invalid.test:1',
      FAKE_CURL_CAPTURE: capture,
      ...extraEnv,
    },
  });
  if (result.error) throw new Error(`status line failed to execute: ${result.error.message}; stderr=${result.stderr}`);
  return result;
}

// The POST is detached from the script on purpose, so it lands a moment later.
async function posted({ expectNone = false } = {}) {
  for (let i = 0; i < (expectNone ? 6 : 40); i += 1) {
    if (existsSync(capture)) break;
    await sleep(50);
  }
  if (!existsSync(capture)) return [];
  return readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const [url, payload] = line.split('\t');
    return { url, payload: JSON.parse(payload) };
  });
}

describe('Claude status line script', () => {
  it('posts the two windows and nothing that identifies the work', async () => {
    const result = run(INPUT);
    assert.equal(result.status, 0);
    const [post] = await posted();
    assert.equal(post.url, 'http://invalid.test:1/api/hooks/statusline');
    assert.deepEqual(post.payload, {
      session_id: 'session-1',
      version: '2.1.340',
      rate_limits: {
        five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
        seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
      },
      fingerprint: { api_ms: 2300, requests: 14, input: 15500, output: 1200 },
    });
    assert.ok(!JSON.stringify(post.payload).includes('private-project'));
  });

  it('prints a line of its own when no status line was configured before', () => {
    assert.equal(run(INPUT).stdout.trim(), '[Opus]  5h 24%  7d 41%');
    const bare = run({ model: { display_name: 'Sonnet' } });
    assert.equal(bare.stdout.trim(), '[Sonnet]');
  });

  it('posts nothing before the session has limits to report', async () => {
    run({ session_id: 's', model: { display_name: 'Opus' } });
    assert.deepEqual(await posted({ expectNone: true }), []);
  });

  it('sends one window when the other is absent', async () => {
    run({ ...INPUT, rate_limits: { seven_day: INPUT.rate_limits.seven_day } });
    const [post] = await posted();
    assert.deepEqual(post.payload.rate_limits, { five_hour: null, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } });
  });

  it('runs the earlier status line with the same input and shows its output', async () => {
    writeFileSync(join(hooksDir, 'cc-statusline.next'), `jq -r '"mine: \\(.model.display_name) in \\(.cwd)"'\n`);
    const result = run(INPUT);
    assert.equal(result.stdout.trim(), 'mine: Opus in /work/private-project');
    assert.equal((await posted()).length, 1, 'the limits are still reported');
  });

  it('stays out of the dashboard for runs marked CC_SKIP_REPORT, but still draws the line', async () => {
    const result = run(INPUT, { CC_SKIP_REPORT: '1' });
    assert.equal(result.stdout.trim(), '[Opus]  5h 24%  7d 41%');
    assert.deepEqual(await posted({ expectNone: true }), []);
  });

  it('never fails on input it cannot read', async () => {
    const result = run('not json at all');
    assert.equal(result.status, 0);
    assert.deepEqual(await posted({ expectNone: true }), []);
  });
});

describe('Claude status line registration', () => {
  const register = (...args) => spawnSync('python3', [registerScript, ...args], { encoding: 'utf8' });
  const readSettings = path => JSON.parse(readFileSync(path, 'utf8'));

  it('registers itself where there was no status line, and can be removed again', () => {
    const settings = join(fixtureDir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ model: 'opus', hooks: { Stop: [] } }));
    const result = register(script, settings);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readSettings(settings), {
      model: 'opus',
      hooks: { Stop: [] },
      statusLine: { type: 'command', command: script },
    });
    assert.ok(existsSync(`${settings}.bak`));
    assert.ok(!existsSync(join(hooksDir, 'cc-statusline.next')));

    assert.match(register(script, settings).stdout, /already registered/);

    assert.equal(register('--remove', script, settings).status, 0);
    assert.deepEqual(readSettings(settings), { model: 'opus', hooks: { Stop: [] } });
  });

  it('keeps an existing status line running behind it, and puts it back on removal', () => {
    const settings = join(fixtureDir, 'settings.json');
    const mine = { type: 'command', command: '~/.claude/statusline.sh --compact', padding: 2, refreshInterval: 30 };
    writeFileSync(settings, JSON.stringify({ statusLine: mine }));

    assert.equal(register(script, settings).status, 0);
    assert.deepEqual(readSettings(settings).statusLine, { ...mine, command: script });
    assert.equal(readFileSync(join(hooksDir, 'cc-statusline.next'), 'utf8'), '~/.claude/statusline.sh --compact\n');

    // Registering twice must not chain the script to itself.
    register(script, settings);
    assert.equal(readFileSync(join(hooksDir, 'cc-statusline.next'), 'utf8'), '~/.claude/statusline.sh --compact\n');

    assert.equal(register('--remove', script, settings).status, 0);
    assert.deepEqual(readSettings(settings).statusLine, mine);
    assert.ok(!existsSync(join(hooksDir, 'cc-statusline.next')));
  });

  it('does not bring back a status line the user has since removed', () => {
    const settings = join(fixtureDir, 'settings.json');
    writeFileSync(join(hooksDir, 'cc-statusline.next'), 'old-command\n');
    writeFileSync(settings, '{}');
    assert.equal(register(script, settings).status, 0);
    assert.ok(!existsSync(join(hooksDir, 'cc-statusline.next')));
  });

  it('leaves someone else\'s status line alone on removal', () => {
    const settings = join(fixtureDir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'their-line' } }));
    assert.match(register('--remove', script, settings).stdout, /nothing to remove/);
    assert.deepEqual(readSettings(settings).statusLine, { type: 'command', command: 'their-line' });
  });

  it('refuses a settings file it cannot parse rather than overwriting it', () => {
    const settings = join(fixtureDir, 'settings.json');
    writeFileSync(settings, '{ "model": ');
    const result = register(script, settings);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to touch/);
    assert.equal(readFileSync(settings, 'utf8'), '{ "model": ');
  });
});
