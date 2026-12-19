import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAntigravityPreview, getAntigravityTranscriptFingerprint, readAntigravityTranscript } from '../antigravity-transcript.js';

// Authentic public CLI captures, not samples of the distinct stream-json wire.
// Row text is retained verbatim; tests below also mutate these verified shapes.
// agy 1.0.16: https://github.com/srjn45/warden/blob/main/internal/agentbackend/backends/testdata/antigravity/brain/7f05dc62-68b3-40a1-82b9-115546ed9592/.system_generated/logs/transcript.jsonl
// Git blob d8624d016def171ce36ae984f26de39849d780d4.
const CAPTURED_TOOL_ROWS = [
  {
    "step_index": 0,
    "source": "USER_EXPLICIT",
    "type": "USER_INPUT",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:21Z",
    "content": "<USER_REQUEST>\nCreate a new file named hello.txt in this directory containing exactly the single line: hello from agy. Then run the shell command: cat hello.txt. Then stop.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-07-05T11:14:21+02:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.5 Flash (Low). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.\n</USER_SETTINGS_CHANGE>"
  },
  {
    "step_index": 1,
    "source": "SYSTEM",
    "type": "CONVERSATION_HISTORY",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:21Z"
  },
  {
    "step_index": 2,
    "source": "MODEL",
    "type": "PLANNER_RESPONSE",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:21Z",
    "tool_calls": [
      {
        "name": "write_to_file",
        "args": {
          "CodeContent": "\"hello from agy\\n\"",
          "Description": "\"Create hello.txt file with specific content\"",
          "Overwrite": "true",
          "TargetFile": "\"/home/srjn45/.gemini/antigravity-cli/scratch/hello.txt\"",
          "toolAction": "\"Creating hello.txt file\"",
          "toolSummary": "\"Creating hello.txt file\""
        }
      }
    ]
  },
  {
    "step_index": 3,
    "source": "MODEL",
    "type": "CODE_ACTION",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:22Z",
    "content": "Created At: 2026-07-05T11:14:22+02:00\nCompleted At: 2026-07-05T11:14:22+02:00\nCreated file file:///home/srjn45/.gemini/antigravity-cli/scratch/hello.txt with requested content.\nIf relevant, proactively run terminal commands to execute this code for the USER. Don't ask for permission."
  },
  {
    "step_index": 4,
    "source": "SYSTEM",
    "type": "CHECKPOINT",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:22Z",
    "content": "{{ CHECKPOINT 0 }}\n **The earlier parts of this conversation have been truncated due to its long length. The following content summarizes the truncated context so that you may continue your work. **\n\n\n# USER Objective:\nCreate And Read File\n\n# User Requests\nThe following were user requests from the truncated conversation in chronological order:\n1. Create a new file named hello.txt in this directory containing exactly the single line: hello from agy. Then run the shell command: cat hello.txt. Then stop.\n\n# Conversation Logs\n\nReference the following log files for the full, untruncated conversation:\n\n- /home/srjn45/.gemini/antigravity-cli/brain/7f05dc62-68b3-40a1-82b9-115546ed9592/.system_generated/logs/transcript.jsonl\n\n**IMPORTANT: this summary is just for your reference. You may respond to my previous and future messages, but DO NOT ACKNOWLEDGE THIS CHECKPOINT MESSAGE. JUST READ IT BUT DO NOT MENTION IT, RESPOND TO IT, OR TAKE ACTION BECAUSE OF IT.**"
  },
  {
    "step_index": 5,
    "source": "MODEL",
    "type": "PLANNER_RESPONSE",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:22Z",
    "tool_calls": [
      {
        "name": "run_command",
        "args": {
          "CommandLine": "\"cat hello.txt\"",
          "Cwd": "\"/home/srjn45/.gemini/antigravity-cli/scratch\"",
          "WaitMsBeforeAsync": "5000",
          "toolAction": "\"Running cat command on hello.txt\"",
          "toolSummary": "\"Running cat command\""
        }
      }
    ]
  },
  {
    "step_index": 6,
    "source": "MODEL",
    "type": "RUN_COMMAND",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:23Z",
    "content": "Created At: 2026-07-05T11:14:23+02:00\nCompleted At: 2026-07-05T11:14:24+02:00\n\n\t\t\t\tThe command completed successfully.\n\t\t\t\tOutput:\n\t\t\t\thello from agy\r\n\n"
  },
  {
    "step_index": 7,
    "source": "MODEL",
    "type": "PLANNER_RESPONSE",
    "status": "DONE",
    "created_at": "2026-07-05T09:14:24Z",
    "content": "I have successfully:\n1. Created the file [hello.txt](file:///home/srjn45/.gemini/antigravity-cli/scratch/hello.txt) with the content \"hello from agy\".\n2. Executed `cat hello.txt` which outputted: `hello from agy`.\n\nAs requested, I will stop here."
  }
];

