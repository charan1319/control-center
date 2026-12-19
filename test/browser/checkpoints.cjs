// Isolated browser validation for project checkpoints, handoffs, reported
// progress, and usage checkpoints. It serves only compiled static assets and
// synthetic HTTP/WebSocket responses. It never touches a real Control Center
// server, database, process, message, file, job, or agent.
//
//   CC_CHECKPOINTS_DIST=/tmp/cc-project-workbench-build node test/browser/checkpoints.cjs
//   CC_DIST=/tmp/cc-project-workbench-build node test/browser/checkpoints.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/checkpoints.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_CHECKPOINTS_DIST || process.env.CC_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);
const PROJECT = 'Synthetic checkpoint browser test';
const now = '2026-09-30T18:00:00.000Z';

function session(session_id, label, extra = {}) {
  return {
    session_id,
    label,
    tmux_target: `tmux-${session_id}`,
    cwd: '/synthetic/checkpoint-project',
    model: 'gpt-6.1-sol',
    transcript: `/synthetic/${session_id}.jsonl`,
    status: 'active',
    activity_state: 'idle',
    running_subagents: 0,
    project: PROJECT,
    auto_approve: 0,
    pending_tool: null,
    pending_tool_input: null,
    parent_session_id: null,
    created_at: now,
    updated_at: now,
    last_tool: null,
    last_heartbeat: now,
    tool_count: 0,
    cli_type: 'codex',
    compact_threshold: 0,
    auto_continue: 0,
    ...extra,
  };
}

const sessions = [
  session('checkpoint-a', 'Checkpoint fixture A', { running_subagents: 2 }),
  session('checkpoint-b', 'Checkpoint fixture B', { model: null }),
];

const fixture = {
  checkpoint: null,
  progress: {
    session_id: 'checkpoint-a', revision: 1, objective: 'Review the reported candidate',
    note: 'Reported status only.', updated_at: now,
    milestones: [
      { id: 'artifact', title: 'Produce candidate artifact', status: 'done', evidence_path: '/synthetic/evidence.json' },
      { id: 'review', title: 'Independent review', status: 'working' },
    ],
  },
  job: {
    id: 'job-live', session_id: 'checkpoint-a', title: 'Bounded validation run', source: 'wrapped',
    status: 'running', cwd: '/synthetic/checkpoint-project', pid: 4242, started_at: now,
    tracked_since: now, finished_at: null, runtime_seconds: 120, exit_code: null, signal: null,
    log_path: null, outputs: ['/synthetic/result.json'],
  },
  failNextCheckpoint: false,
  requests: [],
  downloads: 0,
  usageCheckpoint: {
    captured_at: '2026-09-30T17:00:00.000Z',
    usage: {
      session_id: 'checkpoint-a', model: 'gpt-6.1-sol', cli_type: 'codex', source: 'computed',
      priced: true, costUsd: 0.2, pricing_key: 'fixture-rates',
      tokens: { uncachedInput: 100, cacheRead: 10, cacheWrite: 0, output: 20, total: 130 },
    },
  },
};

const currentUsage = {
  session_id: 'checkpoint-a', model: 'gpt-6.1-sol', cli_type: 'codex', source: 'computed',
  priced: true, costUsd: 0.32, pricing_key: 'fixture-rates',
  tokens: { uncachedInput: 120, cacheRead: 20, cacheWrite: 0, output: 25, total: 165 },
};
const usageDelta = {
  tokens: 35, costUsd: 0.12, partial: true,
  reason: 'checkpoint-b: Token accounting source is unknown',
  rows: [
    { session_id: 'checkpoint-a', model: 'gpt-6.1-sol', source: 'computed', tokens: 35, costUsd: 0.12, partial: false, reason: null },
    { session_id: 'checkpoint-b', model: null, source: null, tokens: null, costUsd: null, partial: true, reason: 'Token accounting source is unknown' },
  ],
};

const checks = [];
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    checks.push({ name, ok: true });
    console.log(`PASS ${name}`);
  }, error => {
    checks.push({ name, ok: false, error });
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
  return 'application/octet-stream';
}

