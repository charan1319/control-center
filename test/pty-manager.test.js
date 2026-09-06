import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// pty-manager imports config, which creates the data directory for the DB path.
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-pty-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
const { exactTarget } = await import('../pty-manager.js');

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