// agy 1.0.13, including a resume:
// https://github.com/srjn45/warden/blob/main/internal/agentbackend/backends/testdata/antigravity/brain/81c29863-bf4f-41ba-bf92-e5865ab529f1/.system_generated/logs/transcript.jsonl
// Git blob 3a12d1ba7cd4fe1dbfb7ba16a1921a259057248d.
const CAPTURED_TEXT_ROWS = [
  {
    "step_index": 0,
    "source": "USER_EXPLICIT",
    "type": "USER_INPUT",
    "status": "DONE",
    "created_at": "2026-06-28T10:04:18Z",
    "content": "<USER_REQUEST>\nReply with exactly this token and nothing else: WARDEN_FIXTURE_OK\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-06-28T12:04:18+02:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.5 Flash (Low). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.\n</USER_SETTINGS_CHANGE>"
  },
  {
    "step_index": 1,
    "source": "SYSTEM",
    "type": "CONVERSATION_HISTORY",
    "status": "DONE",
    "created_at": "2026-06-28T10:04:18Z"
  },
  {
    "step_index": 2,
    "source": "MODEL",
    "type": "PLANNER_RESPONSE",
    "status": "DONE",
    "created_at": "2026-06-28T10:04:18Z",
    "content": "WARDEN_FIXTURE_OK"
  },
  {
    "step_index": 3,
    "source": "SYSTEM",
    "type": "CHECKPOINT",
    "status": "DONE",
    "created_at": "2026-06-28T10:04:19Z",
    "content": "{{ CHECKPOINT 0 }}\n **The earlier parts of this conversation have been truncated due to its long length. The following content summarizes the truncated context so that you may continue your work. **\n\n\n# USER Objective:\nWARDEN_FIXTURE_OK\n\n# User Requests\nThe following were user requests from the truncated conversation in chronological order:\n1. Reply with exactly this token and nothing else: WARDEN_FIXTURE_OK\n\n# Conversation Logs\n\nReference the following log files for the full, untruncated conversation:\n\n- /home/srjn45/.gemini/antigravity-cli/brain/81c29863-bf4f-41ba-bf92-e5865ab529f1/.system_generated/logs/transcript.jsonl\n\n**IMPORTANT: this summary is just for your reference. You may respond to my previous and future messages, but DO NOT ACKNOWLEDGE THIS CHECKPOINT MESSAGE. JUST READ IT BUT DO NOT MENTION IT, RESPOND TO IT, OR TAKE ACTION BECAUSE OF IT.**"
  },
  {
    "step_index": 4,
    "source": "USER_EXPLICIT",
    "type": "USER_INPUT",
    "status": "DONE",
    "created_at": "2026-06-28T10:05:43Z",
    "content": "<USER_REQUEST>\nWhat exact token did I ask you to reply with in my previous message? Reply with just that token.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-06-28T12:05:43+02:00.\n</ADDITIONAL_METADATA>"
  },
  {
    "step_index": 5,
    "source": "SYSTEM",
    "type": "SYSTEM_MESSAGE",
    "status": "DONE",
    "created_at": "2026-06-28T10:05:43Z",
    "content": "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-06-28T10:05:43Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>"
  },
  {
    "step_index": 6,
    "source": "MODEL",
    "type": "PLANNER_RESPONSE",
    "status": "DONE",
    "created_at": "2026-06-28T10:05:43Z",
    "content": "WARDEN_FIXTURE_OK"
  }
];

const empty = { entries: [], hasMore: false, turnComplete: true, startedAt: null, model: null };

function jsonl(rows) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
}

function fixture(t, rows = [], name = 'transcript.jsonl') {
  const directory = mkdtempSync(join(tmpdir(), 'cc-antigravity-transcript-'));
  const path = join(directory, name);
  writeFileSync(path, typeof rows === 'string' ? rows : jsonl(rows));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return path;
}

function cloneRows(rows) {
  return structuredClone(rows);
}

