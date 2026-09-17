import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

import { getOpenCodePreview, readOpenCodeTranscript } from '../opencode-transcript.js';

const PROJECT_DIR = '/work/example-project';

function createFixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'cc-opencode-transcript-'));
  const dbPath = join(stateDir, 'data', 'opencode', 'opencode.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE session (
      id text PRIMARY KEY,
      project_id text NOT NULL,
      workspace_id text,
      parent_id text,
      slug text NOT NULL,
      directory text NOT NULL,
      path text,
      title text NOT NULL,
      version text NOT NULL,
      share_url text,
      summary_additions integer,
      summary_deletions integer,
      summary_files integer,
      summary_diffs text,
      metadata text,
      cost real DEFAULT 0 NOT NULL,
      tokens_input integer DEFAULT 0 NOT NULL,
      tokens_output integer DEFAULT 0 NOT NULL,
      tokens_reasoning integer DEFAULT 0 NOT NULL,
      tokens_cache_read integer DEFAULT 0 NOT NULL,
      tokens_cache_write integer DEFAULT 0 NOT NULL,
      revert text,
      permission text,
      agent text,
      model text,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      time_compacting integer,
      time_archived integer
    );
    CREATE INDEX session_parent_idx ON session (parent_id);

    CREATE TABLE message (
      id text PRIMARY KEY,
      session_id text NOT NULL,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      data text NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session (id) ON DELETE CASCADE
    );
    CREATE INDEX message_session_time_created_id_idx
      ON message (session_id, time_created, id);

    CREATE TABLE part (
      id text PRIMARY KEY,
      message_id text NOT NULL,
      session_id text NOT NULL,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      data text NOT NULL,
      FOREIGN KEY (message_id) REFERENCES message (id) ON DELETE CASCADE
    );
    CREATE INDEX part_message_id_id_idx ON part (message_id, id);
    CREATE INDEX part_session_idx ON part (session_id);
  `);

  const addSession = db.prepare(`
    INSERT INTO session (
      id, project_id, parent_id, slug, directory, title, version,
      time_created, time_updated
    ) VALUES (
      @id, 'project-fixture', @parentId, @slug, @directory, @title, '1.18.30',
      @created, @updated
    )
  `);
  const addMessage = db.prepare(`
    INSERT INTO message (id, session_id, time_created, time_updated, data)
    VALUES (@id, @sessionId, @created, @updated, @data)
  `);
  const addPart = db.prepare(`
    INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
    VALUES (@id, @messageId, @sessionId, @created, @updated, @data)
  `);

  t.after(() => {
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  return {
    stateDir,
    db,
    session({ id, parentId = null, created, updated = created, directory = PROJECT_DIR }) {
      addSession.run({
        id,
        parentId,
        slug: `slug-${id}`,
        directory,
        title: `Fixture ${id}`,
        created,
        updated,
      });
    },
    message({ id, sessionId, created, updated = created, data }) {
      addMessage.run({ id, sessionId, created, updated, data: JSON.stringify(data) });
    },
    part({ id, messageId, sessionId, created, updated = created, data }) {
      addPart.run({ id, messageId, sessionId, created, updated, data: JSON.stringify(data) });
    },
  };
}

function userMessage(created) {
  return {
    role: 'user',
    time: { created },
    agent: 'build',
    model: { providerID: 'opencode', modelID: 'union-alpha' },
    summary: { diffs: [] },
  };
}

function assistantMessage(created, options = {}) {
  const data = {
    parentID: options.parentID,
    role: 'assistant',
    mode: 'build',
    agent: 'build',
    path: { cwd: PROJECT_DIR, root: PROJECT_DIR },
    cost: 0,
    tokens: options.tokens || {
      input: 10,
      output: 2,
      reasoning: 0,
      cache: { read: 3, write: 1 },
    },
    modelID: 'union-alpha',
    providerID: 'opencode',
    time: { created },
  };
  if (options.completed != null) data.time.completed = options.completed;
  if (options.finish != null) data.finish = options.finish;
  if (options.error != null) data.error = options.error;
  return data;
}

describe('OpenCode SQLite transcript adapter', () => {
  it('keeps every /new root in order, excludes subagents, and maps text and tool states', (t) => {
    const fixture = createFixture(t);
    const oldPrompt = [
      'Please inspect the generated report.',
      'Keep every line break intact:',
      'x'.repeat(1800),
      'End of the first prompt.',
    ].join('\n');
    const oldAnswer = [
      'I inspected it carefully.',
      'The result spans multiple lines.',
      'y'.repeat(1900),
      'That is the complete first answer.',
    ].join('\n');
    const newPrompt = 'This prompt starts after /new.\nTreat it as a second root conversation.';
    const newAnswer = 'This is the latest assistant answer.\nIt should drive the card preview.';

    fixture.session({ id: 'ses_root_1', created: 1_000, updated: 1_900 });
    fixture.message({
      id: 'msg_user_1', sessionId: 'ses_root_1', created: 1_100,
      data: userMessage(1_100),
    });
    fixture.part({
      id: 'prt_user_1', messageId: 'msg_user_1', sessionId: 'ses_root_1', created: 1_101,
      data: { type: 'text', text: oldPrompt },
    });

    fixture.message({
      id: 'msg_tools_1', sessionId: 'ses_root_1', created: 1_200, updated: 1_260,
      data: assistantMessage(1_200, {
        parentID: 'msg_user_1', completed: 1_260, finish: 'tool-calls',
      }),
    });
    fixture.part({
      id: 'prt_tool_complete', messageId: 'msg_tools_1', sessionId: 'ses_root_1', created: 1_210,
      data: {
        type: 'tool', tool: 'write', callID: 'call-complete',
        state: {
          status: 'completed',
          input: { file_path: '/tmp/demo.js', content: 'export default 1;' },
          output: 'wrote /tmp/demo.js',
          time: { start: 1_210, end: 1_220 },
        },
      },
    });
    fixture.part({
      id: 'prt_tool_error', messageId: 'msg_tools_1', sessionId: 'ses_root_1', created: 1_230,
      data: {
        type: 'tool', tool: 'read', callID: 'call-error',
        state: {
          status: 'error',
          input: { file_path: '/tmp/missing.js' },
          error: 'ENOENT: file not found',
          time: { start: 1_230, end: 1_240 },
        },
      },
    });
    fixture.message({
      id: 'msg_answer_1', sessionId: 'ses_root_1', created: 1_300, updated: 1_360,
      data: assistantMessage(1_300, {
        parentID: 'msg_user_1', completed: 1_360, finish: 'stop',
      }),
    });
    fixture.part({
      id: 'prt_answer_1', messageId: 'msg_answer_1', sessionId: 'ses_root_1', created: 1_310,
      data: { type: 'text', text: oldAnswer, time: { start: 1_310, end: 1_350 } },
    });
    fixture.message({
      id: 'msg_running_1', sessionId: 'ses_root_1', created: 1_400,
      data: assistantMessage(1_400, { parentID: 'msg_user_1' }),
    });
    fixture.part({
      id: 'prt_tool_running', messageId: 'msg_running_1', sessionId: 'ses_root_1', created: 1_410,
      data: {
        type: 'tool', tool: 'grep', callID: 'call-running',
        state: {
          status: 'running',
          input: { pattern: 'needle', path: '/tmp' },
          time: { start: 1_410 },
        },
      },
    });

    fixture.session({
      id: 'ses_child', parentId: 'ses_root_1', created: 1_500, updated: 9_999,
    });
    fixture.message({
      id: 'msg_child', sessionId: 'ses_child', created: 1_510, updated: 9_999,
      data: assistantMessage(1_510, {
        completed: 9_999,
        finish: 'stop',
        tokens: { input: 90_000, output: 8_000, cache: { read: 7_000, write: 6_000 } },
      }),
    });
    fixture.part({
      id: 'prt_child', messageId: 'msg_child', sessionId: 'ses_child', created: 1_520, updated: 9_999,
      data: { type: 'text', text: 'SUBAGENT CONTENT MUST NOT APPEAR' },
    });

    fixture.session({ id: 'ses_root_2', created: 2_000, updated: 2_300 });
    fixture.message({
      id: 'msg_user_2', sessionId: 'ses_root_2', created: 2_100,
      data: userMessage(2_100),
    });
    fixture.part({
      id: 'prt_user_2', messageId: 'msg_user_2', sessionId: 'ses_root_2', created: 2_101,
      data: { type: 'text', text: newPrompt },
    });
    fixture.message({
      id: 'msg_answer_2', sessionId: 'ses_root_2', created: 2_200, updated: 2_290,
      data: assistantMessage(2_200, {
        parentID: 'msg_user_2',
        completed: 2_290,
        finish: 'stop',
        tokens: { input: 700, output: 61, reasoning: 4, cache: { read: 200, write: 30 } },
      }),
    });
    fixture.part({
      id: 'prt_answer_2', messageId: 'msg_answer_2', sessionId: 'ses_root_2', created: 2_210,
      data: { type: 'text', text: newAnswer, time: { start: 2_210, end: 2_280 } },
    });

    const transcript = readOpenCodeTranscript(fixture.stateDir, PROJECT_DIR);

    assert.deepEqual(
      transcript.entries.filter(entry => entry.type === 'user').map(entry => entry.content),
      [oldPrompt, newPrompt],
      'both top-level conversations should survive /new in chronological order',
    );
    assert.deepEqual(
      transcript.entries.filter(entry => entry.type === 'assistant').map(entry => entry.content),
      [oldAnswer, newAnswer],
    );
    assert.equal(
      transcript.entries.some(entry => entry.content.includes('SUBAGENT CONTENT')),
      false,
      'child OpenCode sessions are internal subagents, not new chat roots',
    );

    const toolUses = transcript.entries.filter(entry => entry.type === 'tool_use');
    const toolResults = transcript.entries.filter(entry => entry.type === 'tool_result');
    assert.deepEqual(toolUses.map(entry => entry.tool_name), ['write', 'read', 'grep']);
    assert.equal(toolUses[0].content, '/tmp/demo.js');
    assert.equal(toolUses[0].tool_input_summary, '/tmp/demo.js');
    assert.deepEqual(JSON.parse(toolUses[0].tool_input_full), {
      file_path: '/tmp/demo.js', content: 'export default 1;',
    });
    assert.deepEqual(
      toolResults.map(entry => ({ content: entry.content, is_error: entry.is_error })),
      [
        { content: 'wrote /tmp/demo.js', is_error: false },
        { content: 'ENOENT: file not found', is_error: true },
      ],
      'settled tools should emit results while a running tool should not',
    );
    const completedToolIndex = transcript.entries.findIndex(
      entry => entry.type === 'tool_use' && entry.tool_name === 'write',
    );
    const failedToolIndex = transcript.entries.findIndex(
      entry => entry.type === 'tool_use' && entry.tool_name === 'read',
    );
    const runningToolIndex = transcript.entries.findIndex(
      entry => entry.type === 'tool_use' && entry.tool_name === 'grep',
    );
    assert.equal(transcript.entries[completedToolIndex + 1].type, 'tool_result');
    assert.equal(transcript.entries[failedToolIndex + 1].type, 'tool_result');
    assert.notEqual(transcript.entries[runningToolIndex + 1]?.type, 'tool_result');
    assert.equal(
      transcript.entries.filter(entry => entry.type === 'assistant').at(-1).stop_reason,
      'end_turn',
    );
    assert.equal(transcript.turnComplete, true, 'the newest root ended with finish:stop');
    assert.deepEqual(transcript.contextUsage, { used: 930, output: 61, contextWindow: null });
    assert.ok(transcript.fingerprint);
    assert.equal(getOpenCodePreview(fixture.stateDir, PROJECT_DIR), newAnswer);
  });

  it('preserves every unknown-finish chunk and annotates its stable logical turn', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 3_000, updated: 3_900 });
    fixture.message({
      id: 'msg_user', sessionId: 'ses_root', created: 3_100,
      data: userMessage(3_100),
    });
    fixture.part({
      id: 'prt_user', messageId: 'msg_user', sessionId: 'ses_root', created: 3_101,
      data: { type: 'text', text: 'Give me the full assessment.' },
    });

    const addAssistantText = ({ id, partId, created, finish, text }) => {
      fixture.message({
        id, sessionId: 'ses_root', created, updated: created + 9,
        data: assistantMessage(created, {
          parentID: 'msg_user', completed: created + 9, finish,
        }),
      });
      fixture.part({
        id: partId, messageId: id, sessionId: 'ses_root', created: created + 1,
        data: { type: 'text', text },
      });
    };

    addAssistantText({
      id: 'msg_draft_1', partId: 'prt_draft_1', created: 3_200, finish: 'unknown',
      text: '## My assessment\n\nThis first attempt was truncated and restarted.',
    });
    addAssistantText({
      id: 'msg_draft_2', partId: 'prt_draft_2', created: 3_300, finish: 'unknown',
      text: '## Bottom line\n\nThis second attempt was also restarted.',
    });
    addAssistantText({
      id: 'msg_final_start', partId: 'prt_final_start', created: 3_400, finish: 'unknown',
      text: '# Consolidated assessment\n\nThis is the retained beginning.',
    });
    addAssistantText({
      id: 'msg_final_middle', partId: 'prt_final_middle', created: 3_500, finish: 'unknown',
      text: '## Assessment (continued)\n\nThis is the retained middle.',
    });
    addAssistantText({
      id: 'msg_final_end', partId: 'prt_final_end', created: 3_600, finish: 'stop',
      text: '5. (continued) This is the retained end.',
    });

    const transcript = readOpenCodeTranscript(fixture.stateDir);
    const assistants = transcript.entries.filter(entry => entry.type === 'assistant');
    assert.deepEqual(assistants.map(entry => entry.content), [
      '## My assessment\n\nThis first attempt was truncated and restarted.',
      '## Bottom line\n\nThis second attempt was also restarted.',
      '# Consolidated assessment\n\nThis is the retained beginning.',
      '## Assessment (continued)\n\nThis is the retained middle.',
      '5. (continued) This is the retained end.',
    ]);
    assert.equal(new Set(assistants.map(entry => entry.group_id)).size, 1);
    assert.match(assistants[0].group_id, /^opencode:ses_root:msg_user$/);
    assert.equal(assistants.at(-1).stop_reason, 'end_turn');
  });

  it('keeps an unknown-finish response when no replacement exists', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 4_000, updated: 4_300 });
    fixture.message({
      id: 'msg_user', sessionId: 'ses_root', created: 4_100,
      data: userMessage(4_100),
    });
    fixture.part({
      id: 'prt_user', messageId: 'msg_user', sessionId: 'ses_root', created: 4_101,
      data: { type: 'text', text: 'Answer briefly.' },
    });
    fixture.message({
      id: 'msg_answer', sessionId: 'ses_root', created: 4_200, updated: 4_210,
      data: assistantMessage(4_200, {
        parentID: 'msg_user', completed: 4_210, finish: 'unknown',
      }),
    });
    fixture.part({
      id: 'prt_answer', messageId: 'msg_answer', sessionId: 'ses_root', created: 4_201,
      data: { type: 'text', text: 'This is the only available response.' },
    });

    const transcript = readOpenCodeTranscript(fixture.stateDir);
    assert.deepEqual(
      transcript.entries.filter(entry => entry.type === 'assistant').map(entry => entry.content),
      ['This is the only available response.'],
    );
  });

  it('distinguishes busy, stopped, and terminal-error turns', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 10_000, updated: 10_500 });
    fixture.message({
      id: 'msg_user', sessionId: 'ses_root', created: 10_100,
      data: userMessage(10_100),
    });
    fixture.part({
      id: 'prt_user', messageId: 'msg_user', sessionId: 'ses_root', created: 10_101,
      data: { type: 'text', text: 'Run the checks.' },
    });
    assert.equal(readOpenCodeTranscript(fixture.stateDir).turnComplete, false);

    fixture.message({
      id: 'msg_assistant', sessionId: 'ses_root', created: 10_200,
      data: assistantMessage(10_200, { parentID: 'msg_user' }),
    });
    fixture.part({
      id: 'prt_partial', messageId: 'msg_assistant', sessionId: 'ses_root', created: 10_201,
      data: { type: 'text', text: 'A partial answer before the provider failed.' },
    });
    assert.equal(
      readOpenCodeTranscript(fixture.stateDir).turnComplete,
      false,
      'an assistant record without time.completed is still streaming',
    );

    const stopped = assistantMessage(10_200, {
      parentID: 'msg_user', completed: 10_300, finish: 'stop',
    });
    fixture.db.prepare('UPDATE message SET data = ?, time_updated = ? WHERE id = ?')
      .run(JSON.stringify(stopped), 10_300, 'msg_assistant');
    assert.equal(readOpenCodeTranscript(fixture.stateDir).turnComplete, true);

    const failed = assistantMessage(10_200, {
      parentID: 'msg_user',
      completed: 10_400,
      error: {
        name: 'APIError',
        data: { message: 'Provider endpoint unavailable', statusCode: 503, isRetryable: true },
      },
    });
    fixture.db.prepare('UPDATE message SET data = ?, time_updated = ? WHERE id = ?')
      .run(JSON.stringify(failed), 10_400, 'msg_assistant');
    const errored = readOpenCodeTranscript(fixture.stateDir);
    assert.equal(errored.turnComplete, true, 'a completed provider error is terminal');
    assert.deepEqual(
      errored.entries.find(entry => entry.type === 'system'),
      {
        type: 'system',
        subtype: 'meta',
        content: 'OpenCode error',
        detail: 'Provider endpoint unavailable',
        timestamp: new Date(10_400).toISOString(),
      },
      'the error remains visible even when the provider emitted partial text first',
    );
    assert.ok(
      errored.entries.findIndex(entry => entry.type === 'system')
        > errored.entries.findIndex(entry => entry.type === 'assistant'),
      'the failure notice should follow the partial response',
    );
  });

  it('detects a same-length in-place streaming part update without relying on row timestamps', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 20_000, updated: 20_100 });
    fixture.message({
      id: 'msg_user', sessionId: 'ses_root', created: 20_010,
      data: userMessage(20_010),
    });
    fixture.part({
      id: 'prt_user', messageId: 'msg_user', sessionId: 'ses_root', created: 20_011,
      data: { type: 'text', text: 'Stream a reply.' },
    });
    fixture.message({
      id: 'msg_assistant', sessionId: 'ses_root', created: 20_020,
      data: assistantMessage(20_020, { parentID: 'msg_user' }),
    });
    fixture.part({
      id: 'prt_streaming', messageId: 'msg_assistant', sessionId: 'ses_root',
      created: 20_021, updated: 20_021,
      data: { type: 'text', text: 'Partial answer', time: { start: 20_021 } },
    });

    const first = readOpenCodeTranscript(fixture.stateDir);
    const unchanged = readOpenCodeTranscript(fixture.stateDir);
    assert.ok(first.fingerprint);
    assert.equal(unchanged.fingerprint, first.fingerprint);

    fixture.db.prepare('UPDATE part SET data = ?, time_updated = ? WHERE id = ?').run(
      JSON.stringify({ type: 'text', text: 'Changed answer', time: { start: 20_021 } }),
      20_021,
      'prt_streaming',
    );

    const changed = readOpenCodeTranscript(fixture.stateDir);
    assert.notEqual(changed.fingerprint, first.fingerprint);
    assert.equal(
      changed.entries.find(entry => entry.type === 'assistant').content,
      'Changed answer',
    );
    assert.equal(getOpenCodePreview(fixture.stateDir), 'Changed answer');
  });

  it('paginates a bounded tail without gaps when timestamps collide', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 30_000, updated: 40_000 });
    const expected = [];
    for (let i = 0; i < 125; i++) {
      const suffix = String(i).padStart(3, '0');
      const created = 30_100 + Math.floor(i / 5);
      const content = `bounded message ${suffix}`;
      expected.push(content);
      fixture.message({
        id: `msg_${suffix}`, sessionId: 'ses_root', created,
        data: userMessage(created),
      });
      fixture.part({
        id: `prt_${suffix}`, messageId: `msg_${suffix}`, sessionId: 'ses_root', created,
        data: { type: 'text', text: content },
      });
    }

    let page = readOpenCodeTranscript(fixture.stateDir, PROJECT_DIR, { limit: 17 });
    let loaded = page.entries;
    while (page.hasMore) {
      const oldest = loaded.find(entry => entry.timestamp);
      const skip = loaded.filter(entry => entry.timestamp === oldest.timestamp).length;
      page = readOpenCodeTranscript(fixture.stateDir, PROJECT_DIR, {
        limit: 17,
        before: oldest.timestamp,
        skip,
      });
      loaded = [...page.entries, ...loaded];
    }

    assert.deepEqual(loaded.map(entry => entry.content), expected);
    assert.equal(new Set(loaded.map(entry => entry.content)).size, expected.length);
  });

  it('paginates provider errors by their displayed completion timestamp', (t) => {
    const fixture = createFixture(t);
    fixture.session({ id: 'ses_root', created: 50_000, updated: 60_000 });
    const expected = [];
    for (let i = 0; i < 10; i++) {
      const suffix = String(i).padStart(2, '0');
      const created = 50_100 + i * 10;
      const completed = created + 5;
      const detail = `provider failure ${suffix}`;
      expected.push(detail);
      fixture.message({
        id: `msg_error_${suffix}`, sessionId: 'ses_root', created, updated: completed,
        data: assistantMessage(created, {
          completed,
          error: { name: 'APIError', data: { message: detail } },
        }),
      });
    }

    let page = readOpenCodeTranscript(fixture.stateDir, PROJECT_DIR, { limit: 2 });
    let loaded = page.entries;
    let pages = 1;
    while (page.hasMore && pages++ < 20) {
      const oldest = loaded.find(entry => entry.timestamp);
      const skip = loaded.filter(entry => entry.timestamp === oldest.timestamp).length;
      page = readOpenCodeTranscript(fixture.stateDir, PROJECT_DIR, {
        limit: 2,
        before: oldest.timestamp,
        skip,
      });
      assert.ok(page.entries.length > 0, 'a hasMore page must advance instead of stalling empty');
      loaded = [...page.entries, ...loaded];
    }

    assert.equal(page.hasMore, false);
    assert.deepEqual(loaded.map(entry => entry.detail), expected);
  });
});
