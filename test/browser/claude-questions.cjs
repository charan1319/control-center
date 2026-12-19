// Isolated browser validation for Claude question prompts versus permissions.
// It serves compiled static assets with synthetic API/WebSocket data and never
// touches a real Control Center database, tmux pane, or agent session.
//
//   npx vite build --config client/vite.config.ts --outDir /tmp/cc-claude-question-build
//   CC_CLAUDE_QUESTIONS_DIST=/tmp/cc-claude-question-build node test/browser/claude-questions.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_CLAUDE_QUESTIONS_DIST || process.env.CC_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);

const now = new Date().toISOString();

function syntheticSession(session_id, label, pending_tool, question, includeCliType = true) {
  const session = {
    session_id,
    label,
    tmux_target: `fixture-${session_id}`,
    cwd: '/synthetic/claude-questions',
    model: 'synthetic-model',
    transcript: `/synthetic/${session_id}.jsonl`,
    status: 'waiting_permission',
    activity_state: 'idle',
    running_subagents: 0,
    project: 'Synthetic Claude questions',
    auto_approve: 0,
    pending_tool,
    pending_tool_input: JSON.stringify({
      questions: [
        { question, options: [{ label: 'First' }, { label: 'Second' }] },
        { question: 'This second question must not replace the first.' },
      ],
    }),
    created_at: now,
    updated_at: now,
    last_tool: pending_tool,
    last_heartbeat: now,
    tool_count: 1,
    compact_threshold: 0,
    auto_continue: 0,
  };
  if (includeCliType) session.cli_type = 'claude';
  return session;
}

const questionCases = [
  {
    marker: 'AskUserQuestion',
    session: syntheticSession('ask-user-question', 'Ask user question', 'AskUserQuestion', 'Which dataset should I analyze?'),
  },
  {
    marker: 'Elicitation',
    // Intentionally omit cli_type: question recognition must depend only on
    // lifecycle state and the explicit pending-tool marker.
    session: syntheticSession('elicitation', 'Elicitation question', 'Elicitation', 'Pick the validation strategy.', false),
  },
  {
    marker: 'ClaudeInput',
    session: syntheticSession('claude-input', 'Claude input question', 'ClaudeInput', 'Should I continue with the migration?'),
  },
];

const permissionSession = {
  ...syntheticSession('bash-permission', 'Bash permission', 'Bash', ''),
  pending_tool_input: JSON.stringify({ command: 'git status --short' }),
};
const sessions = [...questionCases.map(testCase => testCase.session), permissionSession];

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
  return 'application/octet-stream';
}

function apiResponse(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, { serverCwd: '', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  }
  if (req.method === 'GET' && pathname === '/api/stats') {
    return json(res, 200, { totalSessions: sessions.length, sessionsThisWeek: sessions.length, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  }
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: 'Synthetic Claude questions', cwd: '/synthetic/claude-questions' }]);
  if (req.method === 'GET' && pathname === '/api/limits') {
    const empty = { source: null, limits: [], error: null };
    return json(res, 200, { claude: empty, codex: empty });
  }
  if (req.method === 'GET' && pathname === '/api/todos') return json(res, 200, { todos: [] });
  if (req.method === 'GET' && pathname === '/api/push/vapid-public-key') return json(res, 200, { publicKey: '', enabled: false });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/transcript$/.test(pathname)) {
    return json(res, 200, { entries: [], hasMore: false, turnComplete: false });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/subagents$/.test(pathname)) return json(res, 200, { subagents: [], stalled: 0 });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/scheduled-messages$/.test(pathname)) return json(res, 200, { messages: [] });
  if (req.method === 'GET' && pathname === '/api/settings/continuation') return json(res, 200, { message: 'Synthetic continuation' });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) {
    return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const session = sessions.find(candidate => candidate.session_id === id);
    return session ? json(res, 200, session) : json(res, 404, { error: 'Synthetic session not found' });
  }
  return json(res, 200, {});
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

