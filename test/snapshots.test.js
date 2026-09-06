import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';

// ──────────────────────────────────────────────
// Setup: isolated temp database; snapshots must land next to it
// ──────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'cc-snap-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const snapshots = await import('../snapshots.js');
const { buildServer } = await import('../server.js');

const proj = join(tmpDir, 'proj'); // a git checkout, i.e. a real project
let app;

before(async () => {
  mkdirSync(join(proj, '.git'), { recursive: true });
  writeFileSync(join(proj, 'a.txt'), 'original\n');
  app = await buildServer({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const injectHook = (payload) => app.inject({ method: 'POST', url: '/api/hooks', payload: { tmux_session: 'cctest-none', ...payload } });
const getSession = async (id) => (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json();

describe('isSnapshottable', () => {
  it('refuses home, root, ancestors of home, missing and non-project directories', () => {
    assert.equal(snapshots.isSnapshottable(homedir()), false);
    assert.equal(snapshots.isSnapshottable('/'), false);
    assert.equal(snapshots.isSnapshottable(join(homedir(), '..')), false);
    assert.equal(snapshots.isSnapshottable(join(tmpDir, 'missing')), false);
    assert.equal(snapshots.isSnapshottable(tmpDir), false); // exists, but no .git and not a preset
    assert.equal(snapshots.isSnapshottable(null), false);
  });

  it('accepts git checkouts and configured presets', () => {
    assert.equal(snapshots.isSnapshottable(proj), true);
    assert.equal(snapshots.isSnapshottable(tmpDir, [tmpDir]), true);
  });
});

describe('Snapshot capture, diff and revert', () => {
  const sid = 'snap-1';

  it('SessionStart captures a snapshot of a project directory, next to the database', async () => {
    await injectHook({ event: 'SessionStart', session_id: sid, cwd: proj });
    let s;
    for (let i = 0; i < 50 && !(s = await getSession(sid)).snapshot_hash; i++) await sleep(100);
    assert.ok(s.snapshot_hash, 'snapshot_hash should be set once the async capture finishes');
    assert.ok(existsSync(join(tmpDir, 'snapshots')));
  });

  it('never snapshots the home directory', async () => {
    await injectHook({ event: 'SessionStart', session_id: 'snap-home', cwd: homedir() });
    await sleep(300);
    assert.equal((await getSession('snap-home')).snapshot_hash, null);
  });

  it('reports the edits made since the snapshot', async () => {
    writeFileSync(join(proj, 'a.txt'), 'changed\n');
    writeFileSync(join(proj, 'b.txt'), 'new\n');
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${sid}/snapshot-diff` });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { added: ['b.txt'], modified: ['a.txt'], deleted: [] });
  });

  it('refuses to revert while another live session works in the same tree', async () => {
    await app.inject({ method: 'POST', url: `/api/sessions/${sid}/kill` });
    await injectHook({ event: 'SessionStart', session_id: 'snap-other', cwd: join(proj, 'sub') });
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${sid}/revert` });
    assert.equal(res.statusCode, 409);
    await app.inject({ method: 'POST', url: '/api/sessions/snap-other/kill' });
  });

  it('revert restores modified files and removes added ones', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${sid}/revert` });
    assert.equal(res.statusCode, 200, JSON.stringify(res.json()));
    assert.equal(readFileSync(join(proj, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(existsSync(join(proj, 'b.txt')), false);
  });
});

describe('Snapshot capture under concurrency', () => {
  it('two sessions starting in the same directory at once both get a snapshot', async () => {
    const proj2 = join(tmpDir, 'proj2');
    mkdirSync(join(proj2, '.git'), { recursive: true });
    writeFileSync(join(proj2, 'x.txt'), 'x\n');
    await Promise.all([
      injectHook({ event: 'SessionStart', session_id: 'snap-c1', cwd: proj2 }),
      injectHook({ event: 'SessionStart', session_id: 'snap-c2', cwd: proj2 }),
    ]);
    let a, b;
    for (let i = 0; i < 60; i++) {
      a = await getSession('snap-c1'); b = await getSession('snap-c2');
      if (a.snapshot_hash && b.snapshot_hash) break;
      await sleep(100);
    }
    assert.ok(a.snapshot_hash && b.snapshot_hash, 'both captures must succeed (no index.lock collision)');
    assert.equal(a.snapshot_hash, b.snapshot_hash);
  });
});