function record(req, pathname, body) {
  fixture.requests.push({ method: req.method, path: pathname, body });
}

function checkpointSnapshot() {
  return {
    checkpoint: fixture.checkpoint,
    sessions,
    jobs: [fixture.job],
    progress: [fixture.progress],
    ...(fixture.checkpoint ? { usage: { baselineCapturedAt: fixture.checkpoint.updated_at, delta: usageDelta } } : {}),
  };
}

function usageResponse(sessionId) {
  if (sessionId === 'checkpoint-b') return { checkpoint: null, current: null, delta: null };
  return { checkpoint: fixture.usageCheckpoint, current: currentUsage, delta: usageDelta };
}

function apiResponse(req, res, url, body) {
  const { pathname, searchParams } = url;
  if (req.method === 'GET' && pathname === '/api/info') return json(res, 200, { serverCwd: '/synthetic/control-center', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  if (req.method === 'GET' && pathname === '/api/stats') return json(res, 200, { totalSessions: 2, sessionsThisWeek: 2, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: PROJECT, cwd: '/synthetic/checkpoint-project' }]);
  if (req.method === 'GET' && pathname === '/api/limits') {
    const empty = { source: null, limits: [], error: null };
    return json(res, 200, { claude: empty, codex: empty });
  }
  if (req.method === 'GET' && pathname === '/api/todos') return json(res, 200, { todos: [] });
  if (req.method === 'GET' && pathname === '/api/push/vapid-public-key') return json(res, 200, { publicKey: '', enabled: false });
  if (req.method === 'GET' && pathname === '/api/settings/continuation') return json(res, 200, { message: 'Synthetic continuation' });
  if (req.method === 'GET' && pathname === '/api/resources') return json(res, 200, { sampled_at: now, cpu: null, memory: null, disk: null, gpus: [] });

  const projectBase = `/api/projects/${encodeURIComponent(PROJECT)}`;
  if (pathname === `${projectBase}/checkpoint`) {
    if (req.method === 'GET') return json(res, 200, checkpointSnapshot());
    if (req.method === 'PUT') {
      record(req, pathname, body);
      const actual = fixture.checkpoint?.revision || 0;
      if (fixture.failNextCheckpoint) {
        fixture.failNextCheckpoint = false;
        fixture.checkpoint = {
          ...fixture.checkpoint,
          revision: actual + 1,
          objective: 'REMOTE_OBJECTIVE_FROM_ANOTHER_CLIENT',
          updated_at: '2026-09-30T18:10:00.000Z',
        };
        return json(res, 409, { error: `Checkpoint revision conflict: expected ${body.expectedRevision}, current ${actual + 1}` });
      }
      if (body.expectedRevision !== actual) return json(res, 409, { error: `Checkpoint revision conflict: expected ${body.expectedRevision}, current ${actual}` });
      fixture.checkpoint = {
        project: PROJECT,
        revision: actual + 1,
        objective: body.objective,
        completed: body.completed,
        remaining: body.remaining,
        constraints: body.constraints,
        documents: body.documents,
        updated_at: now,
        usage_baseline: [currentUsage, {
          session_id: 'checkpoint-b', model: null, cli_type: 'codex', source: null, priced: false, costUsd: null,
          tokens: { uncachedInput: null, cacheRead: null, cacheWrite: null, output: null, total: null },
        }],
      };
      return json(res, 200, fixture.checkpoint);
    }
  }
  if (req.method === 'GET' && pathname === `${projectBase}/handoff`) {
    record(req, pathname, body);
    return json(res, 200, {
      text: '# Project handoff\nPreserve completed and in-flight work.\n[reported done] Candidate artifact; verify /synthetic/report.md before relying on it.',
      generated_at: now,
    });
  }

  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (req.method === 'GET' && sessionMatch) {
    const item = sessions.find(row => row.session_id === decodeURIComponent(sessionMatch[1]));
    return item ? json(res, 200, item) : json(res, 404, { error: 'Session not found' });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/(preview|summary)$/.test(pathname)) return json(res, 200, pathname.endsWith('/preview') ? { text: null } : { summary: null });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/transcript$/.test(pathname)) return json(res, 200, { entries: [], hasMore: false, turnComplete: true });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/scheduled-messages$/.test(pathname)) return json(res, 200, { messages: [] });
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/terminal-capture$/.test(pathname)) return json(res, 200, { text: '' });

  const subagents = pathname.match(/^\/api\/sessions\/([^/]+)\/subagents$/);
  if (req.method === 'GET' && subagents) {
    const id = decodeURIComponent(subagents[1]);
    return json(res, 200, { subagents: id === 'checkpoint-a' ? [
      { session_id: 'known-agent', model: 'gpt-5.6-sol', model_source: 'transcript', started_at: now, running_seconds: 70, task: 'Validate checkpoint UI', activity: null },
      { session_id: 'unknown-agent', model: null, model_source: null, started_at: now, running_seconds: 12, task: 'Await model report', activity: null },
    ] : [], stalled: 0 });
  }

  const progress = pathname.match(/^\/api\/sessions\/([^/]+)\/progress$/);
  if (progress && req.method === 'GET') {
    const id = decodeURIComponent(progress[1]);
    return json(res, 200, { progress: id === 'checkpoint-a' ? fixture.progress : null });
  }
  const usage = pathname.match(/^\/api\/sessions\/([^/]+)\/usage-checkpoint$/);
  if (usage && (req.method === 'GET' || req.method === 'POST')) {
    const id = decodeURIComponent(usage[1]);
    if (req.method === 'POST') record(req, pathname, body);
    return json(res, 200, usageResponse(id));
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/download$/.test(pathname)) {
    fixture.downloads += 1;
    const data = Buffer.from(`synthetic download for ${searchParams.get('path')}`);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
    return res.end(data);
  }

  if (req.method !== 'GET') record(req, pathname, body);
  return json(res, 200, {});
}