describe('Antigravity native transcript adapter', () => {
  it('reads the authentic tool capture without exposing harness context as a user request', (t) => {
    const path = fixture(t, CAPTURED_TOOL_ROWS);
    const snapshot = readAntigravityTranscript(path);
    assert.deepEqual(snapshot.entries.map(entry => entry.type), ['user', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'assistant']);
    assert.equal(snapshot.entries[0].content, 'Create a new file named hello.txt in this directory containing exactly the single line: hello from agy. Then run the shell command: cat hello.txt. Then stop.');
    assert.equal(snapshot.entries[0].timestamp, '2026-07-05T09:14:21.000Z');
    assert.equal(snapshot.entries[1].tool_name, 'write_to_file');
    assert.equal(snapshot.entries[1].tool_input_summary, '/home/srjn45/.gemini/antigravity-cli/scratch/hello.txt');
    assert.deepEqual(JSON.parse(snapshot.entries[1].tool_input_full), CAPTURED_TOOL_ROWS[2].tool_calls[0].args, 'full input retains the native encoded arguments');
    assert.equal(snapshot.entries[2].tool_name, 'write_to_file');
    assert.equal(snapshot.entries[2].is_error, false);
    assert.equal(snapshot.entries[3].tool_input_summary, 'cat hello.txt');
    assert.match(snapshot.entries[4].content, /hello from agy/);
    assert.equal(snapshot.entries.at(-1).stop_reason, 'end_turn');
    assert.equal(snapshot.turnComplete, true);
    assert.equal(snapshot.model, null, 'a model name in injected user settings is not model telemetry');
    assert.equal(snapshot.startedAt, '2026-07-05T09:14:21.000Z');
    assert.equal(getAntigravityPreview(path), CAPTURED_TOOL_ROWS.at(-1).content);
  });

  it('reads the authentic resumed text capture and distinguishes system messages', (t) => {
    const path = fixture(t, CAPTURED_TEXT_ROWS, 'transcript_full.jsonl');
    const snapshot = readAntigravityTranscript(path);
    assert.deepEqual(snapshot.entries.map(entry => entry.type), ['user', 'assistant', 'user', 'system', 'assistant']);
    assert.equal(snapshot.entries[0].content, 'Reply with exactly this token and nothing else: WARDEN_FIXTURE_OK');
    assert.match(snapshot.entries[3].content, /server restart/);
    assert.equal(snapshot.entries[3].subtype, 'meta');
    assert.equal(snapshot.startedAt, '2026-06-28T10:05:43.000Z');
    assert.notEqual(snapshot.entries[1].group_id, snapshot.entries[4].group_id);
    assert.equal(snapshot.turnComplete, true);
    assert.equal(getAntigravityPreview(path), 'WARDEN_FIXTURE_OK');
  });

  it('uses the observed newer GENERIC result shape with thinking and model fields', (t) => {
    // GENERIC/content/error, PLANNER_RESPONSE/thinking/model, and object args
    // were observed in CLI 1.5.12–1.5.17 captures documented here:
    // https://github.com/rimio-ai/rimz/blob/main/docs/externals/agent-adapter/antigravity-reference.md#transcripts
    // https://harnessnotes.com/session-transcripts/format?harness=antigravity-cli
    const rows = cloneRows(CAPTURED_TOOL_ROWS);
    rows[2].thinking = 'Checking the requested file operation.';
    rows[2].model = 'gemini-4-neon-high';
    rows[3].type = 'GENERIC';
    rows[5].tool_calls[0].args = { CommandLine: 'cat hello.txt', Cwd: '/work/example', WaitMsBeforeAsync: 5000 };
    rows[6].type = 'GENERIC';
    rows[6].status = 'ERROR';
    rows[6].error = 'The command was denied.';
    rows[6].content = '';
    rows[7].model = 'gemini-3.8-flash-high';
    const snapshot = readAntigravityTranscript(fixture(t, rows));
    assert.deepEqual(snapshot.entries.map(entry => entry.type), ['user', 'thinking', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'assistant']);
    assert.equal(snapshot.entries[1].content, rows[2].thinking);
    assert.equal(snapshot.entries[4].tool_input_summary, 'cat hello.txt');
    assert.equal(snapshot.entries[5].is_error, true);
    assert.equal(snapshot.entries[5].content, rows[6].error);
    assert.equal(snapshot.model, 'gemini-3.8-flash-high');
    assert.equal(snapshot.turnComplete, true);
  });

  it('requires a completed no-tool reply after tool results and stays busy on unknown states', (t) => {
    const rows = cloneRows(CAPTURED_TOOL_ROWS);
    const path = fixture(t, rows.slice(0, 3));
    assert.equal(readAntigravityTranscript(path).turnComplete, false, 'a DONE planner that invokes a tool is not final');
    appendFileSync(path, jsonl(rows.slice(3, 7)));
    assert.equal(readAntigravityTranscript(path).turnComplete, false, 'successful tool results still need a continuation');
    appendFileSync(path, jsonl([rows[7]]));
    assert.equal(readAntigravityTranscript(path).turnComplete, true);
    for (const change of [
      { status: 'RUNNING' }, { content: '', thinking: 'Still checking.' },
      { tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }] },
      { tool_calls: ['unrecognized-format'] }, { tool_calls: {} },
      { truncated_fields: ['tool_calls'] },
    ]) {
      writeFileSync(path, jsonl([...rows.slice(0, 7), { ...rows[7], ...change }]));
      assert.equal(readAntigravityTranscript(path).turnComplete, false);
    }
    writeFileSync(path, jsonl([...rows, { ...rows[7], step_index: 8, type: 'NEW_STEP_KIND' }]));
    assert.equal(readAntigravityTranscript(path).turnComplete, false, 'unknown native steps must not claim completion');
    assert.equal(readAntigravityTranscript(path).entries.length, 6, 'unknown step fields are not interpreted');
  });

  it('keeps unknown call slots from mislabeling later tool results', (t) => {
    const rows = cloneRows(CAPTURED_TOOL_ROWS).slice(0, 4);
    rows[2].tool_calls.unshift('unrecognized-format');
    rows.push({ ...rows[3], step_index: 4 });
    const results = readAntigravityTranscript(fixture(t, rows)).entries.filter(entry => entry.type === 'tool_result');
    assert.equal(results[0].tool_name, undefined);
    assert.equal(results[1].tool_name, 'write_to_file');
  });

  it('does not treat tool errors or parked background work as a completed model response', (t) => {
    const rows = cloneRows(CAPTURED_TOOL_ROWS).slice(0, 4);
    rows[3].type = 'GENERIC';
    rows[3].status = 'ERROR';
    rows[3].error = 'Execution failed.';
    assert.equal(readAntigravityTranscript(fixture(t, rows)).turnComplete, false);
    rows[3].status = 'RUNNING';
    rows[3].error = undefined;
    rows[3].content = 'Tool is running as a background task with task id: fixture/task-3';
    const snapshot = readAntigravityTranscript(fixture(t, rows));
    assert.equal(snapshot.turnComplete, false);
    assert.equal(snapshot.entries.at(-1).status, 'RUNNING');
  });

  it('marks known native errors as system metadata without attributing them to a user', (t) => {
    // ERROR_MESSAGE is present in this public native transcript excerpt:
    // https://github.com/getpaseo/paseo/issues/7425
    const rows = cloneRows(CAPTURED_TEXT_ROWS).slice(0, 1);
    rows.push({
      step_index: 1, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE',
      created_at: '2026-10-19T13:10:46Z',
      error: 'The stream was interrupted. Please continue the task you were working on.',
      content: 'Error: The stream was interrupted. Please continue the task you were working on.',
    });
    const path = fixture(t, rows);
    const snapshot = readAntigravityTranscript(path);
    assert.deepEqual(snapshot.entries.map(entry => entry.type), ['user', 'system']);
    assert.match(snapshot.entries.at(-1).content, /stream was interrupted/);
    assert.equal(snapshot.turnComplete, true);
    assert.equal(getAntigravityPreview(path), null);
  });

  it('retains prompt whitespace and full text, while explicitly identifying compact-log truncation', (t) => {
    const rows = cloneRows(CAPTURED_TEXT_ROWS).slice(0, 3);
    const prompt = '  Keep indentation.\n\n' + 'x'.repeat(2500) + '\n  End.  ';
    rows[0].content = '<USER_REQUEST>\n' + prompt + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nInjected context.\n</ADDITIONAL_METADATA>';
    rows[2].truncated_fields = ['content'];
    const snapshot = readAntigravityTranscript(fixture(t, rows));
    assert.equal(snapshot.entries[0].content, prompt);
    assert.equal(snapshot.entries[2].type, 'system');
    assert.equal(snapshot.entries[2].subtype, 'meta');
    assert.equal(snapshot.entries[2].content, 'Antigravity truncated recorded fields: content.');
    rows[0].content = prompt;
    assert.equal(readAntigravityTranscript(fixture(t, rows)).entries[0].content, prompt);
  });

  it('paginates shared timestamps in native step order without duplicates or gaps', (t) => {
    const rows = cloneRows(CAPTURED_TOOL_ROWS);
    for (const row of rows) row.created_at = '2026-07-05T09:14:21Z';
    const path = fixture(t, rows);
    const full = readAntigravityTranscript(path);
    let page = readAntigravityTranscript(path, { limit: 2 });
    let loaded = page.entries;
    for (let i = 0; page.hasMore && i < 10; i++) {
      const before = loaded[0].timestamp;
      const skip = loaded.filter(entry => entry.timestamp === before).length;
      page = readAntigravityTranscript(path, { limit: 2, before, skip });
      loaded = [...page.entries, ...loaded];
      assert.equal(page.startedAt, full.startedAt);
      assert.equal(page.model, full.model);
    }
    assert.equal(page.hasMore, false);
    assert.deepEqual(loaded, full.entries);
    assert.deepEqual(readAntigravityTranscript(path, { limit: 100, before: '2026-07-05T05:14:20-04:00' }).entries, []);
    assert.deepEqual(readAntigravityTranscript(path, { limit: 100, before: '2026-07-05T05:14:21-04:00' }).entries, full.entries);
    writeFileSync(path, jsonl([...rows].reverse()));
    assert.deepEqual(readAntigravityTranscript(path).entries, full.entries, 'step_index gives native order');
  });

  it('ignores malformed and incomplete appends, then picks up the completed record', (t) => {
    const path = fixture(t, CAPTURED_TEXT_ROWS.slice(0, 3));
    const next = JSON.stringify(CAPTURED_TEXT_ROWS[4]);
    appendFileSync(path, 'malformed row\n' + next.slice(0, -1));
    assert.equal(readAntigravityTranscript(path).entries.length, 2);
    assert.equal(readAntigravityTranscript(path).turnComplete, true);
    appendFileSync(path, '}\n');
    assert.equal(readAntigravityTranscript(path).entries.length, 3);
    assert.equal(readAntigravityTranscript(path).turnComplete, false);
  });

  it('rereads same-length rewrites and atomic replacements without stale previews', (t) => {
    const path = fixture(t, CAPTURED_TEXT_ROWS.slice(0, 3));
    const stat = statSync(path);
    const original = readFileSync(path, 'utf8');
    const before = getAntigravityTranscriptFingerprint(path);
    assert.equal(getAntigravityPreview(path), 'WARDEN_FIXTURE_OK');
    const replacement = original.replaceAll('WARDEN_FIXTURE_OK', 'WARDEN_FIXTURE_V2');
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
    writeFileSync(path, replacement);
    utimesSync(path, stat.atime, stat.mtime);
    assert.notEqual(getAntigravityTranscriptFingerprint(path), before);
    assert.equal(getAntigravityPreview(path), 'WARDEN_FIXTURE_V2');
    assert.equal(readAntigravityTranscript(path).entries.at(-1).content, 'WARDEN_FIXTURE_V2');
    const replacementPath = path + '.replacement';
    writeFileSync(replacementPath, original);
    const beforeRename = getAntigravityTranscriptFingerprint(path);
    renameSync(replacementPath, path);
    assert.notEqual(getAntigravityTranscriptFingerprint(path), beforeRename);
    assert.equal(getAntigravityPreview(path), 'WARDEN_FIXTURE_OK');
  });

  it('returns safe empty snapshots for absent, invalid, and separate headless protocols', (t) => {
    const path = fixture(t);
    const directory = path + '.directory';
    mkdirSync(directory);
    for (const content of [
      '', 'null', '[]', '{', jsonl([{}, { type: 'USER_INPUT', content: 'Missing native fields.' }]),
      // Stream-json uses type/step_type, not native source/type/step_index rows.
      jsonl([
        { type: 'init', conversation_id: 'headless-fixture' },
        { type: 'step', step_type: 'user_input', status: 'done', content: 'A headless event.' },
        { type: 'step', step_type: 'planner_response', status: 'done', content: 'A headless answer.' },
        { type: 'result', response: 'A headless answer.', conversation_id: 'headless-fixture' },
      ]),
      jsonl(CAPTURED_TEXT_ROWS.slice(0, 3).map(row => ({ ...row, created_at: 'invalid' }))),
    ]) {
      writeFileSync(path, content);
      assert.deepEqual(readAntigravityTranscript(path), empty);
      assert.equal(getAntigravityPreview(path), null);
    }
    for (const missing of [null, path + '.missing', directory]) {
      assert.deepEqual(readAntigravityTranscript(missing), empty);
      assert.equal(getAntigravityPreview(missing), null);
      assert.equal(getAntigravityTranscriptFingerprint(missing), null);
    }
  });
});
