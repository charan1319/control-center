import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-subagent-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer, subagentLiveness } = await import('../server.js');
const { summarizeSubagentTask, readSubagentTask, readSubagentActivity, readSubagentMeta } = await import('../transcript.js');

// A delegating agent repeats the same role preamble to every subagent it
// spawns, so the opening words of these prompts are identical across agents and
// say nothing about any of them. Shapes taken from real subagent transcripts.
describe('summarizeSubagentTask', () => {
  it('skips the preamble every subagent shares', () => {
    const prompt = [
      'You are a bounded implementation delegate in a neuroscience analysis project with strict',
      'evidence discipline: stay inside scope, never modify frozen checkouts, report facts only.',
      '',
      'Revise the M2 remaining-case acceptance tooling to address an independent review.',
    ].join('\n');
    assert.equal(summarizeSubagentTask(prompt),
      'Revise the M2 remaining-case acceptance tooling to address an independent review.');
  });

  it('steps over markdown headings to reach the work', () => {
    const prompt = 'You are a delegate.\n\n## Context\n\nA frozen pytest harness ran the M2 reducer and failed.';
    assert.equal(summarizeSubagentTask(prompt), 'A frozen pytest harness ran the M2 reducer and failed.');
  });

  it('keeps a prompt that has no preamble', () => {
    const prompt = 'Two quick questions about Claude Code custom agent definitions and the Agent tool:';
    assert.equal(summarizeSubagentTask(prompt), prompt);
  });

  it('ignores scraps too short to be the task', () => {
    const prompt = 'You are a delegate.\n\n## Task\n\nFacts only.\n\nApply a small v3 delta to the M2 reducer and run the harness once.';
    assert.equal(summarizeSubagentTask(prompt), 'Apply a small v3 delta to the M2 reducer and run the harness once.');
  });

  it('strips list markers so a bulleted task reads as a sentence', () => {
    assert.equal(summarizeSubagentTask('- Verify that v2 implements the agreed reducer contract.'),
      'Verify that v2 implements the agreed reducer contract.');
  });

  it('truncates on a boundary rather than mid-flow', () => {
    const long = 'Rebuild the acceptance harness ' + 'x'.repeat(400);
    const out = summarizeSubagentTask(long);
    assert.ok(out.length <= 150, `${out.length} chars`);
    assert.ok(out.endsWith('…'));
  });

  it('falls back to the preamble rather than showing nothing', () => {
    const out = summarizeSubagentTask('You are a bounded delegate and nothing else was said.');
    assert.ok(out.startsWith('You are a bounded delegate'), out);
  });

  it('has nothing to say about nothing', () => {
    assert.equal(summarizeSubagentTask(''), '');
    assert.equal(summarizeSubagentTask(null), '');
  });
});

describe('reading a subagent transcript', () => {
  const file = join(tmpDir, 'agent-abc123.jsonl');
  before(() => {
    writeFileSync(file, [
      JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'You are a delegate.\n\nRun the frozen harness once and report the exit code.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Starting the run.' }] } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'set -eu\nROOT=/tmp/harness\npytest -q' } }] } }),
    ].join('\n') + '\n');
  });

  it('reads the task it was handed', () => {
    assert.equal(readSubagentTask(file), 'Run the frozen harness once and report the exit code.');
  });

  it('reports the most recent tool call as what it is doing', () => {
    const a = readSubagentActivity(file);
    assert.equal(a.tool, 'Bash');
    // Collapsed to one line: a heredoc would otherwise wreck a one-line strip.
    assert.ok(!a.detail.includes('\n'), JSON.stringify(a.detail));
    assert.match(a.detail, /pytest -q/);
  });

  it('falls back to the agent\'s words when it has run no tool', () => {
    const wordsOnly = join(tmpDir, 'agent-words.jsonl');
    writeFileSync(wordsOnly, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Summarize the findings.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Reading the results now.' }] } }),
    ].join('\n') + '\n');
    assert.deepEqual(readSubagentActivity(wordsOnly), { tool: '', detail: 'Reading the results now.' });
  });

  it('does not fall over on a file that is not there', () => {
    assert.equal(readSubagentTask(join(tmpDir, 'nope.jsonl')), '');
    assert.equal(readSubagentActivity(join(tmpDir, 'nope.jsonl')), null);
  });
});

