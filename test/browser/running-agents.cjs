// Synthetic HTTP/WebSocket browser coverage for running-agent refresh ordering.
// This serves compiled assets only; it never opens a real Control Center server,
// database, tmux pane, transcript, or agent, and rejects all API mutations.
//
//   CC_RUNNING_AGENTS_DIST=/tmp/cc-running-agents-build node test/browser/running-agents.cjs
//   CC_DIST=/tmp/cc-running-agents-build node test/browser/running-agents.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/running-agents.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DIST = path.resolve(process.env.CC_RUNNING_AGENTS_DIST || process.env.CC_DIST || '/tmp/cc-running-agents-build');
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);
const NOW = new Date().toISOString();
const PROJECT = 'Synthetic running-agent ordering';

function session(session_id, label, count) {
  return {
    session_id, label, cli_type: 'codex', tmux_target: `fixture-${session_id}`,
    cwd: '/synthetic/running-agents', model: 'synthetic-root', transcript: `/synthetic/${session_id}.jsonl`,
    status: 'active', activity_state: 'idle', running_subagents: count, project: PROJECT,
    auto_approve: 0, pending_tool: null, pending_tool_input: null, parent_session_id: null,
    created_at: NOW, updated_at: NOW, last_heartbeat: NOW, last_tool: null,
    tool_count: 0, compact_threshold: 0, auto_continue: 0,
  };
}

function agent(session_id, task, extra = {}) {
  return {
    session_id, task, model: 'gpt-6.1-sol', model_source: 'transcript', started_at: NOW,
    running_seconds: 75, activity: { tool: 'Read', detail: 'synthetic-file.ts' }, ...extra,
  };
}

const known = agent('worker-known', 'Active known worker');
const unknown = agent('worker-unknown', 'Active unknown worker', { model: null, model_source: null });
const third = agent('worker-third', 'Third active worker');
const sessions = [session('parent-a', 'Agent fixture A', 1), session('parent-b', 'Agent fixture B', 0)];
const fixture = {
  bodies: new Map([['parent-a', { subagents: [known], stalled: 0 }], ['parent-b', { subagents: [], stalled: 0 }]]),
  queues: new Map(), held: new Map(), requests: [], nextHeld: 1,
};
const checks = [];

async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, ok: false });
    console.error(`FAIL ${name} — ${error.message}`);
    // These ordered races share fixture state. Stop after a failed precondition.
    throw error;
  }
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function queue(id, response) {
  fixture.queues.set(id, [...(fixture.queues.get(id) || []), response]);
}

function releaseHeld(token) {
  const pending = fixture.held.get(token);
  assert.ok(pending, `missing held request ${token}`);
  fixture.held.delete(token);
  json(pending.res, pending.status, pending.body);
}

