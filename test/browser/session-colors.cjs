// Isolated browser validation for session activity colors and split selection.
// It launches a locally cached Chromium through the DevTools protocol and serves
// only compiled static assets plus synthetic HTTP/WebSocket responses. It never
// touches a real Control Center server, database, tmux pane, or agent session.
//
//   npm run build && node test/browser/session-colors.cjs
//   CC_SESSION_COLORS_DIST=/tmp/cc-session-colors-build node test/browser/session-colors.cjs
//   CC_DIST=/tmp/cc-build node test/browser/session-colors.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/session-colors.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_SESSION_COLORS_DIST || process.env.CC_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);

const anchor = Date.now();
const iso = offsetMs => new Date(anchor + offsetMs).toISOString();

function syntheticSession(session_id, label, cli_type, overrides = {}) {
  return {
    session_id,
    label,
    cli_type,
    tmux_target: `fixture-${session_id}`,
    cwd: '/synthetic/session-colors',
    model: 'synthetic-model',
    transcript: `/synthetic/${session_id}.jsonl`,
    status: 'active',
    activity_state: 'unknown',
    running_subagents: 0,
    project: 'Synthetic session colors',
    auto_approve: 0,
    pending_tool: null,
    pending_tool_input: null,
    created_at: iso(-3_600_000),
    updated_at: iso(-60_000),
    last_tool: null,
    last_heartbeat: iso(-30_000),
    tool_count: 0,
    compact_threshold: 0,
    auto_continue: 0,
    ...overrides,
  };
}

const sessions = [
  syntheticSession('claude-running', 'Claude running old heartbeat', 'claude', {
    activity_state: 'running',
    last_heartbeat: iso(-3_600_000),
  }),
  syntheticSession('codex-idle', 'Codex idle recent heartbeat', 'codex', {
    activity_state: 'idle',
    last_heartbeat: iso(-5_000),
  }),
  syntheticSession('parent-running-subagents', 'Idle parent with running agents', 'codex', {
    activity_state: 'idle',
    running_subagents: 2,
    last_heartbeat: iso(-3_600_000),
  }),
  syntheticSession('claude-waiting', 'Claude waiting permission', 'claude', {
    status: 'waiting_permission',
    activity_state: 'running',
    running_subagents: 3,
    pending_tool: 'Bash',
    pending_tool_input: JSON.stringify({ command: 'synthetic approval' }),
  }),
  syntheticSession('codex-paused', 'Codex paused lifecycle', 'codex', {
    status: 'paused',
    activity_state: 'running',
  }),
  syntheticSession('claude-starting', 'Claude starting lifecycle', 'claude', {
    status: 'starting',
    activity_state: 'idle',
  }),
  syntheticSession('codex-unknown', 'Codex activity unknown', 'codex', {
    activity_state: 'unknown',
  }),
];

const fixture = {
  restOverrides: new Map(),
  turnComplete: false,
  sessionGets: new Map(),
};

