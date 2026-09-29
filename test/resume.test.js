import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ──────────────────────────────────────────────
// Setup: isolated temp database
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-resume-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const db = await import('../db.js');
const raw = db.default;
const { buildServer, cleanupZombies, resumePlan, interruptedByRestart, INTERRUPTED_EVENT, RESUMED_EVENT } = await import('../server.js');
const { buildCliCommand } = await import('../pty-manager.js');

after(() => rmSync(tmpDir, { recursive: true, force: true }));

// A transcript on disk, since resumability is gated on the conversation still
// being there to resume from. By default it ends on a prompt with no reply yet:
// the turn the machine went down in the middle of.
const MID_TURN = {
  claude: '{"type":"user","message":{"role":"user","content":"carry on"}}\n',
  codex: '{"type":"event_msg","payload":{"type":"user_message","message":"carry on"}}\n',
};
function transcript(name, body = name.startsWith('rollout-') ? MID_TURN.codex : MID_TURN.claude) {
  const path = join(tmpDir, name);
  writeFileSync(path, body);
  return path;
}

const markerCount = (id) =>
  raw.prepare(`SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event = ?`).get(id, INTERRUPTED_EVENT).n;

// Seed a row directly so creation time, last activity and status can be
// controlled. A row nothing has touched since it was created is the default,
// as for a session killed along with the machine. tmux names use a synthetic
// prefix that never matches a real session.
function seed(id, { tmux = null, createdAgo = '10 minutes', aliveAgo = createdAgo, status = 'active', cli = 'claude', path = null, compactAt = null } = {}) {
  db.upsertSession({ session_id: id, cwd: tmpDir, model: null, transcript: path, cli_type: cli });
  raw.prepare(`UPDATE sessions SET tmux_target = ?, status = ?, created_at = datetime('now', ?), updated_at = datetime('now', ?), compact_threshold = ? WHERE session_id = ?`)
    .run(tmux, status, `-${createdAgo}`, `-${aliveAgo}`, compactAt, id);
}

// ──────────────────────────────────────────────
// The command line
// ──────────────────────────────────────────────

describe('the command that resumes a CLI', () => {
  const claudeId = 'e5af92cf-9c06-4b04-acee-d8b57911ace5';
  const codexId = '01a07f89-eaca-7f90-b344-4a29fae86956';

  it('resumes Claude by its own session id, keeping the launch flags', () => {
    assert.equal(
      buildCliCommand({ cli_type: 'claude', resumeId: claudeId, autocompact: 500_000 }),
      `claude --resume ${claudeId} --autocompact 500000`
    );
  });

  it('resumes Codex with its own id, prompt in the same place as a launch', () => {
    assert.equal(buildCliCommand({ cli_type: 'codex', resumeId: codexId }), `codex resume ${codexId}`);
    assert.equal(
      buildCliCommand({ cli_type: 'codex', resumeId: codexId, initialPrompt: "it's back" }),
      `codex resume ${codexId} 'it'\\''s back'`
    );
  });

  it('leaves a plain launch exactly as it was', () => {
    assert.equal(buildCliCommand({ cli_type: 'claude', autocompact: 200_000 }), 'claude --autocompact 200000');
    assert.equal(buildCliCommand({ cli_type: 'codex' }), 'codex');
    assert.equal(buildCliCommand({ cli_type: 'codex', initialPrompt: 'hi' }), "codex 'hi'");
    assert.equal(buildCliCommand({ cli_type: 'gemini' }), 'gemini');
  });

  // The command is typed at a shell prompt by send-keys, so an id out of the
  // database is only safe there because nothing but a UUID can reach it.
  it('refuses an id that is not a UUID', () => {
    for (const bad of ['; rm -rf /', 'e5af92cf', '$(whoami)', 'a b']) {
      assert.throws(() => buildCliCommand({ cli_type: 'claude', resumeId: bad }), /Invalid resume id/);
    }
  });

  it('has no resume form for Gemini', () => {
    assert.throws(() => buildCliCommand({ cli_type: 'gemini', resumeId: claudeId }), /no resume form/);
  });
});