function apiResponse(req, res, pathname) {
  fixture.requests.push({ method: req.method, pathname });
  if (req.method !== 'GET') return json(res, 405, { error: 'Synthetic fixture rejects mutations' });
  if (pathname === '/api/info') return json(res, 200, { serverCwd: '', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  if (pathname === '/api/stats') return json(res, 200, { totalSessions: 2, sessionsThisWeek: 2, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  if (pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (pathname === '/api/projects') return json(res, 200, [{ name: PROJECT, cwd: '/synthetic/running-agents' }]);
  if (pathname === '/api/limits') return json(res, 200, { claude: { source: null, limits: [], error: null }, codex: { source: null, limits: [], error: null } });
  if (pathname === '/api/todos') return json(res, 200, { todos: [] });
  if (pathname === '/api/push/vapid-public-key') return json(res, 200, { publicKey: '', enabled: false });
  if (/^\/api\/sessions\/[^/]+\/transcript$/.test(pathname)) return json(res, 200, { entries: [], hasMore: false, turnComplete: true });
  if (/^\/api\/sessions\/[^/]+\/subagents$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const queued = fixture.queues.get(id)?.shift();
    const body = queued?.body || fixture.bodies.get(id) || { subagents: [], stalled: 0 };
    const status = queued?.status || 200;
    if (queued?.hold) {
      const token = fixture.nextHeld++;
      fixture.held.set(token, { id, body, status, res });
      return;
    }
    return json(res, status, body);
  }
  if (/^\/api\/sessions\/[^/]+\/scheduled-messages$/.test(pathname)) return json(res, 200, { messages: [] });
  if (pathname === '/api/settings/continuation') return json(res, 200, { message: 'Synthetic continuation' });
  if (/^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  if (/^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const row = sessions.find(item => item.session_id === decodeURIComponent(pathname.split('/')[3]));
    return row ? json(res, 200, row) : json(res, 404, { error: 'Synthetic session not found' });
  }
  return json(res, 200, {});
}

function sendWsJson(socket, value) {
  const payload = Buffer.from(JSON.stringify(value));
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) {
    head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([head, payload]));
}

async function createFixtureServer() {
  const upgradedSockets = new Set();
  const eventSockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname.startsWith('/api/')) return apiResponse(req, res, url.pathname);
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(DIST, relative);
    if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': mime(file), 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    upgradedSockets.add(socket);
    socket.on('close', () => { upgradedSockets.delete(socket); eventSockets.delete(socket); });
    socket.on('error', () => {});
    socket.on('data', () => {});
    if (new URL(req.url, 'http://fixture.invalid').pathname === '/ws/events') {
      eventSockets.add(socket);
      sendWsJson(socket, { type: 'init', sessions, recentEvents: [], pulseMemberships: [], pendingLaunches: [], buildId: 'synthetic-running-agents' });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const update = (id, changes) => {
    const index = sessions.findIndex(item => item.session_id === id);
    assert.ok(index >= 0);
    sessions[index] = { ...sessions[index], ...changes };
    for (const socket of eventSockets) sendWsJson(socket, { type: 'session_update', session: sessions[index] });
  };
  const heartbeat = (id, tool) => {
    const index = sessions.findIndex(item => item.session_id === id);
    assert.ok(index >= 0);
    const timestamp = new Date().toISOString();
    sessions[index] = { ...sessions[index], last_tool: tool, last_heartbeat: timestamp };
    for (const socket of eventSockets) sendWsJson(socket, { type: 'event', event: 'Heartbeat', session_id: id, timestamp, tool_name: tool });
  };
  return { server, upgradedSockets, update, heartbeat, base: `http://127.0.0.1:${server.address().port}` };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(predicate, detail, timeout = 7000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${detail}`);
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function launchChromium() {
  if (!fs.existsSync(CHROMIUM)) throw new Error(`Chromium not found at ${CHROMIUM}; set CC_CHROMIUM to a local executable`);
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-running-agents-browser-'));
  const child = spawn(CHROMIUM, ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) throw new Error(`Chromium exited ${child.exitCode}: ${stderr.slice(-1000)}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return { child, port, profile };
    } catch {}
    await sleep(50);
  }
  child.kill('SIGTERM');
  throw new Error(`Timed out starting Chromium: ${stderr.slice(-1000)}`);
}

class Cdp {
  constructor(url) { this.ws = new WebSocket(url); this.nextId = 1; this.pending = new Map(); this.events = new Map(); }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('DevTools WebSocket failed')), { once: true });
    });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result || {});
      } else for (const listener of this.events.get(message.method) || []) listener(message.params || {});
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }
  on(method, fn) { this.events.set(method, [...(this.events.get(method) || []), fn]); }
  close() { this.ws.close(); }
}

async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}

async function waitFor(page, expression, detail, timeout = 7000) {
  try { return await until(() => evaluate(page, expression), detail, timeout); }
  catch (error) {
    const snapshot = await evaluate(page, 'document.body.innerText.slice(0, 1600)').catch(() => 'unavailable');
    throw new Error(`${error.message}; page=${JSON.stringify(snapshot)}`);
  }
}