const results = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  }, error => {
    results.push({ name, ok: false, error });
    console.error(`FAIL ${name} — ${error.message}`);
  });
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function mime(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

function currentSession(id) {
  const base = sessions.find(session => session.session_id === id);
  if (!base) return null;
  return { ...base, ...(fixture.restOverrides.get(id) || {}) };
}

function apiResponse(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, { serverCwd: '', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  }
  if (req.method === 'GET' && pathname === '/api/stats') {
    return json(res, 200, { totalSessions: 7, sessionsThisWeek: 7, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  }
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: 'Synthetic session colors', cwd: '/synthetic/session-colors' }]);
  if (req.method === 'GET' && pathname === '/api/limits') {
    const empty = { source: null, limits: [], error: null };
    return json(res, 200, { claude: empty, codex: empty });
  }
  if (req.method === 'GET' && pathname === '/api/todos') return json(res, 200, { todos: [] });
  if (req.method === 'GET' && pathname === '/api/push/vapid-public-key') return json(res, 200, { publicKey: '', enabled: false });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/transcript$/.test(pathname)) {
    return json(res, 200, { entries: [], hasMore: false, turnComplete: fixture.turnComplete });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/subagents$/.test(pathname)) return json(res, 200, { subagents: [], stalled: 0 });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/scheduled-messages$/.test(pathname)) return json(res, 200, { messages: [] });
  if (req.method === 'GET' && pathname === '/api/settings/continuation') return json(res, 200, { message: 'Synthetic continuation' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) {
    return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/terminal-capture$/.test(pathname)) return json(res, 200, { text: '' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const session = currentSession(id);
    fixture.sessionGets.set(id, (fixture.sessionGets.get(id) || 0) + 1);
    return session ? json(res, 200, session) : json(res, 404, { error: 'Synthetic session not found' });
  }
  return json(res, 200, {});
}

async function createFixtureServer() {
  const upgradedSockets = new Set();
  const eventSockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname.startsWith('/api/')) {
      req.resume();
      req.on('end', () => apiResponse(req, res, url.pathname));
      return;
    }

    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(DIST, relative);
    if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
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
    socket.on('close', () => upgradedSockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', () => {});
    const pathname = new URL(req.url, 'http://fixture.invalid').pathname;
    if (pathname === '/ws/events') {
      eventSockets.add(socket);
      socket.on('close', () => eventSockets.delete(socket));
      sendWsJson(socket, {
        type: 'init',
        sessions,
        recentEvents: [],
        pulseMemberships: [],
        pendingLaunches: [],
        buildId: 'synthetic-session-colors',
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const broadcastEvent = message => {
    for (const socket of eventSockets) sendWsJson(socket, message);
  };
  return { server, upgradedSockets, broadcastEvent, base: `http://127.0.0.1:${server.address().port}` };
}

function sendWsJson(socket, value) {
  const payload = Buffer.from(JSON.stringify(value));
  let head;
  if (payload.length < 126) {
    head = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([head, payload]));
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function launchChromium() {
  if (!fs.existsSync(CHROMIUM)) throw new Error(`Chromium not found at ${CHROMIUM}; set CC_CHROMIUM to a local executable`);
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-session-colors-browser-'));
  const child = spawn(CHROMIUM, [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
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
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }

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
        return;
      }
      for (const listener of this.events.get(message.method) || []) listener(message.params || {});
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  on(method, fn) {
    const listeners = this.events.get(method) || [];
    listeners.push(fn);
    this.events.set(method, listeners);
  }

  close() {
    this.ws.close();
  }
}

async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || `Evaluation failed: ${expression}`);
  return result.result.value;
}

async function waitFor(page, expression, timeout = 5000, detail = expression) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await evaluate(page, expression);
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(25);
  }
  let snapshot = null;
  try {
    snapshot = await evaluate(page, `({ url: location.href, body: document.body?.innerText.slice(0, 800) })`);
  } catch {}
  throw new Error(`Timed out waiting for ${detail}; last=${JSON.stringify(last)}; page=${JSON.stringify(snapshot)}`);
}

async function createPage(debugPort, url) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
  if (!response.ok) throw new Error(`Could not create Chromium target: ${response.status}`);
  const target = await response.json();
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  await Promise.all([page.send('Runtime.enable'), page.send('Page.enable')]);
  const pageErrors = [];
  page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => pageErrors.push(exceptionDetails?.exception?.description || exceptionDetails?.text || 'page exception'));
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete"');
  return { page, pageErrors };
}

const labelExpression = label => JSON.stringify(label);
const cardLookup = label => `[...document.querySelectorAll('.session-card')].filter(card => card.querySelector('.card-label')?.textContent.trim() === ${labelExpression(label)})`;

async function cardSnapshots(page, label) {
  return evaluate(page, `(${cardLookup(label)}).map(card => {
    const style = getComputedStyle(card);
    const indicator = card.querySelector('.indicator');
    return {
      className: card.className,
      borderColor: style.borderTopColor,
      boxShadow: style.boxShadow,
      animationName: style.animationName,
      outlineColor: style.outlineColor,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      indicatorColor: indicator ? getComputedStyle(indicator).backgroundColor : null,
      statusText: card.querySelector('.card-status')?.textContent.trim() || '',
      subagentText: card.querySelector('.card-subagents')?.textContent.trim() || '',
    };
  })`);
}