// ──────────────────────────────────────────────
// Who may be resumed
// ──────────────────────────────────────────────

describe('resumePlan', () => {
  const claudeId = 'e5af92cf-9c06-4b04-acee-d8b57911ace5';
  const claude = {
    session_id: claudeId, status: 'stopped', cli_type: 'claude',
    transcript: `/home/x/.claude/projects/-home-x/${claudeId}.jsonl`,
  };
  const codex = {
    session_id: 'codex-1788846138758-3j8fuz', status: 'stopped', cli_type: 'codex',
    transcript: '/home/x/.codex/sessions/2026/09/08/rollout-2026-09-08T01-42-20-01a07f89-eaca-7f90-b344-4a29fae86956.jsonl',
  };
  const on = { interrupted: true, answered: false, transcriptExists: true };

  it('resumes a Claude session by its row id, which is the Claude session id', () => {
    assert.deepEqual(resumePlan({ session: claude, ...on }),
      { resumable: true, cli_type: 'claude', resumeId: claudeId });
  });

  it('reads the Codex id off the rollout filename, since the row id is ours', () => {
    assert.deepEqual(resumePlan({ session: codex, ...on }),
      { resumable: true, cli_type: 'codex', resumeId: '01a07f89-eaca-7f90-b344-4a29fae86956' });
  });

  // The conversation is the whole point: without the file there is nothing to
  // pick up, and `--resume` would fail in a pane nobody is watching.
  it('refuses when the transcript is gone', () => {
    assert.equal(resumePlan({ session: claude, ...on, transcriptExists: false }).resumable, false);
    assert.equal(resumePlan({ session: codex, ...on, transcriptExists: false }).resumable, false);
  });

  it('refuses a session that stopped for any other reason', () => {
    assert.equal(resumePlan({ session: claude, ...on, interrupted: false }).resumable, false);
  });

  // `claude --resume` keeps the session id, so the same row comes back, is
  // stopped again for ordinary reasons later, and still carries the marker.
  it('refuses an interruption that has already been answered', () => {
    const spent = resumePlan({ session: claude, ...on, answered: true });
    assert.equal(spent.resumable, false);
    assert.match(spent.reason, /already been resumed/);
  });

  it('refuses one that is still running', () => {
    assert.equal(resumePlan({ session: { ...claude, status: 'active' }, ...on }).resumable, false);
  });

  it('refuses a subagent, which has no pane of its own', () => {
    assert.equal(resumePlan({ session: { ...claude, parent_session_id: 'p' }, ...on }).resumable, false);
  });

  it('refuses when no session id can be recovered', () => {
    // A Claude row registered from outside with an id of its own making.
    assert.equal(resumePlan({ session: { ...claude, session_id: 'shell-42' }, ...on }).resumable, false);
    // A Codex rollout whose name carries no UUID.
    assert.equal(resumePlan({ session: { ...codex, transcript: '/tmp/rollout.jsonl' }, ...on }).resumable, false);
  });

  it('refuses a CLI with no resume form', () => {
    assert.equal(resumePlan({ session: { ...claude, cli_type: 'gemini' }, ...on }).resumable, false);
  });
});

// ──────────────────────────────────────────────
// The marker the reaper leaves
// ──────────────────────────────────────────────

describe('what makes a reap a host restart', () => {
  const base = { startup: true, paneVanished: true, lastAliveMs: 1_000, bootMs: 2_000 };

  it('is a pane that vanished, on the startup sweep, from before this boot', () => {
    assert.equal(interruptedByRestart(base), true);
  });

  // The server restarts on its own for a deploy or a crash, while the tmux
  // server — which lives in its own systemd scope — carries on. Such a sweep
  // still reaps whatever exited normally in the meantime.
  it('is not a session that was alive under this boot', () => {
    assert.equal(interruptedByRestart({ ...base, lastAliveMs: 3_000 }), false);
  });

  it('is not the periodic sweep, and not the silence rule', () => {
    assert.equal(interruptedByRestart({ ...base, startup: false }), false);
    assert.equal(interruptedByRestart({ ...base, paneVanished: false }), false);
  });

  // A session is relaunched on this answer, so without a boot clock there is
  // no evidence and the answer is no.
  it('is not a host restart when the machine will not say when it booted', () => {
    assert.equal(interruptedByRestart({ ...base, bootMs: NaN }), false);
  });
});

