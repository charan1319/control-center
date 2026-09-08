import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-dl-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');

// The mirror of attachments: a file the session produced travels out to the
// browser. Any readable path is served by design — the terminal tab already
// gives the same clients a shell — so these tests pin the behaviour, not a
// containment boundary.
describe('downloads', () => {
  let app;
  const SID = 'dl-1';
  const cwd = join(tmpDir, 'project');
  const report = join(cwd, 'report.csv');
  const binary = join(cwd, 'shot.png');
  const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

  before(async () => {
    mkdirSync(join(cwd, 'sub'), { recursive: true });
    writeFileSync(report, 'a,b\n1,2\n');
    writeFileSync(binary, bytes);
    writeFileSync(join(cwd, 'naïve rapport.txt'), 'unicode name');
    app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({
      method: 'POST', url: '/api/hooks',
      payload: { event: 'SessionStart', session_id: SID, cwd, tmux_session: 'cctest-none' },
    });
  });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  const get = (path, sid = SID, route = 'download') => app.inject({
    method: 'GET',
    url: `/api/sessions/${sid}/${route}?path=${encodeURIComponent(path)}`,
  });

  it('streams the file back with the bytes intact', async () => {
    const res = await get(binary);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.rawPayload, bytes, 'binary must survive byte for byte');
    assert.equal(res.headers['content-length'], String(bytes.length));
  });

  it('tells the browser to save it rather than render it', async () => {
    const res = await get(report);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-disposition'], /^attachment;/);
    assert.match(res.headers['content-disposition'], /filename="report\.csv"/);
    assert.equal(res.headers['content-type'], 'application/octet-stream');
  });

  it('never serves a stale copy of a file that keeps changing', async () => {
    const res = await get(report);
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('carries a non-ASCII name in both header forms', async () => {
    const res = await get(join(cwd, 'naïve rapport.txt'));
    assert.equal(res.statusCode, 200);
    const cd = res.headers['content-disposition'];
    // The ASCII form stays parseable for any client...
    assert.match(cd, /filename="na_ve rapport\.txt"/);
    // ...and the UTF-8 form carries the real name.
    assert.match(cd, /filename\*=UTF-8''na%C3%AFve%20rapport\.txt/);
  });

  it('reads a relative path from where the session works', async () => {
    const res = await get('report.csv');
    assert.equal(res.statusCode, 200);
    assert.equal(res.rawPayload.toString(), 'a,b\n1,2\n');
  });

  it('accepts a path an agent dressed up as code', async () => {
    const res = await get('`report.csv`');
    assert.equal(res.statusCode, 200);
    assert.equal(res.rawPayload.toString(), 'a,b\n1,2\n');
  });

  it('404s a path that is not there', async () => {
    const res = await get(join(cwd, 'nope.csv'));
    assert.equal(res.statusCode, 404);
  });

  it('refuses a directory instead of streaming something useless', async () => {
    const res = await get(join(cwd, 'sub'));
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /directory/i);
  });

  it('400s when no path is asked for', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${SID}/download` });
    assert.equal(res.statusCode, 400);
  });

  it('404s for a session that does not exist', async () => {
    const res = await get(report, 'no-such-session');
    assert.equal(res.statusCode, 404);
  });

  describe('file-info', () => {
    it('reports the size so a chip can show it before downloading', async () => {
      const res = await get(report, SID, 'file-info');
      assert.equal(res.statusCode, 200);
      const info = res.json();
      assert.equal(info.exists, true);
      assert.equal(info.name, 'report.csv');
      assert.equal(info.size, 8);
      assert.ok(info.modified, 'a modified time lets the UI show how fresh it is');
    });

    it('says a named file is gone rather than erroring', async () => {
      const res = await get(join(cwd, 'vanished.csv'), SID, 'file-info');
      assert.equal(res.statusCode, 200, 'the chip needs an answer, not a failure');
      assert.equal(res.json().exists, false);
      assert.equal(res.json().reason, 'missing');
    });

    it('distinguishes a folder from a missing file', async () => {
      const res = await get(join(cwd, 'sub'), SID, 'file-info');
      assert.equal(res.json().exists, false);
      assert.equal(res.json().reason, 'directory');
    });
  });
});