async function themeColor(page, variable) {
  return evaluate(page, `(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + ${JSON.stringify(variable)} + ')';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  })()`);
}

async function summaryCounts(page) {
  return evaluate(page, `({
    active: document.querySelector('.sum-active')?.textContent.trim() || '',
    waiting: document.querySelector('.sum-waiting')?.textContent.trim() || '',
    idle: document.querySelector('.sum-idle')?.textContent.trim() || '',
  })`);
}

async function clickLabel(page, label, shiftKey = false) {
  const expression = `(() => {
    const card = (${cardLookup(label)})[0];
    const button = card?.querySelector('.card-label');
    if (!button) return false;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: ${shiftKey} }));
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing card label ${label}`);
}

async function closePanel(page, label) {
  const expression = `(() => {
    const panel = [...document.querySelectorAll('.session-detail')].find(detail => detail.querySelector('.sd-label')?.textContent.trim() === ${labelExpression(label)});
    const button = panel?.querySelector('button[aria-label="Close session panel"]');
    if (!button) return false;
    button.click();
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing open detail panel ${label}`);
}

function assertClass(snapshots, expected, label) {
  assert.ok(snapshots.length > 0, `no cards found for ${label}`);
  for (const snapshot of snapshots) assert.match(snapshot.className, new RegExp(`(?:^|\\s)${expected}(?:\\s|$)`));
}

function assertMarker(snapshots, selected, right, label) {
  assert.ok(snapshots.length > 0, `no cards found for ${label}`);
  for (const snapshot of snapshots) {
    assert.equal(snapshot.className.split(/\s+/).includes('selected'), selected, `${label} left marker`);
    assert.equal(snapshot.className.split(/\s+/).includes('selected-right'), right, `${label} right marker`);
  }
}

async function waitForCardClass(page, label, className, timeout = 5000) {
  return waitFor(page, `(() => { const cards=${cardLookup(label)}; return cards.length > 0 && cards.every(card => card.classList.contains(${JSON.stringify(className)})); })()`, timeout, `${label} to have ${className}`);
}

function updateSession(id, patch) {
  const index = sessions.findIndex(session => session.session_id === id);
  if (index < 0) throw new Error(`unknown synthetic session ${id}`);
  sessions[index] = { ...sessions[index], ...patch };
  return sessions[index];
}

