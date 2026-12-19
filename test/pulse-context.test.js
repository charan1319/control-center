import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const directory = mkdtempSync(join(tmpdir(), 'cc-pulse-context-'));
process.env.CC_DB_PATH = join(directory, 'control-center.sqlite');
const pulse = await import('../pulse.js');
const db = await import('../db.js');
const { CheckpointStore } = await import('../project-checkpoints.js');

after(() => {
  db.default.close();
  rmSync(directory, { recursive: true, force: true });
});

function addSession(id, label) {
  db.default.prepare(`
    INSERT INTO sessions (session_id, label, project, status)
    VALUES (?, ?, ?, 'active')
  `).run(id, label, `project-${id}`);
}

function addEntry(pulseId, { sessionId = null, type = 'status', content, createdAt }) {
  db.default.prepare(`
    INSERT INTO pulse_entries (pulse_id, session_id, entry_type, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(pulseId, sessionId, type, content, createdAt);
}

describe('bounded latest pulse context', () => {
  it('keeps a September update when an oversized March entry exceeds the budget', () => {
    addSession('timeline-agent', 'Timeline agent');
    const main = pulse.getOrCreateMainPulse('timeline-project');
    addEntry(main.id, {
      sessionId: 'timeline-agent',
      type: 'briefing',
      content: `MARCH_OLD ${'x'.repeat(2_000)}`,
      createdAt: '2026-03-01 09:00:00',
    });
    addEntry(main.id, {
      sessionId: 'timeline-agent',
      type: 'status',
      content: 'SEPTEMBER_LATEST remains visible',
      createdAt: '2026-09-30 15:30:00',
    });

    const context = pulse.assemblePulseContent(main.id, { charBudget: 180 });
    assert.match(context, /SEPTEMBER_LATEST/);
    assert.doesNotMatch(context, /MARCH_OLD/);
    assert.match(context, /2026-09-30T15:30:00Z/);
    assert.match(context, /\[source: Timeline agent\]/);
    assert.ok(context.length <= 180);
  });

  it('selects newest complete entries and renders the selection chronologically with source dates', () => {
    addSession('ordered-agent', 'Ordered agent');
    const main = pulse.getOrCreateMainPulse('ordered-project');
    addEntry(main.id, {
      sessionId: 'ordered-agent', type: 'status', content: 'JULY_TOO_OLD', createdAt: '2026-07-01 09:00:00',
    });
    addEntry(main.id, {
      sessionId: 'ordered-agent', type: 'status', content: 'AUGUST_SELECTED', createdAt: '2026-08-01 09:00:00',
    });
    addEntry(main.id, {
      sessionId: 'ordered-agent', type: 'file_change', content: 'SEPTEMBER_SELECTED', createdAt: '2026-09-01 09:00:00',
    });

    const context = pulse.assemblePulseContent(main.id, { charBudget: 190 });
    assert.ok(context.indexOf('AUGUST_SELECTED') < context.indexOf('SEPTEMBER_SELECTED'));
    assert.doesNotMatch(context, /JULY_TOO_OLD/);
    assert.match(context, /2026-08-01T09:00:00Z.*\[status\].*\[source: Ordered agent\]/);
    assert.match(context, /2026-09-01T09:00:00Z.*\[file_change\].*\[source: Ordered agent\]/);
    assert.ok(context.length <= 190);
  });

  it('retains provenance and an explicit marker when the newest entry itself is oversized', () => {
    addSession('oversized-agent', 'Oversized agent');
    const main = pulse.getOrCreateMainPulse('oversized-project');
    addEntry(main.id, {
      sessionId: 'oversized-agent',
      type: 'briefing',
      content: `NEWEST_BEGINNING ${'z'.repeat(1_000)}`,
      createdAt: '2026-09-30 16:00:00',
    });

    const context = pulse.assemblePulseContent(main.id, { charBudget: 180 });
    assert.match(context, /^\[2026-09-30T16:00:00Z\] \[briefing\] \[source: Oversized agent\]/);
    assert.match(context, /NEWEST_BEGINNING/);
    assert.match(context, /\[truncated: newest pulse entry exceeded the context budget\]/);
    assert.ok(context.length <= 180);
  });

  it('finds the latest actual user note even when newer file and status entries are noisy', () => {
    addSession('notes-agent', 'Notes agent');
    const main = pulse.getOrCreateMainPulse('notes-project');
    addEntry(main.id, {
      type: 'user_note', content: 'USER_PRIORITY_KEEP_THIS', createdAt: '2026-09-29 08:00:00',
    });
    for (let index = 0; index < 25; index += 1) {
      addEntry(main.id, {
        sessionId: 'notes-agent',
        type: index % 2 ? 'file_change' : 'status',
        content: `noise-${index}`,
        createdAt: `2026-09-30 09:${String(index).padStart(2, '0')}:00`,
      });
    }
    assert.equal(pulse.getUserNotes('notes-project'), 'USER_PRIORITY_KEEP_THIS');
    assert.match(pulse.generatePulse('notes-project').markdown, /USER_PRIORITY_KEEP_THIS/);
  });

  it('reserves bounded dated context for a user note older than the newest 200 noisy entries', () => {
    addSession('buried-note-agent', 'Buried note agent');
    const main = pulse.getOrCreateMainPulse('buried-note-project');
    addEntry(main.id, {
      type: 'user_note', content: 'BURIED_USER_PRIORITY', createdAt: '2026-09-28 08:00:00',
    });
    for (let index = 0; index < 225; index += 1) {
      addEntry(main.id, {
        sessionId: 'buried-note-agent',
        type: 'file_change',
        content: `newer-noise-${String(index).padStart(3, '0')}`,
        createdAt: `2026-09-30 ${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00`,
      });
    }

    const context = pulse.assemblePulseContent(main.id, { charBudget: 500 });
    assert.match(context, /BURIED_USER_PRIORITY/);
    assert.match(context, /2026-09-28T08:00:00Z.*\[user_note\].*\[source: User\]/);
    assert.match(context, /newer-noise-224/);
    assert.ok(context.length <= 500);
  });

  it('adds the current reported checkpoint to launch and explicit sync context within the hard bound', () => {
    const project = 'checkpoint-context-project';
    db.default.prepare(`
      INSERT INTO sessions (session_id, label, project, status)
      VALUES (?, ?, ?, 'active')
    `).run('checkpoint-context-agent', 'Checkpoint context agent', project);
    const store = new CheckpointStore(db.default, { now: () => '2026-09-30T17:00:00.000Z' });
    store.saveProjectCheckpoint({
      project,
      expectedRevision: 0,
      objective: 'CHECKPOINT_OBJECTIVE_FOR_STARTUP',
      completed: 'Reported work only',
      remaining: 'Review referenced evidence',
      constraints: 'CHECKPOINT_CONSTRAINT_DO_NOT_DUPLICATE',
      documents: [{ path: '/work/checkpoint/evidence.md', label: 'Evidence reference' }],
      usage_baseline: [],
    });

    const launchContext = pulse.assembleProjectPulseContext(project);
    assert.match(launchContext, /CHECKPOINT_OBJECTIVE_FOR_STARTUP/);
    assert.match(launchContext, /CHECKPOINT_CONSTRAINT_DO_NOT_DUPLICATE/);
    assert.match(launchContext, /source: manual or agent report/);
    assert.match(launchContext, /do not establish scientific validity|scientific support/);
    assert.ok(launchContext.length <= 12_000);

    const syncContext = pulse.assembleSessionPulseContext('checkpoint-context-agent');
    assert.match(syncContext, /CHECKPOINT_OBJECTIVE_FOR_STARTUP/);
    assert.match(syncContext, /Evidence reference: \/work\/checkpoint\/evidence\.md/);
    assert.ok(syncContext.length <= 12_000);
  });
});
