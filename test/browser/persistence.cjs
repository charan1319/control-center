// Isolated browser validation for local UI persistence. This launches a cached
// Chromium through the DevTools protocol and serves only compiled static assets
// plus synthetic HTTP/WebSocket responses. It never touches a real Control
// Center server, database, tmux pane, microphone, upload, or agent session.
//
//   npm run build && node test/browser/persistence.cjs
//   CC_PERSISTENCE_DIST=/tmp/cc-persistence-build node test/browser/persistence.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/persistence.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_PERSISTENCE_DIST || process.env.CC_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);
const STORAGE_KEY = 'control-center.ui-state.v1';

const now = new Date().toISOString();
function syntheticSession(session_id, label, tmux_target) {
  return {
    session_id,
    label,
    tmux_target,
    cwd: '/synthetic/persistence-fixture',
    model: 'gpt-test',
    transcript: `/synthetic/${session_id}.jsonl`,
    status: 'active',
    activity_state: 'idle',
    running_subagents: 0,
    project: 'Synthetic persistence browser test',
    auto_approve: 0,
    pending_tool: null,
    pending_tool_input: null,
    created_at: now,
    updated_at: now,
    last_tool: null,
    last_heartbeat: now,
    tool_count: 0,
    cli_type: 'codex',
    compact_threshold: 0,
    auto_continue: 0,
  };
}

const sessions = [
  syntheticSession('persist-a', 'Persistence fixture A', 'persist-target-a'),
  syntheticSession('persist-b', 'Persistence fixture B', 'persist-target-b'),
  syntheticSession('persist-c', 'Persistence fixture C', 'persist-target-c'),
];

const fixture = {
  requests: [],
  uploads: [],
  failNextInputFor: null,
  delayNextInputMs: 0,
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

function apiResponse(req, res, pathname, searchParams, rawBody, body) {
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, { serverCwd: '', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  }
  if (req.method === 'GET' && pathname === '/api/stats') {
    return json(res, 200, { totalSessions: 3, sessionsThisWeek: 3, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  }
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: 'Synthetic persistence browser test', cwd: '/synthetic/persistence-fixture' }]);
  if (req.method === 'GET' && pathname === '/api/limits') {
    const empty = { source: null, limits: [], error: null };
    return json(res, 200, { claude: empty, codex: empty });
  }
  if (req.method === 'GET' && pathname === '/api/todos') return json(res, 200, { todos: [] });
  if (req.method === 'GET' && pathname === '/api/push/vapid-public-key') return json(res, 200, { publicKey: '', enabled: false });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/transcript$/.test(pathname)) return json(res, 200, { entries: [], hasMore: false, turnComplete: true });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/subagents$/.test(pathname)) return json(res, 200, { subagents: [], stalled: 0 });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/scheduled-messages$/.test(pathname)) return json(res, 200, { messages: [] });
  if (req.method === 'GET' && pathname === '/api/settings/continuation') return json(res, 200, { message: 'Synthetic continuation' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) {
    return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/terminal-capture$/.test(pathname)) return json(res, 200, { text: '' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const session = sessions.find(item => item.session_id === id);
    return session ? json(res, 200, session) : json(res, 404, { error: 'Synthetic session not found' });
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/attachments$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const name = searchParams.get('name') || 'file';
    const upload = {
      sessionId: id,
      path: `/synthetic/uploads/${id}/${name}`,
      name,
      size: rawBody.length,
    };
    fixture.uploads.push(upload);
    return json(res, 200, { path: upload.path, name: upload.name, size: upload.size });
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/input$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    fixture.requests.push({ id, path: pathname, body, at: Date.now() });
    if (fixture.failNextInputFor === id) {
      fixture.failNextInputFor = null;
      return json(res, 503, { error: 'Synthetic delivery failure' });
    }
    const delay = fixture.delayNextInputMs;
    fixture.delayNextInputMs = 0;
    if (delay) return setTimeout(() => json(res, 200, { ok: true }), delay);
    return json(res, 200, { ok: true });
  }
  return json(res, 200, {});
}

async function createFixtureServer() {
  const upgradedSockets = new Set();
  const eventSockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    if (url.pathname.startsWith('/api/')) {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        let body;
        if (raw.length && (req.headers['content-type'] || '').includes('application/json')) {
          try { body = JSON.parse(raw.toString('utf8')); }
          catch { return json(res, 400, { error: 'Invalid synthetic JSON' }); }
        }
        apiResponse(req, res, url.pathname, url.searchParams, raw, body);
      });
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
        buildId: 'synthetic-persistence-browser',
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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitNode(predicate, timeout = 5000, detail = 'Node condition') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-persistence-browser-'));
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

const BROWSER_FIXTURE = String.raw`
(() => {
  window.__persistenceDocumentId = Math.random().toString(36).slice(2);
  if (new URL(location.href).searchParams.get('block-storage') === '1') {
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      Object.defineProperty(Storage.prototype, method, {
        configurable: true,
        value() { throw new DOMException('Synthetic storage denial', 'SecurityError'); },
      });
    }
  }

  const state = { instances: [] };
  const makeResult = item => {
    const result = [{ transcript: item.transcript, confidence: 0.99 }];
    Object.defineProperty(result, 'isFinal', { value: !!item.isFinal, enumerable: true });
    return result;
  };
  class FakeSpeechRecognition {
    constructor() {
      this.continuous = false;
      this.interimResults = false;
      this.lang = '';
      this.onstart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      this.startCalls = 0;
      this.stopCalls = 0;
      this.abortCalls = 0;
      state.instances.push(this);
    }
    start() { this.startCalls += 1; queueMicrotask(() => this.onstart?.()); }
    stop() { this.stopCalls += 1; queueMicrotask(() => this.onend?.()); }
    abort() { this.abortCalls += 1; }
    emit(items, resultIndex = 0) { this.onresult?.({ resultIndex, results: items.map(makeResult) }); }
  }
  window.SpeechRecognition = FakeSpeechRecognition;
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  window.__persistenceVoice = {
    count: () => state.instances.length,
    emit: (index, items, resultIndex = 0) => state.instances[index].emit(items, resultIndex),
  };
})();`;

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
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_FIXTURE });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete" && !!window.__persistenceDocumentId');
  return { page, pageErrors };
}

