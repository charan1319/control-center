// Isolated browser validation for browser dictation. This is intentionally not
// part of `npm test`: it launches a locally cached Chromium and uses its DevTools
// protocol directly, so it needs no Playwright install and never touches a real
// Control Center server, database, tmux pane, microphone, or agent session.
//
//   npm run build && node test/browser/voice.cjs
//   CC_VOICE_DIST=/tmp/cc-voice-build node test/browser/voice.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/voice.cjs
//
// The fixture serves the compiled app and synthetic API/WebSocket responses on
// an ephemeral loopback port. SpeechRecognition is replaced before app code runs.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_VOICE_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);

const now = new Date().toISOString();
const sessions = [
  syntheticSession('voice-a', 'Voice fixture A', 'voice-target-a'),
  { ...syntheticSession('voice-b', 'Voice fixture B', 'voice-target-b'), cli_type: 'claude' },
];

function syntheticSession(session_id, label, tmux_target) {
  return {
    session_id, label, tmux_target,
    cwd: '/synthetic/voice-fixture', model: 'gpt-test', transcript: null,
    status: 'active', project: 'Synthetic voice browser test', auto_approve: 0,
    pending_tool: null, pending_tool_input: null, created_at: now, updated_at: now,
    last_tool: null, last_heartbeat: now, tool_count: 0, cli_type: 'codex',
    compact_threshold: 0, auto_continue: 0,
  };
}

const fixture = {
  voiceInputGuard: true,
  failNextVoice: false,
  delayNextVoiceMs: 0,
  requests: [],
  wsMessages: [],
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
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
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

function apiResponse(req, res, pathname, body) {
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, { serverCwd: '', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: fixture.voiceInputGuard });
  }
  if (req.method === 'GET' && pathname === '/api/stats') {
    return json(res, 200, { totalSessions: 2, sessionsThisWeek: 2, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  }
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: 'Synthetic voice browser test', cwd: '/synthetic/voice-fixture' }]);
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
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/terminal-capture$/.test(pathname)) return json(res, 200, { text: '' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const session = sessions.find(s => s.session_id === id);
    return session ? json(res, 200, session) : json(res, 404, { error: 'Synthetic session not found' });
  }
  if (req.method === 'POST' && /^\/api\/sessions\/[^/]+\/input$/.test(pathname)) {
    const record = { method: req.method, path: pathname, body, at: Date.now() };
    fixture.requests.push(record);
    const isVoice = body?.source === 'voice';
    if (isVoice && fixture.failNextVoice) {
      fixture.failNextVoice = false;
      return json(res, 409, { error: 'Synthetic voice destination changed' });
    }
    const delay = isVoice ? fixture.delayNextVoiceMs : 0;
    fixture.delayNextVoiceMs = 0;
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
        let body;
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) {
          try { body = JSON.parse(raw); }
          catch { return json(res, 400, { error: 'Invalid synthetic JSON' }); }
        }
        apiResponse(req, res, url.pathname, body);
      });
      return;
    }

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
    socket.on('close', () => upgradedSockets.delete(socket));
    const pathname = new URL(req.url, 'http://fixture.invalid').pathname;
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = parseClientFrames(pending);
      pending = parsed.rest;
      for (const message of parsed.messages) {
        let data = message;
        try { data = JSON.parse(message); } catch {}
        fixture.wsMessages.push({ path: pathname, data });
      }
    });
    socket.on('error', () => {});
    if (pathname === '/ws/events') {
      eventSockets.add(socket);
      socket.on('close', () => eventSockets.delete(socket));
      sendWsJson(socket, { type: 'init', sessions, recentEvents: [], pulseMemberships: [], pendingLaunches: [], buildId: 'synthetic-voice-browser' });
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
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  socket.write(Buffer.concat([head, payload]));
}

function parseClientFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    let length = second & 0x7f;
    let head = 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2); head = 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      const big = buffer.readBigUInt64BE(offset + 2);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Oversized WebSocket fixture frame');
      length = Number(big); head = 10;
    }
    const masked = !!(second & 0x80);
    const maskBytes = masked ? 4 : 0;
    if (offset + head + maskBytes + length > buffer.length) break;
    const mask = masked ? buffer.subarray(offset + head, offset + head + 4) : null;
    const payload = Buffer.from(buffer.subarray(offset + head + maskBytes, offset + head + maskBytes + length));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    const opcode = first & 0x0f;
    if (opcode === 1) messages.push(payload.toString('utf8'));
    offset += head + maskBytes + length;
  }
  return { messages, rest: buffer.subarray(offset) };
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function launchChromium() {
  if (!fs.existsSync(CHROMIUM)) throw new Error(`Chromium not found at ${CHROMIUM}; set CC_CHROMIUM to a local executable`);
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-voice-browser-'));
  const child = spawn(CHROMIUM, [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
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
      const listeners = this.events.get(message.method) || [];
      for (const listener of listeners) listener(message.params || {});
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
  close() { this.ws.close(); }
}

const SPEECH_FIXTURE = String.raw`
(() => {
  const state = { instances: [], nextStartError: null, holdNextStart: false, holdNextStop: false };
  const makeResult = item => {
    const result = [{ transcript: item.transcript, confidence: 0.99 }];
    Object.defineProperty(result, 'isFinal', { value: !!item.isFinal, enumerable: true });
    return result;
  };
  class FakeSpeechRecognition {
    constructor() {
      this.continuous = false; this.interimResults = false; this.lang = '';
      this.onstart = null; this.onresult = null; this.onerror = null; this.onend = null;
      this.startCalls = 0; this.stopCalls = 0; this.abortCalls = 0;
      state.instances.push(this);
    }
    start() {
      this.startCalls++;
      if (state.nextStartError) { const error = state.nextStartError; state.nextStartError = null; throw new Error(error); }
      if (state.holdNextStart) { state.holdNextStart = false; return; }
      queueMicrotask(() => this.onstart?.());
    }
    stop() {
      this.stopCalls++;
      if (state.holdNextStop) { state.holdNextStop = false; return; }
      queueMicrotask(() => this.onend?.());
    }
    abort() { this.abortCalls++; }
    emit(items, resultIndex = 0) { this.onresult?.({ resultIndex, results: items.map(makeResult) }); }
    error(error) { this.onerror?.({ error }); }
    end() { this.onend?.(); }
  }
  window.SpeechRecognition = FakeSpeechRecognition;
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  window.__voiceFixture = {
    count: () => state.instances.length,
    latest: () => state.instances.length - 1,
    emit: (index, items, resultIndex = 0) => state.instances[index].emit(items, resultIndex),
    error: (index, error) => state.instances[index].error(error),
    end: index => state.instances[index].end(),
    calls: index => ({ start: state.instances[index].startCalls, stop: state.instances[index].stopCalls, abort: state.instances[index].abortCalls }),
    throwOnNextStart: message => { state.nextStartError = message; },
    holdNextStart: () => { state.holdNextStart = true; },
    holdNextStop: () => { state.holdNextStop = true; },
    started: index => state.instances[index].onstart?.(),
  };
})();`;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function createPage(debugPort, url) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
  if (!response.ok) throw new Error(`Could not create Chromium target: ${response.status}`);
  const target = await response.json();
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  await Promise.all([page.send('Runtime.enable'), page.send('Page.enable')]);
  const pageErrors = [];
  page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => pageErrors.push(exceptionDetails?.exception?.description || exceptionDetails?.text || 'page exception'));
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SPEECH_FIXTURE });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete"');
  return { page, pageErrors };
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
    try { last = await evaluate(page, expression); if (last) return last; } catch (error) { last = error.message; }
    await sleep(25);
  }
  let snapshot = null;
  try {
    snapshot = await evaluate(page, `({ url: location.href, title: document.title, body: document.body?.innerText.slice(0, 500) })`);
  } catch {}
  throw new Error(`Timed out waiting for ${detail}; last=${JSON.stringify(last)}; page=${JSON.stringify(snapshot)}`);
}