async function createPage(debugPort, url) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
  assert.equal(response.ok, true);
  const target = await response.json();
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  await Promise.all([page.send('Runtime.enable'), page.send('Page.enable')]);
  const pageErrors = [];
  page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => pageErrors.push(exceptionDetails?.exception?.description || exceptionDetails?.text));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete"', 'page load');
  return { page, pageErrors };
}

const quoted = value => JSON.stringify(value);
const panel = label => `[...document.querySelectorAll('.session-detail')].find(node => node.querySelector('.sd-label')?.textContent.trim() === ${quoted(label)})`;
const running = label => `(${panel(label)})?.querySelector('.running-agents')`;
const taskPresent = (label, task) => `!!(${running(label)})?.innerText.includes(${quoted(task)})`;

async function openSession(page, label) {
  const clicked = await evaluate(page, `(() => { const button = [...document.querySelectorAll('button.card-label')].find(node => node.textContent.trim() === ${quoted(label)}); if (!button) return false; button.click(); return true; })()`);
  assert.equal(clicked, true, `missing session card ${label}`);
  await waitFor(page, `!!(${panel(label)})`, `session panel ${label}`);
}

async function held(id) {
  return until(() => [...fixture.held].find(([, request]) => request.id === id)?.[0], `held details request for ${id}`);
}