async function runBrowserSuite(page, broadcastEvent) {
  await waitFor(page, `document.querySelectorAll('.session-card').length >= 8`, 7000, 'synthetic session cards in both shared list sections');
  const peach = await themeColor(page, '--ctp-peach');
  const green = await themeColor(page, '--color-success');
  const neutral = await themeColor(page, '--ctp-surface1');
  const muted = await themeColor(page, '--color-muted');

  await check('authoritative activity colors beat heartbeat age for Claude and Codex', async () => {
    const running = await cardSnapshots(page, 'Claude running old heartbeat');
    const idle = await cardSnapshots(page, 'Codex idle recent heartbeat');
    assertClass(running, 'status-active', 'Claude running old heartbeat');
    assertClass(idle, 'status-idle', 'Codex idle recent heartbeat');
    assert.ok(running.every(snapshot => snapshot.indicatorColor === green), `running indicator was not ${green}: ${JSON.stringify(running)}`);
    assert.ok(idle.every(snapshot => snapshot.borderColor === neutral), `idle border was not ${neutral}: ${JSON.stringify(idle)}`);
  });

  await check('lifecycle status wins and shared waiting cards count once in the header', async () => {
    const waiting = await cardSnapshots(page, 'Claude waiting permission');
    assert.equal(waiting.length, 2, 'waiting session should appear in pending and project sections');
    assertClass(waiting, 'status-waiting', 'Claude waiting permission');
    assertClass(await cardSnapshots(page, 'Codex paused lifecycle'), 'status-paused', 'Codex paused lifecycle');
    assertClass(await cardSnapshots(page, 'Claude starting lifecycle'), 'status-starting', 'Claude starting lifecycle');
    const unknown = await cardSnapshots(page, 'Codex activity unknown');
    assertClass(unknown, 'status-unknown', 'Codex activity unknown');
    assert.ok(unknown.every(snapshot => snapshot.borderColor === neutral && snapshot.indicatorColor === muted), `unknown activity was not neutral: ${JSON.stringify(unknown)}`);
    assert.deepEqual(await summaryCounts(page), { active: '2 active', waiting: '1 waiting', idle: '1 idle' });
  });

  await check('idle parent is active while subagents run, reports their count, and returns to idle at zero', async () => {
    const running = await cardSnapshots(page, 'Idle parent with running agents');
    assertClass(running, 'status-active', 'Idle parent with running agents');
    assert.ok(running.every(snapshot => snapshot.indicatorColor === green), `subagent-active indicator was not ${green}: ${JSON.stringify(running)}`);
    assert.ok(running.every(snapshot => snapshot.statusText.toLowerCase().includes('active')), `parent status did not say active: ${JSON.stringify(running)}`);
    assert.ok(running.every(snapshot => snapshot.subagentText === '2 agents'), `running subagent count was not rendered: ${JSON.stringify(running)}`);

    const stopped = updateSession('parent-running-subagents', { running_subagents: 0 });
    broadcastEvent({ type: 'session_update', session: stopped });
    await waitForCardClass(page, 'Idle parent with running agents', 'status-idle');
    await waitFor(page, `(() => {
      const cards=${cardLookup('Idle parent with running agents')};
      return cards.length > 0 && cards.every(card => getComputedStyle(card).borderTopColor === ${JSON.stringify(neutral)});
    })()`, 1500, 'zero-subagent parent idle color transition');
    const idle = await cardSnapshots(page, 'Idle parent with running agents');
    assert.ok(idle.every(snapshot => snapshot.borderColor === neutral), `zero-subagent parent did not return to idle: ${JSON.stringify(idle)}`);
    assert.ok(idle.every(snapshot => snapshot.subagentText === ''), `zero subagent count was still rendered: ${JSON.stringify(idle)}`);
    assert.deepEqual(await summaryCounts(page), { active: '1 active', waiting: '1 waiting', idle: '2 idle' });

    const restored = updateSession('parent-running-subagents', { running_subagents: 2 });
    broadcastEvent({ type: 'session_update', session: restored });
    await waitForCardClass(page, 'Idle parent with running agents', 'status-active');
    assert.deepEqual(await summaryCounts(page), { active: '2 active', waiting: '1 waiting', idle: '1 idle' });
  });

  await check('waiting lifecycle remains waiting while subagents run', async () => {
    const waiting = await cardSnapshots(page, 'Claude waiting permission');
    assertClass(waiting, 'status-waiting', 'Claude waiting permission');
    assert.ok(waiting.every(snapshot => snapshot.statusText.toLowerCase().includes('waiting')), `waiting lifecycle status was replaced: ${JSON.stringify(waiting)}`);
    assert.ok(waiting.every(snapshot => snapshot.subagentText === '3 agents'), `waiting card lost running subagent count: ${JSON.stringify(waiting)}`);
  });

  await check('desktop split marks both open cards with the peach selection border', async () => {
    await clickLabel(page, 'Claude running old heartbeat');
    await clickLabel(page, 'Codex idle recent heartbeat', true);
    await waitFor(page, `document.querySelectorAll('.session-detail').length === 2`, 5000, 'two open desktop session panels');
    await waitFor(page, `(() => {
      const cards=[...${cardLookup('Claude running old heartbeat')},...${cardLookup('Codex idle recent heartbeat')}];
      return cards.length === 2 && cards.every(card => getComputedStyle(card).borderTopColor === ${JSON.stringify(peach)});
    })()`, 1500, 'split selection border transition');
    const running = await cardSnapshots(page, 'Claude running old heartbeat');
    const idle = await cardSnapshots(page, 'Codex idle recent heartbeat');
    assertMarker(running, true, false, 'Claude running old heartbeat');
    assertMarker(idle, false, true, 'Codex idle recent heartbeat');
    assert.ok([...running, ...idle].every(snapshot => snapshot.borderColor === peach), `split borders were not both ${peach}: ${JSON.stringify([...running, ...idle])}`);
    assert.ok([...running, ...idle].every(snapshot => snapshot.outlineColor === peach && snapshot.outlineStyle === 'solid'), `split outlines were not both ${peach}: ${JSON.stringify([...running, ...idle])}`);
    assert.ok(running.every(snapshot => snapshot.indicatorColor === green && snapshot.boxShadow.includes(green)), `selection hid running status color: ${JSON.stringify(running)}`);
  });

  await check('hover cannot replace an open card selection border', async () => {
    const point = await evaluate(page, `(() => {
      const card=(${cardLookup('Codex idle recent heartbeat')})[0];
      const rect=card.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await sleep(400);
    const hovered = await cardSnapshots(page, 'Codex idle recent heartbeat');
    assert.ok(hovered.every(snapshot => snapshot.borderColor === peach), `hover masked selection: ${JSON.stringify(hovered)}`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1435, y: 995 });
  });

  await check('activity-only WebSocket update recolors immediately and updates header totals', async () => {
    const changed = updateSession('claude-running', { activity_state: 'idle' });
    broadcastEvent({ type: 'session_update', session: changed });
    await waitForCardClass(page, 'Claude running old heartbeat', 'status-idle');
    assert.deepEqual(await summaryCounts(page), { active: '1 active', waiting: '1 waiting', idle: '2 idle' });
    const restored = updateSession('claude-running', { activity_state: 'running' });
    broadcastEvent({ type: 'session_update', session: restored });
    await waitForCardClass(page, 'Claude running old heartbeat', 'status-active');
  });

  await check('same-timestamp label update reaches both card and open detail', async () => {
    const originalTimestamp = currentSession('codex-idle').updated_at;
    const changed = updateSession('codex-idle', { label: 'Codex label changed live' });
    assert.equal(changed.updated_at, originalTimestamp);
    broadcastEvent({ type: 'session_update', session: changed });
    await waitFor(page, `(${cardLookup('Codex label changed live')}).length === 1`, 3000, 'same-timestamp card label update');
    await waitFor(page, `[...document.querySelectorAll('.sd-label')].some(label => label.textContent.trim() === 'Codex label changed live')`, 3000, 'same-timestamp detail label update');
  });

  await check('REST refresh merges activity and label when lifecycle and pending fields are unchanged', async () => {
    const before = fixture.sessionGets.get('claude-running') || 0;
    fixture.restOverrides.set('claude-running', {
      activity_state: 'idle',
      label: 'Claude refreshed same lifecycle',
    });
    await waitFor(page, `(${cardLookup('Claude refreshed same lifecycle')}).length === 1`, 7500, 'REST safety refresh with unchanged status and pending tool');
    assert.ok((fixture.sessionGets.get('claude-running') || 0) > before, 'session REST endpoint was not polled');
    assertClass(await cardSnapshots(page, 'Claude refreshed same lifecycle'), 'status-idle', 'Claude refreshed same lifecycle');
    assert.deepEqual(await summaryCounts(page), { active: '1 active', waiting: '1 waiting', idle: '2 idle' });
    fixture.restOverrides.delete('claude-running');
    fixture.turnComplete = true;
    broadcastEvent({ type: 'transcript_update', session_id: 'claude-running', entries: [], turnComplete: true });
    broadcastEvent({ type: 'transcript_update', session_id: 'codex-idle', entries: [], turnComplete: true });
    broadcastEvent({ type: 'session_update', session: currentSession('claude-running') });
    await waitForCardClass(page, 'Claude running old heartbeat', 'status-active');
  });

  await check('late heartbeats preserve idle, paused, starting, and waiting priority', async () => {
    const timestamp = iso(30_000);
    for (const id of ['codex-idle', 'codex-paused', 'claude-starting', 'claude-waiting']) {
      broadcastEvent({ type: 'event', event: 'Heartbeat', session_id: id, timestamp, tool_name: 'Read', tool_input: null });
    }
    await sleep(100);
    assertClass(await cardSnapshots(page, 'Codex label changed live'), 'status-idle', 'Codex label changed live');
    assertClass(await cardSnapshots(page, 'Codex paused lifecycle'), 'status-paused', 'Codex paused lifecycle');
    assertClass(await cardSnapshots(page, 'Claude starting lifecycle'), 'status-starting', 'Claude starting lifecycle');
    assertClass(await cardSnapshots(page, 'Claude waiting permission'), 'status-waiting', 'Claude waiting permission');
    assert.deepEqual(await summaryCounts(page), { active: '2 active', waiting: '1 waiting', idle: '1 idle' });
  });

  await check('closing and moving split panels updates left and right card markers', async () => {
    await closePanel(page, 'Codex label changed live');
    await waitFor(page, `document.querySelectorAll('.session-detail').length === 1`);
    assertMarker(await cardSnapshots(page, 'Claude running old heartbeat'), true, false, 'Claude running old heartbeat');
    assertMarker(await cardSnapshots(page, 'Codex label changed live'), false, false, 'Codex label changed live');

    await clickLabel(page, 'Claude running old heartbeat', true);
    await waitFor(page, `(${cardLookup('Claude running old heartbeat')})[0].classList.contains('selected-right')`);
    assertMarker(await cardSnapshots(page, 'Claude running old heartbeat'), false, true, 'Claude running old heartbeat');

    await clickLabel(page, 'Codex label changed live');
    await waitFor(page, `document.querySelectorAll('.session-detail').length === 2`);
    assertMarker(await cardSnapshots(page, 'Codex label changed live'), true, false, 'Codex label changed live');
    assertMarker(await cardSnapshots(page, 'Claude running old heartbeat'), false, true, 'Claude running old heartbeat');

    await clickLabel(page, 'Claude running old heartbeat');
    await waitFor(page, `document.querySelectorAll('.session-detail').length === 1`);
    assertMarker(await cardSnapshots(page, 'Claude running old heartbeat'), true, false, 'Claude running old heartbeat');
    assertMarker(await cardSnapshots(page, 'Codex label changed live'), false, false, 'Codex label changed live');
  });

  await check('waiting animation cannot hide the selected card outline', async () => {
    await clickLabel(page, 'Claude waiting permission');
    await waitFor(page, `(${cardLookup('Claude waiting permission')}).every(card => card.classList.contains('selected'))`);
    await sleep(1100);
    const waiting = await cardSnapshots(page, 'Claude waiting permission');
    assert.ok(waiting.every(snapshot => snapshot.borderColor === peach), `selected waiting border was not ${peach}: ${JSON.stringify(waiting)}`);
    assert.ok(waiting.every(snapshot => snapshot.outlineColor === peach && snapshot.outlineStyle === 'solid' && snapshot.outlineWidth === '1px'), `waiting pulse masked selected outline: ${JSON.stringify(waiting)}`);
  });
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; run npm run build first`);
  const { server, upgradedSockets, broadcastEvent, base } = await createFixtureServer();
  let chrome;
  let cdp;
  try {
    chrome = await launchChromium();
    const created = await createPage(chrome.port, base + '/');
    cdp = created.page;
    await runBrowserSuite(cdp, broadcastEvent);
    await sleep(100);
    await check('browser produced no uncaught page exceptions', () => assert.deepEqual(created.pageErrors, []));
  } finally {
    cdp?.close();
    if (chrome?.child && chrome.child.exitCode == null) chrome.child.kill('SIGTERM');
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  const failed = results.filter(result => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} session color browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('SESSION COLOR BROWSER CRASH', error);
  process.exitCode = 2;
});
