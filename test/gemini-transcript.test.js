import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getGeminiPreview, getGeminiTranscriptFingerprint, readGeminiTranscript } from '../gemini-transcript.js';

const START = '2026-12-10T15:00:00.000Z';
const PROMPT = '2026-12-10T15:00:01.000Z';
const ANSWER = '2026-12-10T15:00:02.000Z';
const metadata = { sessionId: 'fixture-session', projectHash: 'fixture-project', startTime: START, lastUpdated: ANSWER };

function fixture(t, content = '') {
  const directory = mkdtempSync(join(tmpdir(), 'cc-gemini-transcript-'));
  const path = join(directory, 'session-fixture.jsonl');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return path;
}

function jsonl(records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

function user(id = 'user', content = 'Inspect the project.', timestamp = PROMPT) {
  return { id, type: 'user', timestamp, content };
}

function gemini(options = {}) {
  return { id: 'answer', type: 'gemini', timestamp: ANSWER, content: 'The project looks good.', model: 'gemini-fixture', ...options };
}

function tool(options = {}) {
  return {
    id: 'tool-1', name: 'run_shell_command', args: { command: 'pwd' },
    status: 'success', timestamp: ANSWER,
    result: [{ functionResponse: { name: 'run_shell_command', response: { output: '/work/example' } } }],
    ...options,
  };
}

describe('Gemini native transcript adapter', () => {
  it('marks generated startup context as system text and shows inline tool calls once', (t) => {
    const path = fixture(t, jsonl([
      metadata,
      user('context', '<session_context>Generated workspace description</session_context>', START),
      user(),
      gemini({
        content: [
          { functionCall: { id: 'tool-1', name: 'run_shell_command', args: { command: 'pwd' } } },
          { functionCall: { id: 'tool-2', name: 'read_file', args: { file_path: 'README.md' } } },
        ],
        toolCalls: [tool()],
      }),
    ]));
    const result = readGeminiTranscript(path);
    assert.deepEqual(result.entries.map(entry => entry.type), ['system', 'user', 'tool_use', 'tool_result', 'tool_use']);
    assert.equal(result.entries.at(-1).tool_name, 'read_file');
    assert.equal(result.startedAt, PROMPT);
    assert.equal(result.turnComplete, false);
  });

  it('maps legacy JSON text, display text, thoughts, tools, results, and status messages', (t) => {
    const longPrompt = `Keep these lines:\n${'x'.repeat(1800)}\nEnd.`;
    const path = fixture(t, {
      ...metadata,
      messages: [
        user('user', [{ text: 'expanded prompt' }]),
        { ...user('visible-user', longPrompt), displayContent: [{ text: longPrompt }] },
        gemini({
          id: 'tools', content: '', thoughts: [{ subject: 'Inspecting', description: 'Checking the directory.', timestamp: ANSWER }],
          toolCalls: [tool(), tool({ id: 'tool-2', name: 'read_file', args: { file_path: '/missing' }, status: 'error', result: [{ text: 'File not found' }] })],
          tokens: { input: 12, output: 3, total: 15 },
        }),
        gemini({ timestamp: '2026-12-10T10:00:03-05:00', content: [{ text: 'Complete answer.\n' }, { text: 'All lines retained.' }], tokens: { total: 20 } }),
        { id: 'notice', type: 'info', timestamp: '2026-12-10T15:00:04Z', content: 'Session saved.' },
      ],
    });
    const result = readGeminiTranscript(path);
    assert.deepEqual(result.entries.map(entry => entry.type), ['user', 'user', 'thinking', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'assistant', 'system']);
    assert.equal(result.entries[1].content, longPrompt);
    assert.equal(result.entries[2].content, 'Inspecting\n\nChecking the directory.');
    assert.equal(result.entries[3].tool_name, 'run_shell_command');
    assert.equal(result.entries[3].tool_input_summary, 'pwd');
    assert.deepEqual(JSON.parse(result.entries[3].tool_input_full), { command: 'pwd' });
    assert.match(result.entries[4].content, /\/work\/example/);
    assert.equal(result.entries[4].is_error, false);
    assert.equal(result.entries[6].content, 'File not found');
    assert.equal(result.entries[6].is_error, true);
    assert.equal(result.entries[7].timestamp, '2026-12-10T15:00:03.000Z');
    assert.equal(result.entries[7].stop_reason, 'end_turn');
    assert.equal(result.entries[8].subtype, 'meta');
    assert.equal(result.turnComplete, true);
    assert.equal(result.model, 'gemini-fixture');
    assert.equal(result.startedAt, PROMPT);
    assert.equal(result.totalTokens, 35);
    assert.equal(getGeminiPreview(path), 'Complete answer.\nAll lines retained.');
  });

  it('replays replacement rows and single or batch content/result patches without duplicate messages', (t) => {
    const path = fixture(t, jsonl([
      metadata, user(),
      gemini({ id: 'tools', content: '', toolCalls: [tool({ status: 'executing', result: undefined })], tokens: { total: 10 } }),
      gemini({ id: 'tools', content: '', toolCalls: [tool()], tokens: { total: 12 } }),
      gemini({ content: 'Old answer.', tokens: { total: 9 } }),
      { $patch: { id: 'answer', content: [{ text: 'First revision.' }] } },
      { $patch: { updates: [
        { id: 'tools', toolCalls: [{ id: 'tool-1', result: [{ text: 'Trimmed tool output.' }] }] },
        { id: 'answer', content: 'Final revision.' },
        { id: 'missing', content: 'Never added.' },
      ] } },
    ]));
    const result = readGeminiTranscript(path);
    assert.deepEqual(result.entries.map(entry => entry.type), ['user', 'tool_use', 'tool_result', 'assistant']);
    assert.equal(result.entries[2].content, 'Trimmed tool output.');
    assert.equal(result.entries[3].content, 'Final revision.');
    assert.equal(result.totalTokens, 21);
    assert.equal(getGeminiPreview(path), 'Final revision.');
  });

  it('applies inclusive rewinds, removals, and partial history ordering', (t) => {
    const path = fixture(t, jsonl([
      metadata, user('u1', 'First prompt.'), gemini({ id: 'a1', content: 'First answer.' }),
      user('u2', 'Discarded prompt.'), gemini({ id: 'a2', content: 'Discarded answer.' }),
      { $rewindTo: 'u2' },
      user('u3', 'Replacement prompt.', '2026-12-10T15:00:05Z'),
      gemini({ id: 'a3', content: 'Replacement answer.', timestamp: '2026-12-10T15:00:06Z' }),
      { id: 'temporary', type: 'warning', timestamp: ANSWER, content: 'Removed warning.' },
      { $patch: { removeIds: ['temporary', 17], orderIds: ['a3', 'u3', 'a3', 'unknown'] } },
    ]));
    const result = readGeminiTranscript(path);
    assert.deepEqual(result.entries.map(entry => entry.content), ['First prompt.', 'First answer.', 'Replacement answer.', 'Replacement prompt.']);
    assert.equal(result.turnComplete, false);
    assert.equal(result.startedAt, '2026-12-10T15:00:05.000Z');
    assert.equal(getGeminiPreview(path), 'Replacement answer.');
  });

  it('clears all messages when the rewind target is absent, matching upstream replay', (t) => {
    const path = fixture(t, jsonl([metadata, user(), gemini(), { $rewindTo: 'absent' }]));
    const result = readGeminiTranscript(path);
    assert.deepEqual(result.entries, []);
    assert.equal(result.model, null);
    assert.equal(result.startedAt, null);
    assert.equal(getGeminiPreview(path), null);
  });

  it('replaces the full history for legacy $set checkpoints and accepts embedded initial messages', (t) => {
    const path = fixture(t, jsonl([
      { ...metadata, messages: [user('old', 'Old prompt.'), gemini({ content: 'Old answer.' })] },
      { $set: { messages: [user('new', 'New prompt.'), gemini({ id: 'new-answer', content: 'New answer.' })], summary: 'New summary' } },
      { $set: { lastUpdated: '2026-12-10T15:30:00Z' } },
    ]));
    assert.deepEqual(readGeminiTranscript(path).entries.map(entry => entry.content), ['New prompt.', 'New answer.']);
    assert.equal(getGeminiPreview(path), 'New answer.');
  });

  it('does not complete at tool success and accepts a later answer in the same Gemini message', (t) => {
    const path = fixture(t, jsonl([metadata, user(), gemini({ content: 'I will inspect it.', toolCalls: [tool({ status: 'executing', result: undefined })] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, false);
    appendFileSync(path, jsonl([gemini({ content: 'I will inspect it.', toolCalls: [tool()] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, false, 'tool success still needs a model continuation');
    appendFileSync(path, jsonl([{ $patch: { id: 'answer', content: 'I inspected it. Everything is ready.' } }]));
    const result = readGeminiTranscript(path);
    assert.equal(result.turnComplete, true);
    assert.deepEqual(result.entries.map(entry => entry.type), ['user', 'tool_use', 'tool_result', 'assistant']);
    assert.equal(result.entries.at(-1).content, 'I inspected it. Everything is ready.');
    assert.equal(result.entries.at(-1).stop_reason, 'end_turn');
  });

  it('recognizes a full replacement answer after tools and keeps an outstanding tool busy', (t) => {
    const path = fixture(t, jsonl([metadata, user(), gemini({ timestamp: '2026-12-10T15:00:04Z', toolCalls: [tool()] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, true);
    appendFileSync(path, jsonl([gemini({ timestamp: '2026-12-10T15:00:05Z', content: 'Still working.', toolCalls: [tool({ status: 'awaiting_approval', result: undefined })] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, false);
  });

  it('keeps a tool-only or thoughts-only message busy, while a recorded terminal error ends the turn', (t) => {
    const path = fixture(t, jsonl([metadata, user()]));
    assert.equal(readGeminiTranscript(path).turnComplete, false);
    appendFileSync(path, jsonl([gemini({ content: '', toolCalls: [tool()] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, false);
    appendFileSync(path, jsonl([gemini({ id: 'thinking', content: '', thoughts: [{ subject: '', description: 'Working.' }] })]));
    assert.equal(readGeminiTranscript(path).turnComplete, false);
    appendFileSync(path, jsonl([{ id: 'error', type: 'error', timestamp: ANSWER, content: 'Request failed.' }]));
    assert.equal(readGeminiTranscript(path).turnComplete, true);
    assert.equal(getGeminiPreview(path), null);
  });

  it('paginates shared timestamps without gaps or duplicates, including multiple entries per message', (t) => {
    const records = [metadata];
    for (let i = 0; i < 12; i++) {
      const timestamp = new Date(Date.parse(START) + Math.floor(i / 4) * 1000).toISOString();
      records.push(user(`user-${i}`, `Prompt ${i}`, timestamp));
      records.push(gemini({ id: `answer-${i}`, timestamp, content: `Answer ${i}`, toolCalls: [tool({ id: `tool-${i}`, args: { command: `echo ${i}` } })] }));
    }
    const path = fixture(t, jsonl(records));
    const full = readGeminiTranscript(path);
    let page = readGeminiTranscript(path, { limit: 7 });
    let loaded = page.entries;
    for (let pages = 0; page.hasMore && pages < 20; pages++) {
      const before = loaded[0].timestamp;
      const skip = loaded.filter(entry => entry.timestamp === before).length;
      page = readGeminiTranscript(path, { limit: 7, before, skip });
      loaded = [...page.entries, ...loaded];
      assert.equal(page.startedAt, full.startedAt, 'turn metadata describes the entire transcript');
    }
    assert.equal(page.hasMore, false);
    assert.deepEqual(loaded, full.entries);
    assert.deepEqual(readGeminiTranscript(path, { limit: 1000, before: '2026-12-10T10:00:00-05:00' }).entries, full.entries.filter(entry => entry.timestamp === START));
  });

  it('detects same-size rewrites even when mtime is restored and reloads previews and persisted usage', (t) => {
    const path = fixture(t, { ...metadata, messages: [user(), gemini({ content: 'Answer A', tokens: { total: 12 } })] });
    const before = statSync(path);
    const fingerprint = getGeminiTranscriptFingerprint(path);
    assert.equal(getGeminiPreview(path), 'Answer A');
    const original = readFileSync(path, 'utf8');
    const replacement = original.replace('Answer A', 'Answer B').replace('"total": 12', '"total": 34');
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(replacement));
    writeFileSync(path, replacement);
    utimesSync(path, before.atime, before.mtime);
    assert.notEqual(getGeminiTranscriptFingerprint(path), fingerprint);
    assert.equal(getGeminiPreview(path), 'Answer B');
    assert.equal(readGeminiTranscript(path).totalTokens, 34);
    const sibling = `${path}.replacement`;
    writeFileSync(sibling, replacement);
    const beforeRename = getGeminiTranscriptFingerprint(path);
    renameSync(sibling, path);
    assert.notEqual(getGeminiTranscriptFingerprint(path), beforeRename);
  });

  it('paginates by rendered positions after explicit history reordering', (t) => {
    const path = fixture(t, jsonl([
      metadata,
      user('u1', 'Prompt one.', '2026-12-10T15:00:01Z'),
      gemini({ id: 'a1', content: 'Answer one.', timestamp: '2026-12-10T15:00:02Z' }),
      user('u2', 'Prompt two.', '2026-12-10T15:00:03Z'),
      gemini({ id: 'a2', content: 'Answer two.', timestamp: '2026-12-10T15:00:04Z' }),
      { $patch: { orderIds: ['a2', 'u2'] } },
    ]));
    const full = readGeminiTranscript(path).entries;
    let page = readGeminiTranscript(path, { limit: 1 });
    let loaded = page.entries;
    for (let i = 0; page.hasMore && i < 10; i++) {
      const before = loaded[0].timestamp;
      const skip = loaded.filter(entry => entry.timestamp === before).length;
      page = readGeminiTranscript(path, { limit: 1, before, skip });
      loaded = [...page.entries, ...loaded];
    }
    assert.equal(page.hasMore, false);
    assert.deepEqual(loaded, full);
  });

  it('ignores incomplete JSONL appends and malformed rows, then reads the completed append', (t) => {
    const path = fixture(t, jsonl([metadata, user(), gemini()]));
    appendFileSync(path, 'broken row\n' + JSON.stringify(user('next', 'Next prompt.', '2026-12-10T15:00:10Z')).slice(0, -1));
    assert.equal(getGeminiPreview(path), 'The project looks good.');
    assert.equal(readGeminiTranscript(path).entries.length, 2);
    appendFileSync(path, '}\n');
    assert.equal(readGeminiTranscript(path).entries.length, 3);
    assert.equal(readGeminiTranscript(path).turnComplete, false);
  });

  it('returns safe empty snapshots for missing, directory, invalid, and headless stream-json inputs', (t) => {
    const path = fixture(t);
    const directory = `${path}.directory`;
    mkdirSync(directory);
    const empty = { entries: [], hasMore: false, turnComplete: true, model: null, startedAt: null, totalTokens: null };
    for (const content of ['', '{"sessionId":', 'null', '[]', jsonl([
      { type: 'init', session_id: 'headless', model: 'gemini-fixture' },
      { type: 'message', role: 'assistant', content: 'This is a different protocol.' },
    ])]) {
      writeFileSync(path, content);
      assert.deepEqual(readGeminiTranscript(path), empty);
      assert.equal(getGeminiPreview(path), null);
    }
    for (const missing of [`${path}.missing`, directory, null]) {
      assert.deepEqual(readGeminiTranscript(missing), empty);
      assert.equal(getGeminiPreview(missing), null);
      assert.equal(getGeminiTranscriptFingerprint(missing), null);
    }
  });

  it('does not estimate absent token usage or expose encoded binary tool results', (t) => {
    const path = fixture(t, {
      ...metadata,
      messages: [user(), gemini({ content: '', toolCalls: [tool({ result: [{ inlineData: { mimeType: 'image/png', data: 'PRIVATE_BINARY_FIXTURE' } }] })] })],
    });
    const result = readGeminiTranscript(path);
    assert.equal(result.totalTokens, null);
    assert.equal(result.entries.at(-1).content, '[Attachment]');
    assert.equal(JSON.stringify(result).includes('PRIVATE_BINARY_FIXTURE'), false);
  });
});