const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
async function click(page, selector) {
  await waitFor(page, `!!${q(selector)}`, 5000, selector);
  const result = await evaluate(page, `(() => { const el=${q(selector)}; if (el.disabled) return 'disabled'; el.click(); return 'clicked'; })()`);
  assert.equal(result, 'clicked', `${selector} is disabled`);
}
async function clickText(page, selector, text) {
  const expression = `(() => { const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`;
  await waitFor(page, expression, 5000, `${selector} containing ${text}`);
}
async function setTextarea(page, value) {
  await waitFor(page, `!!${q('textarea[aria-label="Message to session"]')}`);
  await evaluate(page, `(() => { const el=${q('textarea[aria-label="Message to session"]')}; const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; setter.call(el,${JSON.stringify(value)}); el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${JSON.stringify(value)}})); })()`);
}
async function textarea(page) { return evaluate(page, `${q('textarea[aria-label="Message to session"]')}?.value ?? null`); }
async function recognizerCount(page) { return evaluate(page, 'window.__voiceFixture.count()'); }
async function latestRecognizer(page) { return evaluate(page, 'window.__voiceFixture.latest()'); }
async function startVoice(page) {
  const before = await recognizerCount(page);
  await click(page, '.input-bar-mic');
  await waitFor(page, `window.__voiceFixture.count() === ${before + 1}`);
  await waitFor(page, `document.querySelector('.input-bar-mic')?.getAttribute('aria-label') === 'Stop voice input'`);
  return before;
}
async function emit(page, index, items, resultIndex = 0) {
  await evaluate(page, `window.__voiceFixture.emit(${index},${JSON.stringify(items)},${resultIndex})`);
  await sleep(40);
}
async function clearDraft(page) { await setTextarea(page, ''); await sleep(30); }
function voiceRequests() { return fixture.requests.filter(r => r.body?.source === 'voice'); }
function wsInputMessages() { return fixture.wsMessages.filter(r => r.path.startsWith('/ws/terminal/') && r.data?.type === 'input'); }

