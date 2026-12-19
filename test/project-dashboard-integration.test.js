import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'cc-project-dashboard-'));
process.env.CC_DB_PATH = join(root, 'fixture.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');
const db = await import('../db.js');

describe('project checkpoint, progress and usage integration', () => {
  let app;
  const id = 'checkpoint-fixture';
  const project = 'Checkpoint integration project';
  const projectBase = `/api/projects/${encodeURIComponent(project)}`;
  const sessionBase = `/api/sessions/${id}`;
  const cwd = join(root, 'project');
  const transcript = join(root, 'root.jsonl');
  const document = join(cwd, 'handoff.md');
  const usageRecord = (messageId, input, output) => JSON.stringify({
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: messageId, role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
      usage: { input_tokens: input, output_tokens: output }, content: [{ type: 'text', text: 'Fixture report' }] },
  }) + '\n';
  const options = { logger: false, reconcileLocal: false };

  before(async () => {
    mkdirSync(cwd);
    writeFileSync(document, '# Fixture handoff\n');
    writeFileSync(transcript, usageRecord('fixture-1', 100, 20));
    db.upsertSession({ session_id: id, cwd, transcript, model: 'claude-sonnet-4-6', cli_type: 'claude' });
    db.updateSession(id, { project, label: 'Checkpoint fixture' });
    app = await buildServer(options);
    await app.ready();
  });
  after(async () => {
    await app?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('protects all new reads and writes with the existing origin gate', async () => {
    for (const request of [
      { url: `${projectBase}/checkpoint` }, { url: `${projectBase}/handoff` },
      { method: 'PUT', url: `${projectBase}/checkpoint`, payload: {} },
      { url: `${sessionBase}/progress` }, { method: 'PUT', url: `${sessionBase}/progress`, payload: {} },
      { url: `${sessionBase}/usage-checkpoint` }, { method: 'POST', url: `${sessionBase}/usage-checkpoint`, payload: {} },
      { url: '/api/resources' },
      { method: 'POST', url: `${sessionBase}/jobs/job-not-real/progress`, payload: { completed: 1, total: 2 } },
    ]) {
      const response = await app.inject({ ...request, headers: { host: 'localhost:7700', origin: 'https://unrelated.example' } });
      assert.equal(response.statusCode, 403, request.url);
    }
    assert.equal((await app.inject({ url: `${projectBase}/checkpoint` })).json().checkpoint, null);
    assert.equal((await app.inject({ url: `${sessionBase}/progress` })).json().progress, null);
    assert.equal((await app.inject({ url: `${sessionBase}/usage-checkpoint` })).json().checkpoint, null);
  });

  it('captures a checkpoint, rejects stale saves, and builds a source-linked handoff', async () => {
    const body = { expectedRevision: 0, objective: 'Finish the fixture task', completed: 'Existing outputs preserved', remaining: 'Review the remaining step', constraints: 'Do not duplicate completed jobs', documents: [{ path: document, label: 'Current handoff' }] };
    const saved = await app.inject({ method: 'PUT', url: `${projectBase}/checkpoint`, payload: body });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().revision, 1);
    assert.equal(saved.json().usage_baseline[0].tokens.total, 120);
    assert.ok(saved.json().usage_baseline[0].pricing_key);
    const stale = await app.inject({ method: 'PUT', url: `${projectBase}/checkpoint`, payload: { ...body, objective: 'Stale overwrite' } });
    assert.equal(stale.statusCode, 409);
    assert.equal((await app.inject({ url: `${projectBase}/checkpoint` })).json().checkpoint.objective, body.objective);
    const handoff = (await app.inject({ url: `${projectBase}/handoff` })).json();
    assert.equal(typeof handoff.text, 'string');
    assert.ok(handoff.text.includes(document));
    assert.ok(handoff.text.includes(body.objective));
    assert.equal(db.getSession(id).status, 'active');
    assert.equal(db.getScheduledMessages(id).length, 0);
  });

  it('preserves explicitly reported progress separately from agent activity', async () => {
    const response = await app.inject({ method: 'PUT', url: `${sessionBase}/progress`, payload: {
      expectedRevision: 0, objective: 'Fixture milestone plan', note: 'Reported by the fixture',
      milestones: [{ id: 'one', title: 'Produce the document', status: 'done', evidence_path: document }, { id: 'two', title: 'Review', status: 'working' }],
    } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().revision, 1);
    const snapshot = (await app.inject({ url: `${projectBase}/checkpoint` })).json();
    assert.equal(snapshot.progress.length, 1);
    assert.equal(snapshot.progress[0].milestones[0].evidence_path, document);
    assert.equal(snapshot.sessions[0].activity_state, 'idle');
    assert.equal(db.getSession(id).status, 'active');
    const handoff = (await app.inject({ url: `${projectBase}/handoff` })).json().text;
    assert.match(handoff, /reported/i);
    assert.ok(handoff.includes('Fixture milestone plan'));
  });

  it('uses fresh usage counters without double counting and retains baselines on restart', async () => {
    const initial = await app.inject({ method: 'POST', url: `${sessionBase}/usage-checkpoint`, payload: { expectedCapturedAt: null } });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().checkpoint.usage.tokens.total, 120);
    appendFileSync(transcript, usageRecord('fixture-2', 40, 10));
    const current = (await app.inject({ url: `${sessionBase}/usage-checkpoint` })).json();
    assert.equal(current.delta.tokens, 50);
    assert.ok(current.delta.costUsd > 0);
    assert.equal((await app.inject({ url: `${sessionBase}/usage-checkpoint` })).json().delta.tokens, 50);
    assert.equal((await app.inject({ url: `${projectBase}/checkpoint` })).json().usage.delta.tokens, 50);
    assert.equal((await app.inject({ method: 'POST', url: `${sessionBase}/usage-checkpoint`, payload: { expectedCapturedAt: null } })).statusCode, 409);
    await app.close();
    app = await buildServer(options);
    await app.ready();
    assert.equal((await app.inject({ url: `${sessionBase}/usage-checkpoint` })).json().delta.tokens, 50);
    assert.equal((await app.inject({ url: `${sessionBase}/progress` })).json().progress.revision, 1);
    assert.equal((await app.inject({ url: `${projectBase}/checkpoint` })).json().checkpoint.revision, 1);
  });
});