describe('GET /api/sessions/:id/subagents', () => {
  let app;
  const PARENT = 'parent-1';
  const transcript = join(tmpDir, 'proj', 'parent-1.jsonl');

  before(async () => {
    mkdirSync(join(dirname(transcript), 'parent-1', 'subagents'), { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n');
    writeFileSync(join(dirname(transcript), 'parent-1', 'subagents', 'agent-kid1.jsonl'), [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'You are a delegate.\n\nCheck the reducer output against the contract.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'reduce', path: 'src/' } }] } }),
    ].join('\n') + '\n');

    app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: PARENT, cwd: '/tmp/p', transcript_path: transcript, tmux_session: 'cctest-none' } });
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SubagentStart', session_id: PARENT, agent_id: 'kid1', parent_session_id: PARENT, cwd: '/tmp/p', transcript_path: transcript } });
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SubagentStart', session_id: PARENT, agent_id: 'kid2', parent_session_id: PARENT, cwd: '/tmp/p', transcript_path: transcript } });
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SubagentStop', session_id: PARENT, agent_id: 'kid2', parent_session_id: PARENT } });
  });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  it('reports what a running subagent is working on', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${PARENT}/subagents` });
    assert.equal(res.statusCode, 200);
    const { subagents } = res.json();
    const kid = subagents.find(s => s.session_id === 'kid1');
    assert.ok(kid, `kid1 missing from ${JSON.stringify(subagents.map(s => s.session_id))}`);
    assert.equal(kid.task, 'Check the reducer output against the contract.');
    assert.equal(kid.activity.tool, 'Grep');
    assert.ok(kid.running_seconds >= 0);
  });

  it('leaves out the ones that have finished', async () => {
    // Their result is already in the parent's transcript as a task notification.
    const { subagents } = (await app.inject({ method: 'GET', url: `/api/sessions/${PARENT}/subagents` })).json();
    assert.ok(!subagents.some(s => s.session_id === 'kid2'), 'a stopped subagent must not be listed');
  });

  it('says nothing for a session with no subagents', async () => {
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: 'lonely', cwd: '/tmp/l', tmux_session: 'cctest-none' } });
    const res = await app.inject({ method: 'GET', url: '/api/sessions/lonely/subagents' });
    assert.deepEqual(res.json(), { subagents: [] });
  });

  it('404s for a session that does not exist', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions/no-such/subagents' });
    assert.equal(res.statusCode, 404);
  });
});

// Claude Code writes agent-<id>.meta.json beside each subagent transcript with
// the short label the delegating agent wrote for the job. That beats anything
// recoverable from the prompt, so it wins when present.
describe('readSubagentMeta', () => {
  it('reads the description the delegating agent wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-meta-'));
    const jsonl = join(dir, 'agent-kid.jsonl');
    writeFileSync(jsonl, '');
    writeFileSync(join(dir, 'agent-kid.meta.json'), JSON.stringify({
      agentType: 'general-purpose',
      description: 'Preserve M2 acceptance and reduction evidence',
      toolUseId: 'toolu_01LrTH',
      spawnDepth: 1,
      model: 'opus',
    }));
    assert.deepEqual(readSubagentMeta(jsonl), {
      description: 'Preserve M2 acceptance and reduction evidence',
      agentType: 'general-purpose',
      model: 'opus',
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('is absent rather than fatal when no meta file was written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-meta-'));
    const jsonl = join(dir, 'agent-kid.jsonl');
    writeFileSync(jsonl, '');
    assert.equal(readSubagentMeta(jsonl), null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('survives a corrupt meta file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-meta-'));
    const jsonl = join(dir, 'agent-kid.jsonl');
    writeFileSync(jsonl, '');
    writeFileSync(join(dir, 'agent-kid.meta.json'), '{ not json');
    assert.equal(readSubagentMeta(jsonl), null);
    rmSync(dir, { recursive: true, force: true });
  });
});

// A subagent ends properly with SubagentStop. One that dies with its parent —
// Claude Code hitting a usage limit — sends nothing, and its row goes on saying
// "active". Five such rows sat in the dashboard for over two hours claiming to
// be working while their transcripts had not been touched since they died, and
// the parent was alive and heartbeating the whole time, so parent state proves
// nothing. The subagent's own transcript is the signal.
describe('subagentLiveness', () => {
  const MIN = 60_000;
  const base = { now: 200 * MIN, startedMs: 100 * MIN, staleAfterMs: 30 * MIN };

  it('is running while its transcript is being written', () => {
    const r = subagentLiveness({ ...base, mtimeMs: 200 * MIN });
    assert.equal(r.running, true);
    assert.equal(r.quietMs, 0);
  });

  // The real numbers from the crash: dead ones silent 133+ minutes, live ones
  // being written that second.
  it('is not running when it stopped writing two hours ago', () => {
    const r = subagentLiveness({ ...base, mtimeMs: 200 * MIN - 135 * MIN });
    assert.equal(r.running, false);
    assert.equal(Math.round(r.quietMs / MIN), 135);
  });

  it('gives a long command room to finish before calling it dead', () => {
    // Silent 29 minutes inside one Bash call is work, not death.
    assert.equal(subagentLiveness({ ...base, mtimeMs: 200 * MIN - 29 * MIN }).running, true);
    assert.equal(subagentLiveness({ ...base, mtimeMs: 200 * MIN - 31 * MIN }).running, false);
  });

  it('judges a just-spawned agent by its age when it has written nothing yet', () => {
    assert.equal(subagentLiveness({ ...base, mtimeMs: NaN, startedMs: 200 * MIN - MIN }).running, true);
    assert.equal(subagentLiveness({ ...base, mtimeMs: NaN, startedMs: 200 * MIN - 90 * MIN }).running, false);
  });

  it('assumes running when there is nothing at all to go on', () => {
    assert.equal(subagentLiveness({ ...base, mtimeMs: NaN, startedMs: NaN }).running, true);
  });
});
