import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.CC_DB_PATH = join(mkdtempSync(join(tmpdir(), 'cc-codex-prompt-')), 'test.sqlite');
process.env.CC_PORT = '0';
const { parseCodexPrompt } = await import('../server.js');

// Layout of a codex-cli 0.153 approval prompt as captured from a tmux pane
// (the command wraps over several lines at the pane width).
const COMMAND_PROMPT = `
◦ Running /home/user/bin/python -B
  │ analysis/
  │ replay_worker
  │ … +9 lines
  Would you like to run the following command?
  Environment: local
  Reason: Allow the next worker to use the shared
  process view under the four-worker limit?
  $ /home/user/bin/python -B
  analysis/replay_worker.py execute-session
  --manifest results/manifest.json --concurrency 4
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that
     start with \`/home/user/bin/python -B\` (p)
  3. No, and tell Codex what to do differently
     (esc)
  Press enter to confirm or esc to cancel
`;

describe('parseCodexPrompt', () => {
  it('recognizes a command approval prompt and reassembles the wrapped command', () => {
    const p = parseCodexPrompt(COMMAND_PROMPT);
    assert.ok(p);
    assert.equal(p.tool_name, 'exec');
    assert.equal(p.tool_input, '/home/user/bin/python -B analysis/replay_worker.py execute-session --manifest results/manifest.json --concurrency 4');
  });

  it('recognizes a patch approval prompt', () => {
    const p = parseCodexPrompt('  Would you like to apply the following changes?\n  M src/a.py\n› 1. Yes (y)\n  Press enter to confirm or esc to cancel\n');
    assert.equal(p.tool_name, 'apply_patch');
    assert.equal(p.tool_input, null);
  });

  it('returns null when no prompt is on screen', () => {
    assert.equal(parseCodexPrompt('◦ Running ls\n  │ a.txt\n› \n'), null);
    assert.equal(parseCodexPrompt(''), null);
    assert.equal(parseCodexPrompt(null), null);
  });
});
