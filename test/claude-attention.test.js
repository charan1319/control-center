import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { readClaudeQuestionState } from '../claude-attention.js';

function jsonl(...records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

function ask(id, input, timestamp = '2026-10-03T12:00:00.000Z', extra = {}) {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }],
    },
    ...extra,
  };
}

function toolResults(...blocks) {
  return {
    type: 'user',
    sourceToolAssistantUUID: 'assistant-record-id',
    message: { role: 'user', content: blocks },
  };
}

function result(id, content = 'Your questions have been answered: "Pick?"="A". You can now continue with these answers in mind.') {
  return { type: 'tool_result', tool_use_id: id, content };
}

describe('Claude AskUserQuestion attention detector', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-claude-attention-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let serial = 0;
  const pathFor = content => {
    const file = join(dir, `transcript-${serial++}.jsonl`);
    writeFileSync(file, content);
    return file;
  };

  it('returns unknown for missing, empty, non-file, and invalid bounds', () => {
    assert.deepEqual(readClaudeQuestionState(join(dir, 'missing.jsonl')), { state: 'unknown' });
    assert.deepEqual(readClaudeQuestionState(pathFor('')), { state: 'unknown' });
    assert.deepEqual(readClaudeQuestionState(dir), { state: 'unknown' });
    assert.deepEqual(readClaudeQuestionState(pathFor(jsonl({ type: 'metadata' })), { maxBytes: 0 }), { state: 'unknown' });

    const target = pathFor(jsonl(ask('ask-behind-link', {})));
    const link = join(dir, 'transcript-link.jsonl');
    symlinkSync(target, link);
    assert.deepEqual(readClaudeQuestionState(link), { state: 'unknown' });
  });

  it('returns the exact structured AskUserQuestion call as pending', () => {
    const input = { questions: [{ question: 'Choose a mode', header: 'Mode', options: [] }] };
    const file = pathFor(jsonl(
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Should I continue?' }] } },
      ask('ask-1', input),
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'pending',
      question: {
        id: 'ask-1',
        tool_name: 'AskUserQuestion',
        tool_input: input,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
    });
  });

  it('requires the exact tool name and never infers a question from prose', () => {
    const file = pathFor(jsonl({
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'text', text: 'Which option do you want?' },
        { type: 'tool_use', id: 'near-miss', name: 'askuserquestion', input: {} },
      ] },
    }));
    assert.deepEqual(readClaudeQuestionState(file), { state: 'unknown' });
  });

  it('resolves only the matching result while ignoring parallel tool results', () => {
    const pendingFile = pathFor(jsonl(
      ask('ask-2', { questions: [{ question: 'Pick' }] }),
      toolResults(result('bash-1', 'command output')),
      { type: 'progress', data: { growing: true } },
    ));
    assert.equal(readClaudeQuestionState(pendingFile).state, 'pending');

    const resolvedFile = pathFor(jsonl(
      ask('ask-2', { questions: [{ question: 'Pick' }] }),
      toolResults(result('bash-1', 'command output'), result('ask-2')),
    ));
    assert.deepEqual(readClaudeQuestionState(resolvedFile), {
      state: 'resolved',
      resolvedIds: ['ask-2'],
    });
  });

  it('reports a canonical result whose Ask tool_use is outside the bounded tail', () => {
    const oldAsk = jsonl(ask('ask-before-window', { questions: [{ question: 'Old question' }] }));
    const growth = jsonl({ type: 'metadata', payload: 'x'.repeat(12_000) });
    const answer = jsonl(toolResults(result('ask-before-window')));
    const file = pathFor(oldAsk + growth + answer);

    assert.deepEqual(readClaudeQuestionState(file, { maxBytes: Buffer.byteLength(answer) + 128 }), {
      state: 'resolved',
      resolvedIds: ['ask-before-window'],
    });
  });

  it('keeps the latest unresolved question when calls overlap', () => {
    const inputA = { questions: [{ question: 'A?' }] };
    const inputB = { questions: [{ question: 'B?' }] };
    const both = pathFor(jsonl(ask('ask-a', inputA), ask('ask-b', inputB)));
    assert.equal(readClaudeQuestionState(both).question.id, 'ask-b');

    const latestResolved = pathFor(jsonl(
      ask('ask-a', inputA),
      ask('ask-b', inputB),
      toolResults(result('ask-b')),
    ));
    assert.deepEqual(readClaudeQuestionState(latestResolved), {
      state: 'pending',
      question: {
        id: 'ask-a', tool_name: 'AskUserQuestion', tool_input: inputA,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
      resolvedIds: ['ask-b'],
    });
  });

  it('treats a real next human message as cancellation of earlier questions', () => {
    const file = pathFor(jsonl(
      ask('ask-3', { questions: [{ question: 'Pick' }] }),
      {
        type: 'user', timestamp: '2026-10-03T12:00:30.000Z',
        promptSource: 'typed', origin: { kind: 'human' },
        message: { role: 'user', content: 'I want to take a different approach.' },
      },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] } },
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'resolved',
      resolvedIds: ['ask-3'],
      cancelled: true,
      cancelledAt: '2026-10-03T12:00:30.000Z',
    });
  });

  it('lets a human message clear a remembered question outside the tail', () => {
    const file = pathFor(jsonl(
      { type: 'metadata', payload: 'x'.repeat(10_000) },
      {
        type: 'user', timestamp: '2026-10-03T12:02:00.000Z',
        promptSource: 'user', origin: { kind: 'human' },
        message: { role: 'user', content: [{ type: 'text', text: 'New request' }] },
      },
    ));
    assert.deepEqual(readClaudeQuestionState(file, { maxBytes: 1024 }), {
      state: 'resolved',
      cancelled: true,
      cancelledAt: '2026-10-03T12:02:00.000Z',
    });
  });

  it('treats an interrupt as cancellation', () => {
    const file = pathFor(jsonl(
      ask('ask-4', { questions: [{ question: 'Pick' }] }),
      {
        type: 'user', timestamp: '2026-10-03T12:03:00.000Z',
        sourceToolAssistantUUID: 'synthetic-source',
        message: { role: 'user', content: '[Request interrupted by user]' },
      },
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'resolved',
      resolvedIds: ['ask-4'],
      cancelled: true,
      cancelledAt: '2026-10-03T12:03:00.000Z',
    });
  });

  it('keeps the cancellation timestamp older than a newly observed question', () => {
    const input = { questions: [{ question: 'New question' }] };
    const file = pathFor(jsonl(
      {
        type: 'user', timestamp: '2026-10-03T11:59:00.000Z',
        promptSource: 'typed', origin: { kind: 'human' },
        message: { role: 'user', content: 'Start this task' },
      },
      ask('ask-after-human', input, '2026-10-03T12:00:00.000Z'),
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'pending',
      question: {
        id: 'ask-after-human', tool_name: 'AskUserQuestion', tool_input: input,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
      cancelled: true,
      cancelledAt: '2026-10-03T11:59:00.000Z',
    });
  });

  it('ignores sidechains, queue transport, and system or tool metadata', () => {
    const input = { questions: [{ question: 'Still waiting?' }] };
    const file = pathFor(jsonl(
      ask('sidechain-ask', {}, undefined, { isSidechain: true }),
      ask('ask-5', input),
      { type: 'queue-operation', operation: 'enqueue', content: 'queued user-looking text' },
      {
        type: 'user', isMeta: true,
        message: { role: 'user', content: 'system metadata' },
      },
      {
        type: 'user', promptSource: 'system', origin: { kind: 'peer' },
        message: { role: 'user', content: [{ type: 'text', text: 'peer result' }] },
      },
      toolResults(result('unrelated-tool', 'ordinary output')),
      {
        type: 'user', isSidechain: true,
        message: { role: 'user', content: [result('ask-5')] },
      },
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'pending',
      question: {
        id: 'ask-5', tool_name: 'AskUserQuestion', tool_input: input,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
    });
  });

  it('does not treat unmarked Claude system injections as human answers', () => {
    const input = { questions: [{ question: 'Still waiting?' }] };
    const file = pathFor(jsonl(
      ask('ask-system-injections', input),
      {
        type: 'user',
        message: { role: 'user', content: '<task-notification><summary>Done</summary></task-notification>' },
      },
      {
        type: 'user',
        message: { role: 'user', content: '<command-name>/status</command-name>' },
      },
      {
        type: 'user',
        message: { role: 'user', content: '[Project context pulse update]' },
      },
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'pending',
      question: {
        id: 'ask-system-injections', tool_name: 'AskUserQuestion', tool_input: input,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
    });
  });

  it('stays resolved after later assistant work in the reused tail', () => {
    const file = pathFor(jsonl(
      ask('ask-6', { questions: [{ question: 'Pick' }] }),
      toolResults(result('ask-6')),
      {
        type: 'assistant', timestamp: '2026-10-03T12:01:00.000Z',
        message: { role: 'assistant', content: [
          { type: 'text', text: 'Continuing with the answer.' },
          { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/x' } },
        ] },
      },
      toolResults(result('read-1', 'file contents')),
    ));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'resolved', resolvedIds: ['ask-6'],
    });
  });

  it('bounds large files and skips a partial first line plus malformed last line', () => {
    const huge = JSON.stringify({ type: 'metadata', payload: 'x'.repeat(2 * 1024 * 1024) }) + '\n';
    const input = { questions: [{ question: 'Visible tail question' }] };
    const validTail = jsonl(ask('ask-tail', input));
    const file = pathFor(huge + validTail + '{"type":"user","message":');

    assert.deepEqual(readClaudeQuestionState(file, { maxBytes: 2048 }), {
      state: 'pending',
      question: {
        id: 'ask-tail', tool_name: 'AskUserQuestion', tool_input: input,
        timestamp: '2026-10-03T12:00:00.000Z',
      },
    });
  });

  it('recognizes a canonical declined result outside the Ask window', () => {
    const file = pathFor(jsonl(toolResults(result(
      'ask-cancelled',
      'User declined to answer questions',
    ))));
    assert.deepEqual(readClaudeQuestionState(file), {
      state: 'resolved', resolvedIds: ['ask-cancelled'],
    });
  });
});