async function runBrowserSuite(page, broadcastEvent) {
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 2`, 7000, 'two synthetic session cards');
  await clickText(page, 'button.card-label', 'Voice fixture A');
  await waitFor(page, `!!${q('.session-detail')} && !!${q('.input-bar-mic')}`, 5000, 'session A input bar');

  await check('typed draft is preserved and repeated final callbacks do not duplicate text', async () => {
    await setTextarea(page, 'typed draft');
    const recognition = await startVoice(page);
    const cumulative = [{ transcript: ' spoken alpha', isFinal: true }];
    await emit(page, recognition, cumulative, 0);
    await emit(page, recognition, cumulative, 0);
    assert.equal(await textarea(page), 'typed draft spoken alpha');
    await click(page, '.input-bar-mic');
    await waitFor(page, `${q('.input-bar-mic')}?.getAttribute('aria-label') === 'Start voice input'`);
  });

  await check('stop retains final speech in the editable draft', async () => {
    assert.equal(await textarea(page), 'typed draft spoken alpha');
  });

  await check('cancel during microphone request aborts and ignores a late start', async () => {
    await clearDraft(page);
    await evaluate(page, 'window.__voiceFixture.holdNextStart()');
    const before = await recognizerCount(page);
    await click(page, '.input-bar-mic');
    await waitFor(page, `window.__voiceFixture.count() === ${before + 1}`);
    await waitFor(page, `${q('.input-bar-mic')}?.getAttribute('aria-label') === 'Cancel voice input request'`);
    await click(page, '.input-bar-mic');
    await waitFor(page, `window.__voiceFixture.calls(${before}).abort === 1`);
    await evaluate(page, `window.__voiceFixture.started(${before})`);
    await sleep(80);
    assert.equal(await textarea(page), '');
    assert.equal(await evaluate(page, `${q('.input-bar-mic')}?.getAttribute('aria-label')`), 'Start voice input');
  });

  await check('stop fallback aborts a recognizer whose end callback hangs and retains finals', async () => {
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'final before hung stop', isFinal: true }]);
    await evaluate(page, 'window.__voiceFixture.holdNextStop()');
    await click(page, '.input-bar-mic');
    await waitFor(page, `window.__voiceFixture.calls(${recognition}).abort === 1`, 2500, 'stop fallback abort');
    assert.equal(await textarea(page), 'final before hung stop');
    assert.equal(await evaluate(page, `${q('.input-bar-mic')}?.getAttribute('aria-label')`), 'Start voice input');
  });

  await check('spoken “send it” remains draft text and never sends', async () => {
    await clearDraft(page);
    const before = fixture.requests.length;
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'please inspect this send it', isFinal: true }]);
    await sleep(120);
    assert.equal(fixture.requests.length, before);
    assert.match(await textarea(page), /please inspect this send it/i);
    await click(page, '.input-bar-mic');
  });

  await check('typing stops recognition, preserves the edit, and ignores its late result', async () => {
    await clearDraft(page);
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'dictated start', isFinal: true }]);
    await setTextarea(page, 'dictated start edited by keyboard');
    await waitFor(page, `(() => { const c=window.__voiceFixture.calls(${recognition}); return c.stop + c.abort > 0; })()`);
    await emit(page, recognition, [{ transcript: 'dictated start stale words', isFinal: true }]);
    assert.equal(await textarea(page), 'dictated start edited by keyboard');
    assert.equal(await evaluate(page, `${q('.input-bar-mic')}?.getAttribute('aria-label')`), 'Start voice input');
  });

  await check('network recognition error stops without restart and shows a reason', async () => {
    await clearDraft(page);
    const recognition = await startVoice(page);
    const before = await recognizerCount(page);
    await evaluate(page, `window.__voiceFixture.error(${recognition},'network')`);
    await waitFor(page, `${q('.input-bar-mic')}?.getAttribute('aria-label') === 'Start voice input'`);
    await sleep(350);
    assert.equal(await recognizerCount(page), before, 'recognition restarted after network error');
    const text = await evaluate(page, 'document.body.innerText');
    assert.match(text, /network|speech service|could not reach/i);
  });

  await check('permission error stops without restart and shows a reason', async () => {
    const recognition = await startVoice(page);
    const before = await recognizerCount(page);
    await evaluate(page, `window.__voiceFixture.error(${recognition},'not-allowed')`);
    await waitFor(page, `${q('.input-bar-mic')}?.getAttribute('aria-label') === 'Start voice input'`);
    await sleep(350);
    assert.equal(await recognizerCount(page), before, 'recognition restarted after permission error');
    const text = await evaluate(page, 'document.body.innerText');
    assert.match(text, /permission|denied|microphone/i);
  });

  await check('late callbacks after a tab change are ignored', async () => {
    await clearDraft(page);
    const recognition = await startVoice(page);
    const before = fixture.requests.length;
    await clickText(page, '[role="tab"]', 'Terminal');
    await waitFor(page, '!document.querySelector(".input-bar-mic")', 5000, 'desktop terminal hides input bar');
    await emit(page, recognition, [{ transcript: 'stale after tab', isFinal: true }]);
    await clickText(page, '[role="tab"]', 'Chat');
    await waitFor(page, `!!${q('.input-bar-mic')}`);
    assert.equal(await textarea(page), '');
    assert.equal(fixture.requests.length, before);
  });

  await check('late callbacks after a session change cannot enter the new session', async () => {
    const recognition = await startVoice(page);
    const before = fixture.requests.length;
    await clickText(page, 'button.card-label', 'Voice fixture B');
    await waitFor(page, `${q('.sd-label')}?.textContent === 'Voice fixture B'`);
    await emit(page, recognition, [{ transcript: 'stale from session A', isFinal: true }]);
    assert.equal(await textarea(page), '');
    assert.equal(fixture.requests.length, before);
  });

  await check('late callbacks after unmount are ignored', async () => {
    const recognition = await startVoice(page);
    const before = fixture.requests.length;
    await click(page, 'button[aria-label="Close session panel"]');
    await waitFor(page, `!${q('.session-detail')}`);
    await emit(page, recognition, [{ transcript: 'stale after unmount', isFinal: true }]);
    await clickText(page, 'button.card-label', 'Voice fixture B');
    await waitFor(page, `!!${q('.input-bar-mic')}`);
    assert.equal(await textarea(page), '');
    assert.equal(fixture.requests.length, before);
  });

  await check('target relink before the first final aborts recognition and rejects its late callback', async () => {
    await clearDraft(page);
    const recognition = await startVoice(page);
    const before = fixture.requests.length;
    sessions[1] = { ...sessions[1], tmux_target: 'voice-target-b-relinked', updated_at: new Date().toISOString() };
    broadcastEvent({ type: 'session_update', session: sessions[1] });
    await waitFor(page, `window.__voiceFixture.calls(${recognition}).abort === 1`, 3000, 'recognition abort after target relink');
    await emit(page, recognition, [{ transcript: 'stale after target relink', isFinal: true }]);
    assert.equal(await textarea(page), '');
    assert.equal(fixture.requests.length, before);
    sessions[1] = { ...sessions[1], tmux_target: 'voice-target-b', updated_at: new Date().toISOString() };
    broadcastEvent({ type: 'session_update', session: sessions[1] });
    await sleep(80);
  });

  await check('voiced multiline control input is refused before delivery and keeps the draft', async () => {
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'first line\nsecond line', isFinal: true }]);
    await click(page, '.input-bar-mic');
    const before = fixture.requests.length;
    await clickText(page, '.input-bar-send', 'Send');
    await sleep(150);
    assert.equal(fixture.requests.length, before);
    assert.equal(await textarea(page), 'first line\nsecond line');
    assert.match(await evaluate(page, 'document.body.innerText'), /single line|control character/i);
    await clearDraft(page);
  });

  await check('voiced draft disables scheduling even after editing', async () => {
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'voice must remain immediate', isFinal: true }]);
    await click(page, '.input-bar-mic');
    await waitFor(page, `${q('.input-bar-schedule')}?.disabled === true`, 3000, 'disabled schedule button');
    await setTextarea(page, 'voice must remain immediate with an edit');
    assert.equal(await evaluate(page, `${q('.input-bar-schedule')}.disabled`), true);
  });

  await check('missing voiceInputGuard capability refuses delivery and preserves draft', async () => {
    fixture.voiceInputGuard = false;
    const before = fixture.requests.length;
    await clickText(page, '.input-bar-send', 'Send');
    await sleep(200);
    assert.equal(fixture.requests.length, before);
    assert.equal(await textarea(page), 'voice must remain immediate with an edit');
    const text = await evaluate(page, 'document.body.innerText');
    assert.match(text, /voice|server|guard|update/i);
    fixture.voiceInputGuard = true;
  });

  await check('failed guarded delivery preserves the voiced draft and reports failure', async () => {
    fixture.failNextVoice = true;
    const before = voiceRequests().length;
    await clickText(page, '.input-bar-send', 'Send');
    await waitFor(page, `true`, 20);
    for (let i = 0; i < 100 && voiceRequests().length === before; i++) await sleep(20);
    assert.equal(voiceRequests().length, before + 1);
    assert.equal(await textarea(page), 'voice must remain immediate with an edit');
    const text = await evaluate(page, 'document.body.innerText');
    assert.match(text, /failed|changed|could not|synthetic/i);
  });

  await check('double click while delivery is in flight issues one guarded request', async () => {
    fixture.delayNextVoiceMs = 500;
    const before = voiceRequests().length;
    await evaluate(page, `(() => { const b=${q('.input-bar-send')}; b.click(); b.click(); })()`);
    await sleep(150);
    assert.equal(voiceRequests().length, before + 1);
    await waitFor(page, `${q('textarea[aria-label="Message to session"]')}?.value === ''`, 2000, 'draft clears after delayed success');
  });

  await check('terminal voiced draft uses guarded REST with source and exact target, never raw terminal input', async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await clickText(page, '[role="tab"]', 'Terminal');
    await waitFor(page, `!!${q('.input-bar-mic')}`, 5000, 'mobile terminal input bar');
    const rawBefore = wsInputMessages().length;
    const requestBefore = voiceRequests().length;
    const recognition = await startVoice(page);
    await emit(page, recognition, [{ transcript: 'guarded terminal voice', isFinal: true }]);
    await click(page, '.input-bar-mic');
    await clickText(page, '.input-bar-send', 'Send');
    for (let i = 0; i < 100 && voiceRequests().length === requestBefore; i++) await sleep(20);
    assert.equal(voiceRequests().length, requestBefore + 1);
    const request = voiceRequests().at(-1);
    assert.equal(request.path, '/api/sessions/voice-b/input');
    assert.deepEqual(request.body, { text: 'guarded terminal voice', source: 'voice', expectedTmuxTarget: 'voice-target-b' });
    assert.equal(wsInputMessages().length, rawBefore, 'voice text reached raw terminal WebSocket');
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
  console.log(`\n${results.length - failed.length}/${results.length} voice browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('VOICE BROWSER CRASH', error);
  process.exitCode = 2;
});