async function runBrowserSuite(page, update, heartbeat) {
  const a = 'Agent fixture A';
  const b = 'Agent fixture B';
  await waitFor(page, 'document.querySelectorAll("button.card-label").length === 2', 'two synthetic sessions');
  await openSession(page, a);

  await check('idle parent retains active worker details and model provenance', async () => {
    await waitFor(page, taskPresent(a, known.task), 'initial verified worker');
    assert.match(await evaluate(page, `${running(a)}.innerText`), /1 agent working/);
    assert.equal(sessions[0].activity_state, 'idle');
    fixture.bodies.set('parent-a', { subagents: [known, unknown], stalled: 0 });
    update('parent-a', { running_subagents: 2 });
    await waitFor(page, taskPresent(a, unknown.task), 'unknown model worker');
    const badges = await evaluate(page, `[...(${running(a)}).querySelectorAll('.running-agent-model')].map(node => ({ text: node.textContent.trim(), title: node.title, unknown: node.classList.contains('running-agent-model-unknown') }))`);
    assert.deepEqual(badges.map(item => item.text), ['gpt-6.1-sol', 'model unknown']);
    assert.match(badges[0].title, /own transcript/i);
    assert.equal(badges[0].unknown, false);
    assert.match(badges[1].title, /has not reported/i);
    assert.equal(badges[1].unknown, true);
  });

  await check('fan-out auto-collapse and explicit open preference survive count changes', async () => {
    fixture.bodies.set('parent-a', { subagents: [known, unknown, third], stalled: 0 });
    update('parent-a', { running_subagents: 3 });
    await waitFor(page, `(${running(a)})?.innerText.includes('3 agents working')`, 'three verified workers');
    assert.equal(await evaluate(page, `${running(a)}.querySelector('button').getAttribute('aria-expanded')`), 'false');
    await evaluate(page, `${running(a)}.querySelector('button').click()`);
    await waitFor(page, taskPresent(a, third.task), 'expanded third worker');
    assert.equal(await evaluate(page, 'localStorage.getItem("cc-running-agents-open")'), '1');
    fixture.bodies.set('parent-a', { subagents: [known, unknown], stalled: 0 });
    update('parent-a', { running_subagents: 2 });
    await waitFor(page, `(${running(a)})?.querySelectorAll('.running-agent').length === 2`, 'two workers after fan-out');
    assert.equal(await evaluate(page, `${running(a)}.querySelector('button').getAttribute('aria-expanded')`), 'true');
  });

  await check('a failed details fetch retains verified working count and rows until recovery', async () => {
    queue('parent-a', { status: 503, body: { error: 'Synthetic details failure' } });
    update('parent-a', { last_tool: 'Synthetic failure refresh' });
    await waitFor(page, `(${running(a)})?.innerText.includes('Agent details may be out of date; retrying')`, 'fetch failure notice');
    assert.match(await evaluate(page, `${running(a)}.innerText`), /2 agents working/);
    assert.equal(await evaluate(page, taskPresent(a, known.task)), true);
    assert.equal(await evaluate(page, taskPresent(a, unknown.task)), true);
    await waitFor(page, `!!(${running(a)}) && !(${running(a)}).innerText.includes('retrying')`, 'details retry recovery');
  });

  await check('fresh HTTP empty survives a stale positive heartbeat and failed refresh, then recovers new work', async () => {
    fixture.bodies.set('parent-a', { subagents: [], stalled: 0 });
    update('parent-a', { last_tool: 'Synthetic fresh HTTP empty' });
    await waitFor(page, `!(${running(a)})`, 'fresh empty details override stale positive count');
    assert.equal(sessions[0].running_subagents, 2);
    queue('parent-a', { status: 503, body: { error: 'Synthetic empty-state refresh failure' } });
    const before = fixture.requests.filter(item => item.pathname.endsWith('/parent-a/subagents')).length;
    heartbeat('parent-a', 'Stale positive heartbeat');
    await until(() => fixture.requests.filter(item => item.pathname.endsWith('/parent-a/subagents')).length > before, 'heartbeat-triggered details refresh');
    await sleep(100);
    assert.equal(await evaluate(page, `!!(${running(a)})`), false);
    fixture.bodies.set('parent-a', { subagents: [known, unknown], stalled: 0 });
    heartbeat('parent-a', 'Fresh working details heartbeat');
    await waitFor(page, taskPresent(a, unknown.task), 'fresh HTTP restores working details');
    assert.match(await evaluate(page, `${running(a)}.innerText`), /2 agents working/);
  });

  await check('delayed positive HTTP cannot reintroduce workers after a newer WebSocket zero', async () => {
    queue('parent-a', { hold: true, body: { subagents: [known, unknown], stalled: 0 } });
    update('parent-a', { last_tool: 'Synthetic delayed refresh' });
    const token = await held('parent-a');
    fixture.bodies.set('parent-a', { subagents: [], stalled: 0 });
    update('parent-a', { running_subagents: 0 });
    await waitFor(page, `!(${running(a)})`, 'immediate zero snapshot removal');
    const before = fixture.requests.filter(item => item.pathname.endsWith('/parent-a/subagents')).length;
    releaseHeld(token);
    await until(() => fixture.requests.filter(item => item.pathname.endsWith('/parent-a/subagents')).length > before, 'fresh request after discarded response');
    await sleep(100);
    assert.equal(await evaluate(page, `!!(${running(a)})`), false);
  });

  await check('WebSocket zero-to-active transition refreshes workers without a remount', async () => {
    const resumed = agent('worker-resumed', 'Resumed verified worker');
    fixture.bodies.set('parent-a', { subagents: [resumed], stalled: 0 });
    update('parent-a', { running_subagents: 1 });
    await waitFor(page, taskPresent(a, resumed.task), 'new active worker');
    assert.match(await evaluate(page, `${running(a)}.innerText`), /1 agent working/);
    assert.equal(await evaluate(page, taskPresent(a, known.task)), false);
  });

  await check('switching sessions hides old rows and rejects responses from the previous session', async () => {
    queue('parent-a', { hold: true, body: { subagents: [known], stalled: 0 } });
    update('parent-a', { last_tool: 'Synthetic session switch refresh' });
    const old = await held('parent-a');
    const fresh = agent('worker-fresh', 'Fresh worker after stale zero');
    queue('parent-b', { hold: true, body: { subagents: [fresh], stalled: 2 } });
    fixture.bodies.set('parent-b', { subagents: [fresh], stalled: 2 });
    await openSession(page, b);
    const next = await held('parent-b');
    assert.equal(await evaluate(page, `!!(${running(b)})`), false);
    releaseHeld(old);
    await sleep(100);
    assert.equal(await evaluate(page, `!!(${running(b)})`), false);
    assert.equal(await evaluate(page, `(${panel(b)}).innerText.includes('Active known worker')`), false);
    releaseHeld(next);
    await waitFor(page, taskPresent(b, fresh.task), 'fresh worker details in new session');
    assert.equal(await evaluate(page, `${running(b)}.querySelector('button').getAttribute('aria-expanded')`), 'true');
  });

  await check('fresh HTTP after a stale zero recovers real workers and keeps polling', async () => {
    assert.equal(sessions[1].running_subagents, 0);
    assert.equal(sessions[1].activity_state, 'idle');
    assert.match(await evaluate(page, `${running(b)}.innerText`), /1 agent working.*2 stopped reporting/s);
    const newer = agent('worker-newer', 'Worker refreshed despite stale zero');
    fixture.bodies.set('parent-b', { subagents: [newer], stalled: 0 });
    await waitFor(page, taskPresent(b, newer.task), 'active-worker polling with snapshot zero');
    assert.equal(await evaluate(page, `${running(b)}.querySelectorAll('.running-agent').length`), 1);
  });

  await check('repeated zero snapshot clears recovered HTTP positives and positive counts survive unavailable details', async () => {
    queue('parent-b', { hold: true, body: { subagents: [], stalled: 0 } });
    fixture.bodies.set('parent-b', { subagents: [], stalled: 0 });
    update('parent-b', { running_subagents: 0, last_tool: 'Repeated zero snapshot' });
    const token = await held('parent-b');
    await waitFor(page, `!(${running(b)})`, 'new repeated zero removes recovered workers');
    queue('parent-b', { status: 503, body: { error: 'Synthetic details unavailable' } });
    update('parent-b', { running_subagents: 1 });
    await waitFor(page, `(${running(b)})?.innerText.includes('1 agent working')`, 'latest count while stale zero HTTP is pending');
    assert.equal(await evaluate(page, `${running(b)}.querySelectorAll('.running-agent').length`), 0);
    releaseHeld(token);
    await waitFor(page, `(${running(b)})?.innerText.includes('Agent details unavailable; retrying')`, 'positive snapshot with unavailable details');
    assert.match(await evaluate(page, `${running(b)}.innerText`), /1 agent working/);
    const recovered = agent('worker-recovered', 'Worker after unavailable details');
    fixture.bodies.set('parent-b', { subagents: [recovered], stalled: 0 });
    await waitFor(page, taskPresent(b, recovered.task), 'details recovery after count-positive failure');
  });

  await check('fixture performs no API mutations', () => assert.deepEqual(fixture.requests.filter(item => item.method !== 'GET'), []));
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; build with --outDir /tmp/cc-running-agents-build`);
  const { server, upgradedSockets, update, heartbeat, base } = await createFixtureServer();
  let chrome;
  let cdp;
  try {
    chrome = await launchChromium();
    const created = await createPage(chrome.port, base + '/');
    cdp = created.page;
    await runBrowserSuite(cdp, update, heartbeat);
    await check('browser produced no uncaught page exceptions', () => assert.deepEqual(created.pageErrors, []));
  } finally {
    cdp?.close();
    if (chrome?.child && chrome.child.exitCode == null) chrome.child.kill('SIGTERM');
    for (const pending of fixture.held.values()) pending.res.destroy();
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  const failed = checks.filter(result => !result.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} running-agent browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('RUNNING AGENT BROWSER CRASH', error);
  process.exitCode = 2;
});