async function navigate(page, url) {
  const before = await evaluate(page, 'window.__persistenceDocumentId');
  await page.send('Page.navigate', { url });
  await waitFor(page, `document.readyState === "complete" && window.__persistenceDocumentId !== ${JSON.stringify(before)}`, 7000, `navigation to ${url}`);
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 3`, 7000, 'three synthetic session cards');
}

async function reload(page) {
  const before = await evaluate(page, 'window.__persistenceDocumentId');
  await page.send('Page.reload', { ignoreCache: true });
  await waitFor(page, `document.readyState === "complete" && window.__persistenceDocumentId !== ${JSON.stringify(before)}`, 7000, 'new document after reload');
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 3`, 7000, 'three synthetic session cards after reload');
}

const quoted = value => JSON.stringify(value);
const panelLookup = label => `[...document.querySelectorAll('.session-detail')].find(panel => panel.querySelector('.sd-label')?.textContent.trim() === ${quoted(label)})`;
const cardLookup = label => `[...document.querySelectorAll('button.card-label')].find(button => button.textContent.trim() === ${quoted(label)})`;

async function clickCard(page, label, shiftKey = false) {
  const expression = `(() => {
    const button = ${cardLookup(label)};
    if (!button) return false;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: ${shiftKey} }));
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing card ${label}`);
}

async function waitForPanels(page, labels) {
  await waitFor(page, `(() => {
    const labels = [...document.querySelectorAll('.session-detail .sd-label')].map(node => node.textContent.trim());
    return JSON.stringify(labels) === ${quoted(JSON.stringify(labels))};
  })()`, 5000, `panels ${labels.join(', ')}`);
}

