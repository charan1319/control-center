import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// pty-manager imports config, which creates the data directory for the DB path.
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-pty-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
const { exactTarget, agentEnvironment } = await import('../pty-manager.js');

after(() => rmSync(tmpDir, { recursive: true, force: true }));

describe('pty-manager: exactTarget', () => {
  it('produces the =name: form that tmux resolves to exactly one session', () => {
    // "=" disables prefix matching; the trailing ":" makes the "=" apply to the
    // session part for pane-targeted commands (send-keys, capture-pane) too.
    assert.equal(exactTarget('cc-0'), '=cc-0:');
    assert.equal(exactTarget('cc-76503'), '=cc-76503:');
  });

  it('rejects names that are empty or contain shell/tmux metacharacters', () => {
    for (const bad of ['', 'cc-0; rm -rf /', 'cc 0', 'cc-0:', '=cc-0', 'a/b', null, undefined]) {
      assert.throws(() => exactTarget(bad), /Invalid tmux target/);
    }
  });
});

describe('pty-manager: agentEnvironment', () => {
  const base = {
    PATH: '/usr/bin', HOME: '/home/u', TERM: 'xterm', CC_PORT: '7700', CC_DB_PATH: './data/x.sqlite',
    DEEPSEEK_API_KEY: 'sk-secret', VAPID_PRIVATE_KEY: 'vp', VAPID_PUBLIC_KEY: 'vpub', VAPID_EMAIL: 'mailto:a@b',
    OPENCLAW_BIN: '/opt/openclaw', TELEGRAM_BOT_TOKEN: 'tok', GITHUB_TOKEN: 'gh',
  };

  it('drops the known secrets and everything the .env defines, keeping CC_* and the rest', () => {
    const envFile = join(tmpDir, 'env-a');
    writeFileSync(envFile, [
      '# comment', 'CC_PORT=7700', 'DEEPSEEK_API_KEY=sk-secret', 'export TELEGRAM_BOT_TOKEN=tok',
      '  OPENCLAW_BIN = /opt/openclaw', '', 'not a var line',
    ].join('\n'));
    const env = agentEnvironment(base, envFile);
    assert.deepEqual(Object.keys(env).sort(), ['CC_DB_PATH', 'CC_PORT', 'GITHUB_TOKEN', 'HOME', 'PATH', 'TERM']);
    assert.equal(env.PATH, '/usr/bin');
  });

  it('falls back to the fixed secret list when there is no .env', () => {
    const env = agentEnvironment(base, join(tmpDir, 'does-not-exist'));
    for (const k of ['DEEPSEEK_API_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_EMAIL']) assert.equal(k in env, false, k);
    for (const k of ['PATH', 'HOME', 'CC_PORT', 'OPENCLAW_BIN', 'TELEGRAM_BOT_TOKEN', 'GITHUB_TOKEN']) assert.equal(env[k], base[k], k);
  });

  it('does not mutate the source environment', () => {
    const copy = { ...base };
    agentEnvironment(copy, join(tmpDir, 'does-not-exist'));
    assert.deepEqual(copy, base);
  });
});
