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

  // Wording verified against the Codex 0.153.4 binary, which contains
  // "Would you like to make the following edits?" and NOT "apply the following
  // changes" — the earlier fixture invented a string Codex never prints.
  it('recognizes an edit approval prompt', () => {
    const p = parseCodexPrompt('  Would you like to make the following edits?\n  M src/a.py\n› 1. Yes (y)\n  Press enter to confirm or esc to cancel\n');
    assert.equal(p.tool_name, 'apply_patch');
    assert.equal(p.tool_input, null);
  });

  it('falls back to a generic approval for other prompt wordings', () => {
    // e.g. "…grant these permissions?" / "…send input to the existing terminal?"
    const p = parseCodexPrompt('  Would you like to grant these permissions?\n› 1. Yes (y)\n  Press enter to confirm or esc to cancel\n');
    assert.equal(p.tool_name, 'approval');
  });

  it('matches the confirm footer regardless of key capitalization', () => {
    const p = parseCodexPrompt('  Would you like to run the following command?\n  $ ls\n› 1. Yes (y)\n  Press Enter to confirm or Esc to cancel\n');
    assert.ok(p);
    assert.equal(p.tool_name, 'exec');
  });

  it('returns null when no prompt is on screen', () => {
    assert.equal(parseCodexPrompt('◦ Running ls\n  │ a.txt\n› \n'), null);
    assert.equal(parseCodexPrompt(''), null);
    assert.equal(parseCodexPrompt(null), null);
  });

  // Captured from codex-cli 0.153 launched in a directory it had not seen.
  // No rollout exists while this is on screen, so nothing else can notice it.
  const TRUST_PROMPT = `
> You are in /tmp/cc-codex-check
  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt
  injection. Trusting the directory allows project-local config, hooks, and exec policies to load.
› 1. Yes, continue
  2. No, quit
  Press enter to continue
`;

  it('recognizes the directory-trust onboarding dialog with its directory', () => {
    const p = parseCodexPrompt(TRUST_PROMPT);
    assert.deepEqual(p, { tool_name: 'trust_directory', tool_input: '/tmp/cc-codex-check' });
  });

  it('surfaces other numbered Enter-to-continue dialogs with their question', () => {
    const p = parseCodexPrompt('  Codex was updated. Enable the new sandbox?\n› 1. Yes\n  2. Not now\n  Press enter to continue\n');
    assert.deepEqual(p, { tool_name: 'dialog', tool_input: 'Codex was updated. Enable the new sandbox?' });
  });

  it('does not mistake ordinary output mentioning Enter for a dialog', () => {
    assert.equal(parseCodexPrompt('• I wrote: "Press enter to continue" into the README\n  1. done\n› \n'), null);
  });
});