describe('the reason a session ended', () => {
  let app;
  before(async () => { app = await buildServer({ logger: false }); await app.ready(); });
  after(async () => { await app.close(); });

  const status = async (id) => (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().status;

  // A host reboot takes the tmux server with it, and the sweep that runs at
  // startup then finds every session's pane gone at once.
  it('records a host restart for a pane that vanished, on the startup sweep', async () => {
    seed('r-startup-pane', { tmux: 'cctest-resume-gone-a', createdAgo: '3650 days' });
    cleanupZombies({ startup: true });
    assert.equal(await status('r-startup-pane'), 'stopped');
    assert.equal(markerCount('r-startup-pane'), 1);
  });

  // The one that would otherwise be mislabelled: a session that exited normally
  // and was reaped by the startup sweep of an ordinary server restart.
  it('says nothing about a session that was started under this boot', async () => {
    seed('r-startup-recent', { tmux: 'cctest-resume-gone-c', createdAgo: '10 minutes' });
    cleanupZombies({ startup: true });
    assert.equal(await status('r-startup-recent'), 'stopped');
    assert.equal(markerCount('r-startup-recent'), 0);
  });

  // A resumed Claude session keeps its row, and with it a creation time from a
  // boot long gone. Exited during a deploy's restart, it must not be taken for
  // a session the machine killed — it would be relaunched.
  it('says nothing about an old row that was alive under this boot', async () => {
    seed('r-startup-resumed', { tmux: 'cctest-resume-gone-d', createdAgo: '3650 days', aliveAgo: '1 minute' });
    const interrupted = [];
    cleanupZombies({ startup: true, interrupted });
    assert.equal(await status('r-startup-resumed'), 'stopped');
    assert.equal(markerCount('r-startup-resumed'), 0);
    assert.deepEqual(interrupted, []);
  });

  it('reports exactly the sessions it marked', async () => {
    seed('r-startup-report', { tmux: 'cctest-resume-gone-e', createdAgo: '3650 days' });
    seed('r-startup-report-silent', { createdAgo: '5 hours' });
    const interrupted = [];
    const stopped = cleanupZombies({ startup: true, interrupted });
    assert.ok(stopped.includes('r-startup-report-silent'), 'reaped for silence');
    assert.deepEqual(interrupted, ['r-startup-report'], 'but only the vanished pane is an interruption');
  });

  // The periodic sweep reaps sessions one at a time as people exit them; a
  // marker there would offer to resume a session somebody deliberately closed.
  it('says nothing on the periodic sweep', async () => {
    seed('r-periodic-pane', { tmux: 'cctest-resume-gone-b', createdAgo: '3650 days' });
    const res = await app.inject({ method: 'POST', url: '/api/sessions/cleanup-zombies' });
    assert.equal(res.statusCode, 200);
    assert.equal(await status('r-periodic-pane'), 'stopped');
    assert.equal(markerCount('r-periodic-pane'), 0);
  });

  // A session with no pane is reaped for silence, which says nothing about the
  // machine — it may never have been running here at all.
  it('says nothing for a session reaped for silence, even at startup', async () => {
    seed('r-startup-silent', { createdAgo: '5 hours' });
    cleanupZombies({ startup: true });
    assert.equal(await status('r-startup-silent'), 'stopped');
    assert.equal(markerCount('r-startup-silent'), 0);
  });

  it('says nothing when the user kills a session', async () => {
    seed('r-killed', { createdAgo: '3650 days' });
    const res = await app.inject({ method: 'POST', url: '/api/sessions/r-killed/kill' });
    assert.equal(res.statusCode, 204);
    assert.equal(await status('r-killed'), 'stopped');
    assert.equal(markerCount('r-killed'), 0);
  });
});

// ──────────────────────────────────────────────
// Resuming, end to end, without launching a CLI
// ──────────────────────────────────────────────

describe('resuming a session a host restart killed', () => {
  let app;
  const calls = [];
  const prompts = [];

  // Stands in for pty-manager: records what would have been launched, and
  // reports its own panes so the SessionStart correlation has something to
  // match. Nothing is started and no tmux session is created — the point of
  // the seam is that a resume can be driven end to end without either.
  const launcher = {
    createTmuxSession(opts) {
      const name = `cctest-resume-${calls.length}`;
      calls.push({ ...opts, name });
      return name;
    },
    listTmuxSessions() { return calls.map(c => ({ name: c.name, cwd: c.cwd || '' })); },
    startCapture() { /* no bridge in tests */ },
    sendPrompt(target, text) { prompts.push({ target, text }); },
  };

  before(async () => { app = await buildServer({ logger: false, launcher }); await app.ready(); });
  after(async () => { await app.close(); });

  const resume = (id) => app.inject({ method: 'POST', url: `/api/sessions/${id}/resume` });

  it('has nothing to resume for a session that does not exist', async () => {
    assert.equal((await resume('nobody')).statusCode, 404);
  });

  // The state every session killed before this feature existed is in.
  it('refuses a session stopped without the marker', async () => {
    const id = randomUUID();
    seed(id, { status: 'stopped', path: transcript(`${id}.jsonl`) });
    const res = await resume(id);
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error, /not interrupted/);
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().resumable, false);
  });

  it('refuses one whose transcript has been cleaned away', async () => {
    const id = randomUUID();
    seed(id, { status: 'stopped', path: join(tmpDir, 'deleted.jsonl') });
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });
    assert.equal((await resume(id)).statusCode, 409);
    assert.equal((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json().resumable, false);
  });

  it('offers a Resume on a stopped session that carries the marker', async () => {
    const id = randomUUID();
    seed(id, { status: 'stopped', path: transcript(`${id}.jsonl`) });
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });
    const listed = (await app.inject({ method: 'GET', url: '/api/sessions' })).json().find(s => s.session_id === id);
    assert.equal(listed.resumable, true);
  });

  // Measured against codex-cli 0.153.4: `codex resume <uuid>` keeps the session
  // id and appends to the rollout it was given. So the row comes back rather
  // than being replaced — a second row on the same rollout would read that
  // file's cumulative token total again and double-count the whole session.
  it('resumes Codex by reviving the row, on the rollout it already had', async () => {
    const id = 'codex-1788846138758-3j8fuz';
    const rollout = transcript('rollout-2026-09-08T01-42-20-01a07f89-eaca-7f90-b344-4a29fae86956.jsonl');
    seed(id, { status: 'stopped', cli: 'codex', path: rollout, compactAt: 0 });
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });
    const before = db.getAllSessions().length;

    const res = await resume(id);
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.session_id, id, 'the same session, continued');

    const call = calls.find(c => c.name === body.tmux_target);
    assert.equal(call.cli_type, 'codex');
    assert.equal(call.resumeId, '01a07f89-eaca-7f90-b344-4a29fae86956');
    assert.equal(call.cwd, tmpDir);
    // Codex reads its prompt from the command line, so the notice travels there.
    assert.match(call.initialPrompt, /rebooted at .* and this session was killed/);
    assert.match(call.initialPrompt, /Re-check the state of anything you had running/);

    const row = db.getSession(id);
    assert.equal(row.status, 'active');
    assert.equal(row.tmux_target, body.tmux_target);
    assert.equal(row.transcript, rollout, 'the conversation it is resuming');
    // Everything the session chose for itself comes with it, including a 0 that
    // means the user turned Codex auto-compaction off.
    assert.equal(row.compact_threshold, 0);
    assert.equal(db.getAllSessions().length, before, 'and no second row on that rollout');
  });

  it('will not resume the same conversation twice', async () => {
    const id = 'codex-1788846138758-3j8fuz';   // resumed, and so revived, above
    const again = await resume(id);
    assert.equal(again.statusCode, 409);
    // It is running now, so that is the honest refusal; stop it and the spent
    // marker is what refuses the second launch.
    assert.match(again.json().error, /still running/);
    db.updateStatus(id, 'stopped');
    const stopped = await resume(id);
    assert.equal(stopped.statusCode, 409);
    assert.match(stopped.json().error, /already been resumed/);
    const listed = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json();
    assert.equal(listed.resumable, false, 'and the button is gone from the card');
  });

  it('resumes Claude, and the session it reports as ties itself back', async () => {
    const id = randomUUID();
    seed(id, { status: 'stopped', path: transcript(`${id}.jsonl`) });
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });
    raw.prepare(`UPDATE sessions SET label = ?, project = ?, auto_approve = 2 WHERE session_id = ?`)
      .run('Population Dynamics', 'lab3', id);

    const res = await resume(id);
    assert.equal(res.statusCode, 200);
    const target = res.json().tmux_target;
    const call = calls.find(c => c.name === target);
    assert.equal(call.cli_type, 'claude');
    assert.equal(call.resumeId, id, 'the row id is the Claude session id');
    assert.equal(call.initialPrompt, undefined, 'Claude is told once it has reported in, not on the command line');
    assert.ok(call.reservedNames, 'the launch path reserves names so cc-N cannot collide');

    // Claude comes back under its own id unless --fork-session is passed, which
    // the launcher does not; a forked id is the case that needs the two rows
    // tied together, and the same id is covered by the test below.
    const resumedId = randomUUID();
    const hook = await app.inject({
      method: 'POST', url: '/api/hooks',
      payload: {
        event: 'SessionStart', session_id: resumedId, cwd: tmpDir,
        transcript_path: transcript(`${resumedId}.jsonl`), tmux_session: target, model: 'claude-fable-5-1',
      },
    });
    assert.equal(hook.statusCode, 204, 'the hook is answered, not asked for anything');

    const row = db.getSession(resumedId);
    assert.equal(row.resumed_from, id);
    assert.equal(row.tmux_target, target);
    assert.equal(row.label, 'Population Dynamics', 'the launch details come across');
    assert.equal(row.project, 'lab3');
    assert.equal(row.auto_approve, 2);
    assert.equal(db.getSession(id).resumed_from, null, 'and the old row does not point at itself');

    // The notice is delivered the way a launch prompt is: once the CLI has
    // provably started. It is scheduled a couple of seconds out.
    const deadline = Date.now() + 6_000;
    while (!prompts.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].target, target);
    assert.match(prompts[0].text, /Your host rebooted at .*\. Re-check the state of anything you had running before continuing\./);
  });

  // The path production actually takes: `claude --resume <id>` keeps the id, so
  // the interrupted row itself comes back to life. Nothing to collapse — and
  // nothing left to offer, because the interruption has now been answered.
  it('revives the same row when Claude keeps its session id', async () => {
    const id = randomUUID();
    seed(id, { status: 'stopped', path: transcript(`${id}.jsonl`) });
    db.insertEvent({ session_id: id, event: INTERRUPTED_EVENT });

    const target = (await resume(id)).json().tmux_target;
    const hook = await app.inject({
      method: 'POST', url: '/api/hooks',
      payload: {
        event: 'SessionStart', session_id: id, cwd: tmpDir,
        transcript_path: transcript(`${id}.jsonl`), tmux_session: target, model: 'claude-fable-5-1',
      },
    });
    assert.equal(hook.statusCode, 204);

    const row = db.getSession(id);
    assert.equal(row.status, 'active', 'the session it was is the session it is');
    assert.equal(row.resumed_from, null, 'a row cannot continue itself');
    assert.equal(row.tmux_target, target);

    // And when it is stopped again, later, for reasons of its own, the old
    // marker must not put the button back on the card.
    db.updateStatus(id, 'stopped');
    const listed = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json();
    assert.equal(listed.status, 'stopped');
    assert.equal(listed.resumable, false, 'the reboot it survived is not still on offer');
  });
});