async function createFixtureServer() {
  const upgradedSockets = new Set();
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
    if (new URL(req.url, 'http://fixture.invalid').pathname === '/ws/events') {
      sendWsJson(socket, {
        type: 'init',
        sessions,
        recentEvents: [],
        pulseMemberships: [],
        pendingLaunches: [],
        buildId: 'synthetic-claude-questions',
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, upgradedSockets, base: `http://127.0.0.1:${server.address().port}` };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-claude-questions-browser-'));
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
      if (response.ok) return { child, port };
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
  throw new Error(`Timed out waiting for ${detail}; last=${JSON.stringify(last)}`);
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

const quoted = value => JSON.stringify(value);
const cardLookup = label => `[...document.querySelectorAll('.session-card')].filter(card => card.querySelector('.card-label')?.textContent.trim() === ${quoted(label)})`;

async function clickCard(page, label) {
  const clicked = await evaluate(page, `(() => {
    const button = (${cardLookup(label)})[0]?.querySelector('.card-label');
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing card ${label}`);
  await waitFor(page, `[...document.querySelectorAll('.sd-label')].some(node => node.textContent.trim() === ${quoted(label)})`, 5000, `${label} detail panel`);
  await waitFor(page, `!!document.querySelector('.session-detail .tx-live-permission')`, 5000, `${label} live status`);
}

async function cardState(page, label) {
  return evaluate(page, `(${cardLookup(label)}).map(card => ({
    status: card.querySelector('.card-status')?.textContent.trim() || '',
    detail: card.querySelector('.card-pending-detail')?.textContent.trim() || '',
    inputNote: card.querySelector('.card-input-needed')?.textContent.trim() || '',
    grants: card.querySelectorAll('.btn-grant').length,
  }))`);
}

async function liveState(page) {
  return evaluate(page, `(() => {
    const banner = document.querySelector('.session-detail .tx-live-permission');
    return banner && {
      title: banner.querySelector('.tx-live-permission-title')?.textContent.trim() || '',
      detail: banner.querySelector('.tx-live-permission-detail')?.textContent.trim() || '',
      inputNote: banner.querySelector('.tx-live-input-note')?.textContent.trim() || '',
      grants: banner.querySelectorAll('.tx-live-permission-grant').length,
      grantText: banner.querySelector('.tx-live-permission-grant')?.textContent.trim() || '',
    };
  })()`);
}

async function runBrowserSuite(page) {
  await waitFor(page, `document.querySelectorAll('.session-card').length === ${sessions.length * 2}`, 7000, 'question and permission cards');

  await check('all explicit question markers render answer-needed cards without Grant', async () => {
    for (const { marker, session } of questionCases) {
      const states = await cardState(page, session.label);
      assert.equal(states.length, 2, `${marker} should appear in pending and project sections`);
      for (const state of states) {
        assert.equal(state.status, 'Answer needed', `${marker} card status`);
        assert.equal(state.inputNote, 'Open Terminal to answer or pick an option', `${marker} card guidance`);
        assert.equal(state.grants, 0, `${marker} card Grant count`);
        assert.match(state.detail, new RegExp(session.pending_tool_input.includes('questions') ? JSON.parse(session.pending_tool_input).questions[0].question.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : 'never'));
        assert.doesNotMatch(state.detail, /This second question/);
      }
    }
  });

  await check('ordinary permission cards retain the Grant action', async () => {
    const states = await cardState(page, permissionSession.label);
    assert.equal(states.length, 2);
    for (const state of states) {
      assert.equal(state.status, 'Waiting for permission');
      assert.equal(state.inputNote, '');
      assert.equal(state.grants, 1);
      assert.match(state.detail, /git status --short/);
    }
  });

  await check('all explicit question markers render answer-needed live status without Grant', async () => {
    for (const { marker, session } of questionCases) {
      await clickCard(page, session.label);
      const state = await liveState(page);
      assert.ok(state, `${marker} live status missing`);
      assert.equal(state.title, 'Answer needed', `${marker} live title`);
      assert.equal(state.inputNote, 'Open Terminal to answer or pick an option', `${marker} live guidance`);
      assert.equal(state.grants, 0, `${marker} live Grant count`);
      assert.match(state.detail, new RegExp(JSON.parse(session.pending_tool_input).questions[0].question.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.doesNotMatch(state.detail, /This second question/);
    }
  });

  await check('ordinary permission live status retains the Grant action', async () => {
    await clickCard(page, permissionSession.label);
    const state = await liveState(page);
    assert.ok(state, 'permission live status missing');
    assert.equal(state.title, 'Permission requested');
    assert.equal(state.inputNote, '');
    assert.equal(state.grants, 1);
    assert.equal(state.grantText, 'Grant Permission');
    assert.match(state.detail, /git status --short/);
  });
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; build to the staged directory first`);
  const { server, upgradedSockets, base } = await createFixtureServer();
  let chrome;
  let cdp;
  try {
    chrome = await launchChromium();
    const created = await createPage(chrome.port, base + '/');
    cdp = created.page;
    await runBrowserSuite(cdp);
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
  console.log(`\n${results.length - failed.length}/${results.length} Claude question browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('CLAUDE QUESTION BROWSER CRASH', error);
  process.exitCode = 2;
});