async function setDraft(page, label, value) {
  const expression = `(() => {
    const textarea = (${panelLookup(label)})?.querySelector('textarea[aria-label="Message to session"]');
    if (!textarea || textarea.disabled) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, ${quoted(value)});
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${quoted(value)} }));
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `could not edit draft in ${label}`);
  await sleep(40);
}

async function draft(page, label) {
  return evaluate(page, `(${panelLookup(label)})?.querySelector('textarea[aria-label="Message to session"]')?.value ?? null`);
}

async function clickPanel(page, label, selector) {
  const expression = `(() => {
    const button = (${panelLookup(label)})?.querySelector(${quoted(selector)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing or disabled ${selector} in ${label}`);
}

async function addAttachment(page, label, name, contents) {
  const expression = `(() => {
    const input = (${panelLookup(label)})?.querySelector('input[type="file"]');
    if (!input) return false;
    const transfer = new DataTransfer();
    transfer.items.add(new File([${quoted(contents)}], ${quoted(name)}, { type: 'text/plain' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing attachment input in ${label}`);
  await waitFor(page, `!!(${panelLookup(label)})?.querySelector('.input-attachment[title=${quoted(`/synthetic/uploads/persist-a/${name}`)}]')`, 5000, `uploaded attachment ${name}`);
}

async function attachmentTitles(page, label) {
  return evaluate(page, `(() => {
    const panel = ${panelLookup(label)};
    return panel ? [...panel.querySelectorAll('.input-attachment[title]')].map(node => node.title) : [];
  })()`);
}

async function startVoice(page, label) {
  const before = await evaluate(page, 'window.__persistenceVoice.count()');
  await clickPanel(page, label, '.input-bar-mic');
  await waitFor(page, `window.__persistenceVoice.count() === ${before + 1}`);
  await waitFor(page, `(${panelLookup(label)})?.querySelector('.input-bar-mic')?.getAttribute('aria-label') === 'Stop voice input'`);
  return before;
}

async function storageSnapshot(page) {
  return evaluate(page, `JSON.parse(localStorage.getItem(${quoted(STORAGE_KEY)}) || 'null')`);
}

async function waitForStoredPanels(page, left, right) {
  return waitFor(page, `(() => {
    const state = JSON.parse(localStorage.getItem(${quoted(STORAGE_KEY)}) || 'null');
    return state?.panels?.left === ${quoted(left)} && state?.panels?.right === ${quoted(right)};
  })()`, 5000, `stored panels ${left ?? 'empty'}, ${right ?? 'empty'}`);
}

async function runBrowserSuite(page, base, broadcastEvent) {
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 3`, 7000, 'three synthetic session cards');

  await check('separate drafts survive session switches and reload with both panels restored', async () => {
    await clickCard(page, 'Persistence fixture A');
    await clickCard(page, 'Persistence fixture B', true);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    await setDraft(page, 'Persistence fixture A', 'draft for session A');
    await addAttachment(page, 'Persistence fixture A', 'evidence.txt', 'synthetic attachment bytes');
    await setDraft(page, 'Persistence fixture B', 'draft for session B');

    await clickCard(page, 'Persistence fixture C');
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    await setDraft(page, 'Persistence fixture C', 'draft for session C');
    await clickCard(page, 'Persistence fixture A');
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture A'), 'draft for session A');
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');

    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture A'), 'draft for session A');
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');
    assert.deepEqual(await attachmentTitles(page, 'Persistence fixture A'), ['/synthetic/uploads/persist-a/evidence.txt']);
    const persisted = await storageSnapshot(page);
    assert.equal(persisted.version, 1);
    assert.equal(persisted.panels.left, 'persist-a');
    assert.equal(persisted.panels.right, 'persist-b');
  });

  await check('successful send clears only its originating draft and restored attachment', async () => {
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture A', '.input-bar-send');
    await waitNode(() => fixture.requests.length === before + 1, 5000, 'synthetic successful input request');
    await waitFor(page, `(${panelLookup('Persistence fixture A')})?.querySelector('textarea')?.value === ''`, 5000, 'session A draft clear after success');
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');
    assert.deepEqual(await attachmentTitles(page, 'Persistence fixture A'), []);
    assert.equal(fixture.requests.at(-1).id, 'persist-a');
    assert.match(fixture.requests.at(-1).body.text, /draft for session A/);
    assert.match(fixture.requests.at(-1).body.text, /Attached file: \/synthetic\/uploads\/persist-a\/evidence\.txt/);

    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture A'), '');
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');
    assert.deepEqual(await attachmentTitles(page, 'Persistence fixture A'), []);
  });

  await check('successful send clears an unchanged draft remounted while the request is in flight', async () => {
    await setDraft(page, 'Persistence fixture A', 'unchanged draft across remount');
    fixture.delayNextInputMs = 1_000;
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture A', '.input-bar-send');
    await waitNode(() => fixture.requests.length === before + 1, 5000, 'remounted draft input request');
    await clickCard(page, 'Persistence fixture C');
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    await clickCard(page, 'Persistence fixture A');
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture A'), 'unchanged draft across remount');
    await waitFor(page, `(${panelLookup('Persistence fixture A')})?.querySelector('textarea')?.value === ''`, 5000, 'remounted unchanged draft clear after success');
    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture A'), '');
  });

  await check('a late successful response does not clear a newer persisted revision', async () => {
    await clickCard(page, 'Persistence fixture C');
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture C'), 'draft for session C');
    fixture.delayNextInputMs = 350;
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture C', '.input-bar-send');
    await waitNode(() => fixture.requests.length === before + 1, 5000, 'delayed synthetic input request');
    await evaluate(page, `(() => {
      const document = JSON.parse(localStorage.getItem(${quoted(STORAGE_KEY)}));
      document.drafts['persist-c'] = {
        text: 'newer draft saved while the old request was pending',
        attachments: [],
        voiceBinding: null,
        changeId: 'synthetic-newer-change',
        updatedAt: Date.now(),
      };
      localStorage.setItem(${quoted(STORAGE_KEY)}, JSON.stringify(document));
    })()`);
    await waitFor(page, `(${panelLookup('Persistence fixture C')})?.querySelector('.input-bar-send')?.textContent.trim() === 'Send'`, 5000, 'delayed send completion');
    await reload(page);
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture C'), 'newer draft saved while the old request was pending');
    await clickCard(page, 'Persistence fixture A');
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
  });

  await check('failed send retains its draft across reload', async () => {
    fixture.failNextInputFor = 'persist-b';
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture B', '.input-bar-send');
    await waitNode(() => fixture.requests.length === before + 1, 5000, 'synthetic failed input request');
    await waitFor(page, `document.body.innerText.includes('Synthetic delivery failure')`, 5000, 'failed delivery toast');
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');
    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture B'), 'draft for session B');
  });

  await check('explicitly clearing a draft persists as empty', async () => {
    await setDraft(page, 'Persistence fixture B', '');
    await clickCard(page, 'Persistence fixture C');
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    await clickCard(page, 'Persistence fixture A');
    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture B'), '');
    const persisted = await storageSnapshot(page);
    assert.equal(Object.hasOwn(persisted.drafts, 'persist-b'), false);
  });

  await check('dictated final text and destination binding survive reload, but microphone state does not', async () => {
    const recognition = await startVoice(page, 'Persistence fixture B');
    await evaluate(page, `window.__persistenceVoice.emit(${recognition}, [{ transcript: 'dictated persistent text', isFinal: true }])`);
    await waitFor(page, `(${panelLookup('Persistence fixture B')})?.querySelector('textarea')?.value === 'dictated persistent text'`);
    await clickPanel(page, 'Persistence fixture B', '.input-bar-mic');
    await waitFor(page, `(${panelLookup('Persistence fixture B')})?.querySelector('.input-bar-mic')?.getAttribute('aria-label') === 'Start voice input'`);
    await reload(page);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture B'), 'dictated persistent text');
    assert.equal(await evaluate(page, 'window.__persistenceVoice.count()'), 0, 'reload recreated a microphone recognizer');
    assert.equal(await evaluate(page, `(${panelLookup('Persistence fixture B')})?.querySelector('.input-bar-mic')?.getAttribute('aria-label')`), 'Start voice input');
    assert.equal(await evaluate(page, `(${panelLookup('Persistence fixture B')})?.querySelector('.input-bar-schedule')?.disabled`), true, 'restored dictated draft lost voice binding');
    const persisted = await storageSnapshot(page);
    assert.deepEqual(persisted.drafts['persist-b'].voiceBinding, { sessionId: 'persist-b', tmuxTarget: 'persist-target-b' });
  });

  await check('restored voice binding rejects a retargeted session before sending', async () => {
    const index = sessions.findIndex(session => session.session_id === 'persist-b');
    sessions[index] = { ...sessions[index], tmux_target: 'persist-target-b-relinked', updated_at: new Date().toISOString() };
    broadcastEvent({ type: 'session_update', session: sessions[index] });
    await sleep(100);
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture B', '.input-bar-send');
    await sleep(200);
    assert.equal(fixture.requests.length, before, 'retarget mismatch reached synthetic input endpoint');
    assert.equal(await draft(page, 'Persistence fixture B'), 'dictated persistent text');
    assert.match(await evaluate(page, 'document.body.innerText'), /different session target|clear it and dictate again/i);
  });

  await check('query deep links override restored left panel and dedupe the right panel', async () => {
    await navigate(page, `${base}/?session=persist-c`);
    await waitForPanels(page, ['Persistence fixture C', 'Persistence fixture B']);
    assert.equal(await draft(page, 'Persistence fixture C'), 'newer draft saved while the old request was pending');

    await navigate(page, `${base}/?session=persist-b`);
    await waitForPanels(page, ['Persistence fixture B']);
    await waitForStoredPanels(page, 'persist-b', null);
    const persisted = await storageSnapshot(page);
    assert.equal(persisted.panels.left, 'persist-b');
    assert.equal(persisted.panels.right, null);
  });

  await check('service-worker deep link overrides restored left panel and dedupes right', async () => {
    await clickCard(page, 'Persistence fixture A');
    await clickCard(page, 'Persistence fixture B', true);
    await waitForPanels(page, ['Persistence fixture A', 'Persistence fixture B']);
    const dispatched = await evaluate(page, `(() => {
      if (!navigator.serviceWorker) return false;
      return navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open-session', id: 'persist-b' } }));
    })()`);
    assert.equal(dispatched, true);
    await waitForPanels(page, ['Persistence fixture B']);
    await waitForStoredPanels(page, 'persist-b', null);
    const persisted = await storageSnapshot(page);
    assert.equal(persisted.panels.left, 'persist-b');
    assert.equal(persisted.panels.right, null);
  });

  await check('corrupt persisted JSON is ignored and the UI remains usable', async () => {
    await evaluate(page, `localStorage.setItem(${quoted(STORAGE_KEY)}, '{not valid json')`);
    await reload(page);
    await waitForPanels(page, []);
    await clickCard(page, 'Persistence fixture A');
    await waitForPanels(page, ['Persistence fixture A']);
    await setDraft(page, 'Persistence fixture A', 'usable after corrupt storage');
    assert.equal(await draft(page, 'Persistence fixture A'), 'usable after corrupt storage');
  });

  await check('blocked storage access leaves editing and synthetic delivery usable', async () => {
    await navigate(page, `${base}/?block-storage=1`);
    await waitForPanels(page, []);
    await clickCard(page, 'Persistence fixture A');
    await waitForPanels(page, ['Persistence fixture A']);
    await setDraft(page, 'Persistence fixture A', 'usable with blocked storage');
    const before = fixture.requests.length;
    await clickPanel(page, 'Persistence fixture A', '.input-bar-send');
    await waitNode(() => fixture.requests.length === before + 1, 5000, 'input request with blocked storage');
    await waitFor(page, `(${panelLookup('Persistence fixture A')})?.querySelector('textarea')?.value === ''`, 5000, 'draft clear with blocked storage');
    assert.equal(fixture.requests.at(-1).body.text, 'usable with blocked storage');
  });
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; run npm run build first`);
  const { server, upgradedSockets, broadcastEvent, base } = await createFixtureServer();
  let chrome;
  let cdp;
  let pageErrors = [];
  try {
    chrome = await launchChromium();
    const created = await createPage(chrome.port, base + '/');
    cdp = created.page;
    pageErrors = created.pageErrors;
    await runBrowserSuite(cdp, base, broadcastEvent);
    await sleep(100);
    await check('browser produced no uncaught page exceptions', () => assert.deepEqual(pageErrors, []));
  } finally {
    cdp?.close();
    if (chrome?.child && chrome.child.exitCode == null) chrome.child.kill('SIGTERM');
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  const failed = results.filter(result => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} persistence browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('PERSISTENCE BROWSER CRASH', error);
  process.exitCode = 2;
});