function sendWsJson(socket, value) {
  const payload = Buffer.from(JSON.stringify(value));
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
  }
  socket.write(Buffer.concat([head, payload]));
}

async function createFixtureServer() {
  const upgradedSockets = new Set();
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
        apiResponse(req, res, url, body);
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
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    upgradedSockets.add(socket);
    socket.on('close', () => upgradedSockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', () => {});
    if (new URL(req.url, 'http://fixture.invalid').pathname === '/ws/events') {
      sendWsJson(socket, { type: 'init', sessions, recentEvents: [], pulseMemberships: [], pendingLaunches: [], buildId: 'synthetic-checkpoints-browser' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, upgradedSockets, base: `http://127.0.0.1:${server.address().port}` };
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-checkpoints-browser-'));
  const child = spawn(CHROMIUM, [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--remote-allow-origins=*', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  for (let index = 0; index < 100; index += 1) {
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
  close() { this.ws.close(); }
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
    try { last = await evaluate(page, expression); if (last) return last; }
    catch (error) { last = error.message; }
    await sleep(25);
  }
  const snapshot = await evaluate(page, `({ url: location.href, body: document.body?.innerText.slice(0, 1500) })`).catch(() => null);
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
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__checkpointCopied = null;
    try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__checkpointCopied = text; } } }); } catch {}
  ` });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete"');
  return { page, pageErrors };
}

const quoted = value => JSON.stringify(value);
const dialog = `document.querySelector('.checkpoint-panel')`;
const panel = label => `[...document.querySelectorAll('.session-detail')].find(node => node.querySelector('.sd-label')?.textContent.trim() === ${quoted(label)})`;

async function clickText(page, rootExpression, selector, text) {
  const result = await evaluate(page, `(() => {
    const root = ${rootExpression};
    const node = root && [...root.querySelectorAll(${quoted(selector)})].find(item => item.textContent.trim() === ${quoted(text)});
    if (!node || node.disabled) return false;
    node.click();
    return true;
  })()`);
  assert.equal(result, true, `missing or disabled ${text}`);
}

async function setLabeled(page, rootExpression, label, value) {
  const result = await evaluate(page, `(() => {
    const root = ${rootExpression};
    const labelNode = root && [...root.querySelectorAll('label')].find(node => node.childNodes[0]?.textContent.trim() === ${quoted(label)} || node.textContent.trim().startsWith(${quoted(label)}));
    const control = labelNode?.control || labelNode?.querySelector('input,textarea,select');
    if (!control) return false;
    const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(control, ${quoted(value)});
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.equal(result, true, `missing labeled control ${label}`);
  await sleep(20);
}

async function controlValue(page, rootExpression, label) {
  return evaluate(page, `(() => {
    const root = ${rootExpression};
    const labelNode = root && [...root.querySelectorAll('label')].find(node => node.textContent.trim().startsWith(${quoted(label)}));
    return (labelNode?.control || labelNode?.querySelector('input,textarea,select'))?.value ?? null;
  })()`);
}

async function openCheckpoint(page) {
  const result = await evaluate(page, `(() => {
    const button = document.querySelector(${quoted(`[aria-label="Checkpoint for ${PROJECT}"]`)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(result, true, 'checkpoint button missing');
  await waitFor(page, `!!${dialog} && ${dialog}.innerText.includes('Bounded validation run')`, 5000, 'loaded checkpoint panel');
}

async function closeCheckpoint(page) {
  const result = await evaluate(page, `(() => { const button = document.querySelector('[aria-label="Close checkpoint"]'); if (!button) return false; button.click(); return true; })()`);
  assert.equal(result, true);
  await waitFor(page, `!${dialog}`, 5000, 'checkpoint close');
}

async function openSession(page, label) {
  const result = await evaluate(page, `(() => { const button = [...document.querySelectorAll('button.card-label')].find(node => node.textContent.trim() === ${quoted(label)}); if (!button) return false; button.click(); return true; })()`);
  assert.equal(result, true, `session card ${label} missing`);
  await waitFor(page, `!!(${panel(label)})`, 5000, `session panel ${label}`);
}

async function runBrowserSuite(page, base) {
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 2`, 7000, 'two synthetic sessions');

  await check('checkpoint creates a source-linked project snapshot with live work and a downloadable document', async () => {
    await openCheckpoint(page);
    assert.match(await evaluate(page, `${dialog}.innerText`), /Bounded validation run[\s\S]*running/i);
    assert.match(await evaluate(page, `${dialog}.innerText`), /Review the reported candidate[\s\S]*1\/2 reported done/i);
    await clickText(page, dialog, 'button', 'Create checkpoint');
    await setLabeled(page, dialog, 'Current objective', 'OBJECTIVE_SAVED_FROM_BROWSER');
    await setLabeled(page, dialog, 'Completed work', 'Reported implementation complete');
    await setLabeled(page, dialog, 'Remaining steps', 'Review evidence');
    await setLabeled(page, dialog, 'Constraints and decisions', 'Do not infer approval');
    await clickText(page, dialog, 'button', 'Add document');
    await setLabeled(page, dialog, 'Label', 'Browser report');
    await setLabeled(page, dialog, 'Absolute path', '/synthetic/report.md');
    await clickText(page, dialog, 'button', 'Save checkpoint');
    await waitFor(page, `${dialog}.innerText.includes('OBJECTIVE_SAVED_FROM_BROWSER') && ${dialog}.innerText.includes('revision 1')`, 5000, 'saved checkpoint');
    const request = fixture.requests.find(item => item.method === 'PUT' && item.path.endsWith('/checkpoint'));
    assert.equal(request.body.expectedRevision, 0);
    assert.deepEqual(request.body.documents, [{ label: 'Browser report', path: '/synthetic/report.md' }]);
    const href = await evaluate(page, `${dialog}.querySelector('.checkpoint-saved a[download]')?.getAttribute('href')`);
    assert.equal(href, '/api/sessions/checkpoint-a/download?path=%2Fsynthetic%2Freport.md');
    const download = await evaluate(page, `fetch(${quoted(href)}).then(response => response.text())`);
    assert.match(download, /synthetic download.*report\.md/);
    assert.equal(fixture.downloads, 1);
  });

  await check('saved checkpoint survives a browser reload and exposes partial usage without fabricating unknown counters', async () => {
    await closeCheckpoint(page);
    await page.send('Page.reload', { ignoreCache: true });
    await waitFor(page, `document.querySelectorAll('button.card-label').length === 2`, 7000, 'sessions after reload');
    await openCheckpoint(page);
    await waitFor(page, `${dialog}.innerText.includes('OBJECTIVE_SAVED_FROM_BROWSER')`, 5000, 'saved checkpoint after reload');
    const text = await evaluate(page, `${dialog}.innerText`);
    assert.match(text, /OBJECTIVE_SAVED_FROM_BROWSER/);
    assert.match(text, /35 tokens \(partial\)/);
    assert.match(text, /source is unknown/i);
  });

  await check('a 409 retains the local draft until the user reloads the newer saved revision', async () => {
    await clickText(page, dialog, 'button', 'Edit checkpoint');
    await setLabeled(page, dialog, 'Current objective', 'LOCAL_DRAFT_MUST_SURVIVE');
    fixture.failNextCheckpoint = true;
    await clickText(page, dialog, 'button', 'Save checkpoint');
    await waitFor(page, `${dialog}.innerText.includes('revision conflict')`, 5000, 'checkpoint conflict');
    assert.equal(await controlValue(page, dialog, 'Current objective'), 'LOCAL_DRAFT_MUST_SURVIVE');
    await clickText(page, dialog, 'button', 'Refresh');
    await waitFor(page, `${dialog}.innerText.includes('A newer checkpoint was saved')`, 5000, 'newer checkpoint notice');
    assert.equal(await controlValue(page, dialog, 'Current objective'), 'LOCAL_DRAFT_MUST_SURVIVE');
    await clickText(page, dialog, 'button', 'Reload saved version');
    assert.equal(await controlValue(page, dialog, 'Current objective'), 'REMOTE_OBJECTIVE_FROM_ANOTHER_CLIENT');
  });

  await check('handoff is editable and copied locally without forwarding, messaging, or launching work', async () => {
    await clickText(page, dialog, 'button', 'Cancel');
    const before = fixture.requests.length;
    await clickText(page, dialog, 'button', 'Prepare handoff');
    await waitFor(page, `!!${dialog}.querySelector('textarea[aria-label="Handoff message"]')`, 5000, 'handoff textarea');
    const handoffSelector = `${dialog}.querySelector('textarea[aria-label="Handoff message"]')`;
    const original = await evaluate(page, `${handoffSelector}.value`);
    assert.match(original, /reported done/);
    const edited = `${original}\nUSER_EDIT_BEFORE_COPY`;
    const changed = await evaluate(page, `(() => { const node = ${handoffSelector}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, ${quoted(edited)}); node.dispatchEvent(new InputEvent('input', { bubbles: true })); return node.value; })()`);
    assert.equal(changed, edited);
    await clickText(page, dialog, 'button', 'Copy handoff');
    await waitFor(page, `window.__checkpointCopied?.includes('USER_EDIT_BEFORE_COPY')`, 5000, 'copied handoff');
    const mutations = fixture.requests.slice(before).filter(item => item.method !== 'GET');
    assert.deepEqual(mutations, []);
    assert.equal(fixture.requests.slice(before).filter(item => /input|message|launch|resume|send/i.test(item.path)).length, 0);
  });

  await check('known and unknown subagent model provenance is explicit and session usage checkpoints remain separate', async () => {
    await closeCheckpoint(page);
    await openSession(page, 'Checkpoint fixture A');
    await waitFor(page, `(${panel('Checkpoint fixture A')})?.innerText.includes('Validate checkpoint UI')`, 5000, 'running agents');
    const models = await evaluate(page, `([...(${panel('Checkpoint fixture A')}).querySelectorAll('.running-agent-model')].map(node => ({ text: node.textContent.trim(), title: node.title, unknown: node.classList.contains('running-agent-model-unknown') })))`);
    assert.deepEqual(models.map(item => item.text), ['gpt-5.6-sol', 'model unknown']);
    assert.match(models[0].title, /own transcript/i);
    assert.equal(models[0].unknown, false);
    assert.match(models[1].title, /has not reported/i);
    assert.equal(models[1].unknown, true);

    await clickText(page, panel('Checkpoint fixture A'), '[role="tab"]', 'Progress');
    await waitFor(page, `(${panel('Checkpoint fixture A')})?.querySelector('.session-usage-since')?.innerText.includes('+35')`, 5000, 'usage checkpoint');
    const usageText = await evaluate(page, `(${panel('Checkpoint fixture A')}).querySelector('.session-usage-since').innerText`);
    assert.match(usageText, /\+35/);
    assert.match(usageText, /\+\$0\.12/);
    assert.match(usageText, /partial/i);
    assert.match(usageText, /does not measure subscription billing or quota/);
  });

  await check('unknown current usage stays unavailable and disables baseline capture', async () => {
    await evaluate(page, `(${panel('Checkpoint fixture A')}).querySelector('[aria-label="Close session"]')?.click()`);
    await openSession(page, 'Checkpoint fixture B');
    await clickText(page, panel('Checkpoint fixture B'), '[role="tab"]', 'Progress');
    await waitFor(page, `(${panel('Checkpoint fixture B')})?.innerText.includes('Current usage counters are unavailable')`, 5000, 'unknown usage');
    const state = await evaluate(page, `(() => { const section = (${panel('Checkpoint fixture B')}).querySelector('.session-usage-since'); return { text: section.innerText, disabled: section.querySelector('button').disabled }; })()`);
    assert.match(state.text, /Current usage counters are unavailable/);
    assert.equal(state.disabled, true);
  });

  await check('mobile checkpoint and usage views fit the viewport with usable controls', async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(100);
    await evaluate(page, `(${panel('Checkpoint fixture B')}).querySelector('[aria-label="Close session"]')?.click()`);
    await openCheckpoint(page);
    const checkpointFit = await evaluate(page, `(() => {
      const node = ${dialog}; const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, viewport: innerWidth, bodyOverflow: node.querySelector('.checkpoint-body').scrollWidth - node.querySelector('.checkpoint-body').clientWidth, buttons: [...node.querySelectorAll('button')].map(button => button.getBoundingClientRect().height) };
    })()`);
    assert.ok(checkpointFit.left >= 0 && checkpointFit.right <= checkpointFit.viewport + 1, JSON.stringify(checkpointFit));
    assert.ok(checkpointFit.bodyOverflow <= 1, JSON.stringify(checkpointFit));
    assert.equal(checkpointFit.buttons.every(height => height >= 43), true, JSON.stringify(checkpointFit.buttons));
    await closeCheckpoint(page);
    await openSession(page, 'Checkpoint fixture A');
    await clickText(page, panel('Checkpoint fixture A'), '[role="tab"]', 'Progress');
    await waitFor(page, `(${panel('Checkpoint fixture A')})?.innerText.includes('Usage since checkpoint')`);
    const usageOverflow = await evaluate(page, `(() => { const node = (${panel('Checkpoint fixture A')}).querySelector('.session-usage-since'); return node.scrollWidth - node.clientWidth; })()`);
    assert.ok(usageOverflow <= 1, `mobile usage overflow ${usageOverflow}`);
  });

  assert.ok(base.startsWith('http://127.0.0.1:'), 'fixture must remain loopback-only');
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; provide CC_CHECKPOINTS_DIST or CC_DIST`);
  const { server, upgradedSockets, base } = await createFixtureServer();
  let chrome;
  let cdp;
  try {
    chrome = await launchChromium();
    const created = await createPage(chrome.port, `${base}/`);
    cdp = created.page;
    await runBrowserSuite(cdp, base);
    await sleep(100);
    await check('browser produced no uncaught page exceptions', () => assert.deepEqual(created.pageErrors, []));
  } finally {
    cdp?.close();
    if (chrome?.child && chrome.child.exitCode == null) chrome.child.kill('SIGTERM');
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  const failed = checks.filter(result => !result.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checkpoint browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('CHECKPOINT BROWSER CRASH', error);
  process.exitCode = 2;
});
