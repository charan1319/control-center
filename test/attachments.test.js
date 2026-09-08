import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';

const tmpDir = mkdtempSync(join(tmpdir(), 'cc-attach-'));
process.env.CC_DB_PATH = join(tmpDir, 'test.sqlite');
process.env.CC_PORT = '0';
const { buildServer } = await import('../server.js');

// A message reaches an agent by being typed into a tmux pane, which carries no
// binary. So an attachment is stored on disk and the message names the path.
describe('attachments', () => {
  let app;
  const SID = 'attach-1';

  before(async () => {
    app = await buildServer({ logger: false });
    await app.ready();
    await app.inject({ method: 'POST', url: '/api/hooks', payload: { event: 'SessionStart', session_id: SID, cwd: '/tmp/a', tmux_session: 'cctest-none' } });
  });
  after(async () => { await app.close(); rmSync(tmpDir, { recursive: true, force: true }); });

  const upload = (name, body, sid = SID) => app.inject({
    method: 'POST',
    url: `/api/sessions/${sid}/attachments?name=${encodeURIComponent(name)}`,
    headers: { 'content-type': 'application/octet-stream' },
    payload: body,
  });

  it('stores the bytes and returns a path the agent can open', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex'); // a PNG header is enough
    const res = await upload('screenshot.png', png);
    assert.equal(res.statusCode, 200);
    const { path, name, size } = res.json();
    assert.equal(size, png.length);
    assert.match(name, /screenshot\.png$/);
    // Absolute, because the agent resolves it from its own project directory,
    // not from wherever the server happens to have been started.
    assert.ok(isAbsolute(path), `path must be absolute, got ${path}`);
    assert.ok(existsSync(path), 'the file should be on disk');
    assert.deepEqual(readFileSync(path), png, 'contents must survive the round trip');
    // Beside the database, like the other data this server keeps.
    assert.equal(dirname(dirname(dirname(path))), dirname(process.env.CC_DB_PATH));
  });

  it('keeps the name readable but cannot be talked out of its directory', async () => {
    const res = await upload('../../etc/passwd', Buffer.from('x'));
    assert.equal(res.statusCode, 200);
    const { path, name } = res.json();
    assert.ok(!name.includes('/') && !name.includes('..'), `unsafe name: ${name}`);
    assert.ok(path.includes(`attachments${'/'}${SID}`), `escaped its directory: ${path}`);
    assert.match(name, /passwd$/);
  });

  it('strips characters that would be trouble in a shell or a path', async () => {
    const { name } = (await upload('we ird;$(rm -rf).png', Buffer.from('x'))).json();
    assert.ok(!/[;$()]/.test(name), name);
    assert.match(name, /\.png$/);
  });

  it('refuses an empty body', async () => {
    const res = await upload('nothing.txt', Buffer.alloc(0));
    assert.equal(res.statusCode, 400);
  });

  it('refuses a file larger than the limit rather than filling the disk', async () => {
    const res = await upload('huge.bin', Buffer.alloc(26 * 1024 * 1024));
    assert.equal(res.statusCode, 413);
  });

  it('404s for a session that does not exist', async () => {
    const res = await upload('x.png', Buffer.from('x'), 'no-such-session');
    assert.equal(res.statusCode, 404);
  });

  it('takes any file type, not only images', async () => {
    const res = await upload('notes.pdf', Buffer.from('%PDF-1.7\n'));
    assert.equal(res.statusCode, 200);
    assert.match(res.json().name, /notes\.pdf$/);
  });

  it('keeps two files with the same name apart', async () => {
    const a = (await upload('same.png', Buffer.from('one'))).json();
    await new Promise(r => setTimeout(r, 2));
    const b = (await upload('same.png', Buffer.from('two'))).json();
    assert.notEqual(a.path, b.path);
    assert.equal(readFileSync(a.path, 'utf8'), 'one');
    assert.equal(readFileSync(b.path, 'utf8'), 'two');
  });
});
