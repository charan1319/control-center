// Isolated browser validation for per-session Jobs and Results views. This
// launches a locally cached Chromium through the DevTools protocol and serves
// only compiled static assets plus synthetic API/WebSocket responses. It never
// touches a real Control Center server, database, process, job, file, or agent.
//
//   CC_JOBS_RESULTS_DIST=/tmp/cc-jobs-results-build node test/browser/jobs-results.cjs
//   CC_DIST=/tmp/cc-build node test/browser/jobs-results.cjs
//   CC_CHROMIUM=/path/to/chrome node test/browser/jobs-results.cjs

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.resolve(process.env.CC_JOBS_RESULTS_DIST || process.env.CC_DIST || path.join(ROOT, 'dist'));
const DEFAULT_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1243', 'chrome-linux64', 'chrome');
const FALLBACK_CHROMIUM = path.join(os.homedir(), '.cache', 'ms-playwright', 'chromium-1228', 'chrome-linux64', 'chrome');
const CHROMIUM = process.env.CC_CHROMIUM || (fs.existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : FALLBACK_CHROMIUM);

const now = new Date().toISOString();
const earlier = new Date(Date.now() - 3_661_000).toISOString();
function syntheticSession(session_id, label, tmux_target) {
  return {
    session_id,
    label,
    tmux_target,
    cwd: `/synthetic/${session_id}`,
    model: 'gpt-test',
    transcript: `/synthetic/${session_id}.jsonl`,
    status: 'active',
    activity_state: 'idle',
    running_subagents: 0,
    project: 'Synthetic jobs and results browser test',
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
  syntheticSession('jr-a', 'Jobs Results fixture A', 'jr-target-a'),
  syntheticSession('jr-b', 'Jobs Results fixture B', 'jr-target-b'),
];

function trackedJob(id, title, status, extra = {}) {
  return {
    id,
    session_id: 'jr-a',
    title,
    source: 'wrapped',
    status,
    pid: null,
    started_at: earlier,
    finished_at: status === 'running' ? null : now,
    runtime_seconds: 0,
    exit_code: null,
    signal: null,
    log_path: null,
    log_updated_at: null,
    outputs: [],
    progress: null,
    ...extra,
  };
}

function sessionResult(sessionId, resultPath, sources, extra = {}) {
  return {
    sessionId,
    path: resultPath,
    name: path.basename(resultPath),
    sources,
    pinned: sources.includes('pinned'),
    offeredAt: sources.includes('offered') ? earlier : null,
    pinnedAt: sources.includes('pinned') ? now : null,
    jobId: sources.includes('job') ? 'job-complete' : null,
    label: sources.includes('job') ? 'Finished export' : null,
    discoveredAt: earlier,
    ...extra,
  };
}

const jobsBySession = new Map([
  ['jr-a', [
    trackedJob('job-live', 'Live training', 'running', {
      pid: 4242,
      runtime_seconds: 3661,
      log_path: '/synthetic/logs/live.log',
      log_updated_at: now,
      outputs: ['/synthetic/job-output.json'],
      progress: { completed: 18, total: 24, unit: 'batches', message: 'validation pass', reported_at: now },
    }),
    trackedJob('job-complete', 'Finished export', 'completed', { runtime_seconds: 65, exit_code: 0 }),
    trackedJob('job-failed', 'Failed reducer', 'failed', { runtime_seconds: 9, exit_code: 7 }),
    trackedJob('job-unknown', 'Detached process', 'unknown', { source: 'attached', runtime_seconds: 120, pid: 5151 }),
  ]],
  ['jr-b', [trackedJob('job-b', 'Session B watcher', 'running', {
    session_id: 'jr-b', pid: 6161, runtime_seconds: 17, source: 'attached',
  })]],
]);

const resultsBySession = new Map([
  ['jr-a', [
    sessionResult('jr-a', '/synthetic/report.html', ['offered']),
    sessionResult('jr-a', '/synthetic/pinned.csv', ['pinned']),
    sessionResult('jr-a', '/synthetic/job-output.json', ['job']),
    sessionResult('jr-a', '/synthetic/missing.pdf', ['offered']),
    sessionResult('jr-a', '/root/secret.dat', ['pinned']),
  ]],
  ['jr-b', [sessionResult('jr-b', '/synthetic/session-b.txt', ['offered'])]],
]);

const progressBySession = new Map([
  ['jr-a', {
    session_id: 'jr-a',
    revision: 1,
    objective: 'Initial reported objective',
    note: 'A manual report, not verification.',
    milestones: [{ id: 'm-1', title: 'Inspect candidate output', status: 'done', evidence_path: '/synthetic/report.html' }],
    updated_at: now,
  }],
  ['jr-b', null],
]);

const fileInfo = new Map([
  ['/synthetic/report.html', { path: '/synthetic/report.html', name: 'report.html', exists: true, size: 1536, modified: now }],
  ['/synthetic/pinned.csv', { path: '/synthetic/pinned.csv', name: 'pinned.csv', exists: true, size: 19, modified: now }],
  ['/synthetic/job-output.json', { path: '/synthetic/job-output.json', name: 'job-output.json', exists: true, size: 2048, modified: now }],
  ['/synthetic/missing.pdf', { path: '/synthetic/missing.pdf', name: 'missing.pdf', exists: false, reason: 'missing' }],
  ['/root/secret.dat', { path: '/root/secret.dat', name: 'secret.dat', exists: false, reason: 'denied' }],
  ['/synthetic/session-b.txt', { path: '/synthetic/session-b.txt', name: 'session-b.txt', exists: true, size: 8, modified: now }],
  ['/synthetic/historical.txt', { path: '/synthetic/historical.txt', name: 'historical.txt', exists: true, size: 31, modified: now }],
]);

const maliciousLog = '<img src=x onerror="window.__jobsResultsXss=1"> <script>window.__jobsResultsXss=2</script>\nlatest safe line';
const fixture = {
  requests: [],
  resultGets: new Map(),
  failNextAttach: false,
  failNextPin: false,
  failNextUnpin: false,
  failNextProgressConflict: false,
  serverArtifacts: new Set(['/synthetic/logs/live.log', '/synthetic/job-output.json']),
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

function record(req, pathname, body) {
  const item = { method: req.method, path: pathname, body, at: Date.now() };
  fixture.requests.push(item);
  return item;
}

function idFrom(pathname) {
  return decodeURIComponent(pathname.split('/')[3]);
}

function apiResponse(req, res, url, body) {
  const { pathname, searchParams } = url;
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, { serverCwd: '/synthetic/control-center', aiSummaryEnabled: false, codexCompactAt: 0, voiceInputGuard: true });
  }
  if (req.method === 'GET' && pathname === '/api/stats') {
    return json(res, 200, { totalSessions: 2, sessionsThisWeek: 2, totalEvents: 0, mostUsedTool: null, avgDurationMinutes: null, aiSummaryCalls: 0, aiCostUsd: 0, totalInputTokens: 0, totalOutputTokens: 0, estimatedCostUsd: 0 });
  }
  if (req.method === 'GET' && pathname === '/api/version') return json(res, 200, { current: 'test', latest: null, updateAvailable: false });
  if (req.method === 'GET' && pathname === '/api/projects') return json(res, 200, [{ name: 'Synthetic jobs/results fixture', cwd: '/synthetic' }]);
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
  if (req.method === 'GET' && pathname === '/api/resources') {
    return json(res, 200, {
      sampled_at: now,
      cpu: { percent: 37.5, observed_interval_ms: 5000 },
      memory: { total_bytes: 16 * 1024 ** 3, used_bytes: 6 * 1024 ** 3, available_bytes: 10 * 1024 ** 3, percent: 37.5 },
      disk: { path: '/synthetic', total_bytes: 100 * 1024 ** 3, used_bytes: 40 * 1024 ** 3, available_bytes: 60 * 1024 ** 3, percent: 40 },
      gpus: [{ name: 'Fixture GPU', memory_total_bytes: 8 * 1024 ** 3, memory_used_bytes: 2 * 1024 ** 3, utilization_percent: 25 }],
    });
  }
  const usageCheckpointMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/usage-checkpoint$/);
  if (req.method === 'GET' && usageCheckpointMatch) {
    const sessionId = decodeURIComponent(usageCheckpointMatch[1]);
    return json(res, 200, {
      checkpoint: null,
      current: { session_id: sessionId, model: 'gpt-test', cli_type: 'codex', source: 'fixture', priced: true, costUsd: 0.01, tokens: { uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 5, total: 15 } },
      delta: null,
    });
  }

  const progressMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/progress$/);
  if (progressMatch && (req.method === 'GET' || req.method === 'PUT')) {
    const sessionId = decodeURIComponent(progressMatch[1]);
    if (req.method === 'GET') return json(res, 200, { progress: progressBySession.get(sessionId) || null });
    record(req, pathname, body);
    const current = progressBySession.get(sessionId);
    if (fixture.failNextProgressConflict) {
      fixture.failNextProgressConflict = false;
      progressBySession.set(sessionId, {
        session_id: sessionId,
        revision: (current?.revision || 0) + 1,
        objective: 'Remote objective',
        note: 'Saved from another client.',
        milestones: current?.milestones || [],
        updated_at: new Date().toISOString(),
      });
      return json(res, 409, { error: 'Progress revision conflict' });
    }
    const actual = current?.revision || 0;
    if (body.expectedRevision !== actual) return json(res, 409, { error: 'Progress revision conflict' });
    const saved = {
      session_id: sessionId,
      revision: actual + 1,
      objective: body.objective,
      note: body.note,
      milestones: body.milestones,
      updated_at: new Date().toISOString(),
    };
    progressBySession.set(sessionId, saved);
    return json(res, 200, saved);
  }

  const jobsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/jobs$/);
  if (req.method === 'GET' && jobsMatch) {
    const sessionId = decodeURIComponent(jobsMatch[1]);
    return json(res, 200, { jobs: jobsBySession.get(sessionId) || [] });
  }
  const logMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/jobs\/([^/]+)\/log$/);
  if (req.method === 'GET' && logMatch) {
    record(req, pathname, body);
    return json(res, 200, { text: maliciousLog, truncated: true, total_bytes: 40960 });
  }
  const attachMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/jobs\/attach$/);
  if (req.method === 'POST' && attachMatch) {
    const sessionId = decodeURIComponent(attachMatch[1]);
    record(req, pathname, body);
    if (fixture.failNextAttach) {
      fixture.failNextAttach = false;
      return json(res, 409, { error: 'Synthetic attach rejected' });
    }
    const job = trackedJob(`attached-${Date.now()}`, body.title, 'running', {
      session_id: sessionId,
      source: 'attached',
      pid: body.pid,
      runtime_seconds: 0,
      log_path: body.logPath || null,
      outputs: body.outputs || [],
    });
    jobsBySession.get(sessionId).push(job);
    return json(res, 201, job);
  }
  const removeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/jobs\/([^/]+)$/);
  if (req.method === 'DELETE' && removeMatch) {
    const sessionId = decodeURIComponent(removeMatch[1]);
    const jobId = decodeURIComponent(removeMatch[2]);
    record(req, pathname, body);
    jobsBySession.set(sessionId, (jobsBySession.get(sessionId) || []).filter(job => job.id !== jobId));
    return json(res, 200, { ok: true });
  }

  const resultsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/results$/);
  if (req.method === 'GET' && resultsMatch) {
    const sessionId = decodeURIComponent(resultsMatch[1]);
    const count = (fixture.resultGets.get(sessionId) || 0) + 1;
    fixture.resultGets.set(sessionId, count);
    const sessionResults = resultsBySession.get(sessionId) || [];
    if (sessionId === 'jr-a' && count >= 2 && !sessionResults.some(item => item.path === '/synthetic/historical.txt')) {
      sessionResults.push(sessionResult('jr-a', '/synthetic/historical.txt', ['offered']));
    }
    return json(res, 200, { results: sessionResults, indexing: sessionId === 'jr-a' && count === 1 });
  }
  const pinsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/results\/pins$/);
  if ((req.method === 'POST' || req.method === 'DELETE') && pinsMatch) {
    const sessionId = decodeURIComponent(pinsMatch[1]);
    record(req, pathname, body);
    const sessionResults = resultsBySession.get(sessionId) || [];
    if (req.method === 'POST') {
      if (fixture.failNextPin) {
        fixture.failNextPin = false;
        return json(res, 409, { error: 'Synthetic pin rejected' });
      }
      let result = sessionResults.find(item => item.path === body.path);
      if (result) {
        if (!result.sources.includes('pinned')) result.sources.push('pinned');
        result.pinned = true;
        result.pinnedAt = now;
      } else {
        result = sessionResult(sessionId, body.path, ['pinned']);
        sessionResults.push(result);
        fileInfo.set(body.path, { path: body.path, name: path.basename(body.path), exists: true, size: 77, modified: now });
      }
      return json(res, 201, { result });
    }
    if (fixture.failNextUnpin) {
      fixture.failNextUnpin = false;
      return json(res, 409, { error: 'Synthetic unpin rejected' });
    }
    const index = sessionResults.findIndex(item => item.path === body.path);
    if (index < 0) return json(res, 200, { ok: true, result: null });
    const result = sessionResults[index];
    result.sources = result.sources.filter(source => source !== 'pinned');
    result.pinned = false;
    result.pinnedAt = null;
    if (result.sources.length === 0) {
      sessionResults.splice(index, 1);
      return json(res, 200, { ok: true, result: null });
    }
    return json(res, 200, { ok: true, result });
  }
  const infoMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/file-info$/);
  if (req.method === 'GET' && infoMatch) {
    const requestedPath = searchParams.get('path');
    const info = fileInfo.get(requestedPath);
    return info ? json(res, 200, info) : json(res, 200, { path: requestedPath, name: path.basename(requestedPath || ''), exists: false, reason: 'missing' });
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+\/download$/.test(pathname)) {
    const data = Buffer.from('synthetic download');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
    return res.end(data);
  }
  if (req.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
    const session = sessions.find(item => item.session_id === idFrom(pathname));
    return session ? json(res, 200, session) : json(res, 404, { error: 'Synthetic session not found' });
  }
  return json(res, 200, {});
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
        buildId: 'synthetic-jobs-results-browser',
      });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, upgradedSockets, base: `http://127.0.0.1:${server.address().port}` };
}

function sendWsJson(socket, value) {
  const payload = Buffer.from(JSON.stringify(value));
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) {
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

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-jobs-results-browser-'));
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
  let snapshot = null;
  try { snapshot = await evaluate(page, `({ url: location.href, body: document.body?.innerText.slice(0, 1000) })`); } catch {}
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
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__jobsResultsXss = 0;' });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url });
  await waitFor(page, 'document.readyState === "complete"');
  return { page, pageErrors };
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

async function clickInPanel(page, label, selector, text) {
  const expression = `(() => {
    const panel = ${panelLookup(label)};
    const candidates = panel ? [...panel.querySelectorAll(${quoted(selector)})] : [];
    const element = ${text === undefined ? 'candidates[0]' : `candidates.find(node => node.textContent.trim() === ${quoted(text)})`};
    if (!element || element.disabled) return false;
    element.click();
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing or disabled ${selector}${text ? ` (${text})` : ''} in ${label}`);
}

async function setLabeledControl(page, label, labelText, value) {
  const expression = `(() => {
    const panel = ${panelLookup(label)};
    const labelNode = panel && [...panel.querySelectorAll('label')].find(node => node.childNodes[0]?.textContent.trim() === ${quoted(labelText)} || node.textContent.trim().startsWith(${quoted(labelText)}));
    const control = labelNode?.control || labelNode?.querySelector('input, textarea');
    if (!control) return false;
    const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, ${quoted(value)});
    control.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${quoted(value)} }));
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing control ${labelText} in ${label}`);
  await sleep(20);
}

async function controlValue(page, label, labelText) {
  return evaluate(page, `(() => {
    const panel = ${panelLookup(label)};
    const labelNode = panel && [...panel.querySelectorAll('label')].find(node => node.textContent.trim().startsWith(${quoted(labelText)}));
    return (labelNode?.control || labelNode?.querySelector('input, textarea'))?.value ?? null;
  })()`);
}

async function cardText(page, label, title) {
  return evaluate(page, `(() => {
    const panel = ${panelLookup(label)};
    const card = panel && [...panel.querySelectorAll('.job-card')].find(node => node.querySelector('strong')?.textContent === ${quoted(title)});
    return card?.innerText ?? null;
  })()`);
}

async function clickJobAction(page, label, title, action) {
  const expression = `(() => {
    const panel = ${panelLookup(label)};
    const card = panel && [...panel.querySelectorAll('.job-card')].find(node => node.querySelector('strong')?.textContent === ${quoted(title)});
    const button = card && [...card.querySelectorAll('button')].find(node => node.textContent.trim() === ${quoted(action)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing ${action} for ${title}`);
}

async function clickResultAction(page, label, resultPath, action) {
  const expression = `(() => {
    const panel = ${panelLookup(label)};
    const row = panel && [...panel.querySelectorAll('.results-row')].find(node => node.querySelector('.results-path')?.textContent === ${quoted(resultPath)});
    const button = row && [...row.querySelectorAll('button')].find(node => node.textContent.trim() === ${quoted(action)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`;
  assert.equal(await evaluate(page, expression), true, `missing ${action} for ${resultPath}`);
}

function requests(method, suffix) {
  return fixture.requests.filter(item => item.method === method && item.path.endsWith(suffix));
}

async function runBrowserSuite(page) {
  const left = 'Jobs Results fixture A';
  const right = 'Jobs Results fixture B';
  await waitFor(page, `document.querySelectorAll('button.card-label').length === 2`, 7000, 'two synthetic session cards');
  await clickCard(page, left);
  await clickCard(page, right, true);
  await waitForPanels(page, [left, right]);

  await check('desktop split panels expose independent five-tab session views', async () => {
    for (const label of [left, right]) {
      const tabs = await evaluate(page, `([...(${panelLookup(label)}).querySelectorAll('[role="tab"]')].map(tab => tab.textContent.trim()))`);
      assert.deepEqual(tabs, ['Chat', 'Terminal', 'Progress', 'Jobs', 'Results']);
    }
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await clickInPanel(page, right, '[role="tab"]', 'Jobs');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Live training') && (${panelLookup(right)})?.innerText.includes('Session B watcher')`);
    assert.equal((await evaluate(page, `(${panelLookup(left)}).innerText`)).includes('Session B watcher'), false);
    assert.equal((await evaluate(page, `(${panelLookup(right)}).innerText`)).includes('Live training'), false);
  });

  await check('five-tab keyboard navigation activates and focuses every destination', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Chat');
    const sequence = await evaluate(page, `(async () => {
      const panel = ${panelLookup(left)};
      const selected = [];
      const current = () => panel.querySelector('[role="tab"][aria-selected="true"]');
      current().focus();
      for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight']) {
        current().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 25));
        selected.push({ name: current()?.textContent.trim(), focused: document.activeElement === current(), tabIndex: current()?.tabIndex });
      }
      current().dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 25));
      selected.push({ name: current()?.textContent.trim(), focused: document.activeElement === current(), tabIndex: current()?.tabIndex });
      current().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 25));
      selected.push({ name: current()?.textContent.trim(), focused: document.activeElement === current(), tabIndex: current()?.tabIndex });
      return selected;
    })()`);
    assert.deepEqual(sequence.map(item => item.name), ['Terminal', 'Progress', 'Jobs', 'Results', 'Chat', 'Results']);
    assert.equal(sequence.every(item => item.focused && item.tabIndex === 0), true, JSON.stringify(sequence));
  });

  await check('job states and runtimes distinguish running, completed, failed, and unknown work', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await waitFor(page, `(${panelLookup(left)})?.querySelectorAll('.job-card').length === 4`, 5000, 'four job cards');
    assert.match(await cardText(page, left, 'Live training'), /1h 1m[\s\S]*Running · PID 4242/);
    assert.match(await cardText(page, left, 'Finished export'), /1m 5s[\s\S]*Completed · exit 0/);
    assert.match(await cardText(page, left, 'Failed reducer'), /9s[\s\S]*Failed · exit 7/);
    assert.match(await cardText(page, left, 'Detached process'), /2m 0s[\s\S]*Ended · exit unknown · PID 5151/);
  });

  await check('machine resources and explicit job counters are visible without implying completion', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await waitFor(page, `!!(${panelLookup(left)})?.querySelector('.resources-strip') && (${panelLookup(left)})?.innerText.includes('37.5%')`, 5000, 'resource strip');
    const panelText = await evaluate(page, `(${panelLookup(left)}).innerText`);
    assert.match(panelText, /Memory[\s\S]*6(?:\.0)? GiB \/ 16 GiB[\s\S]*37\.5%/i);
    assert.match(panelText, /CPU[\s\S]*37\.5%[\s\S]*5s observation/);
    assert.match(panelText, /GPU[\s\S]*25%[\s\S]*2(?:\.0)? GiB \/ 8(?:\.0)? GiB/);
    assert.match(panelText, /Last sample/i);
    const live = await cardText(page, left, 'Live training');
    assert.match(live, /Reported progress[\s\S]*18 \/ 24 batches[\s\S]*validation pass/);
    assert.match(live, /Log updated/);
  });

  await check('a new reported progress document is created only after Save', async () => {
    await clickInPanel(page, right, '[role="tab"]', 'Progress');
    await waitFor(page, `(${panelLookup(right)})?.innerText.includes('No progress has been reported')`, 5000, 'empty progress view');
    await clickInPanel(page, right, 'button', 'Create report');
    await setLabeledControl(page, right, 'Objective', 'Create a synthetic report');
    await setLabeledControl(page, right, 'Current note', 'Waiting for explicit review.');
    await clickInPanel(page, right, 'button', 'Add milestone');
    await setLabeledControl(page, right, 'Title', 'Collect bounded evidence');
    assert.equal(progressBySession.get('jr-b'), null, 'editing automatically sent a report');
    const before = requests('PUT', '/progress').length;
    await clickInPanel(page, right, 'button', 'Save report');
    await waitNode(() => requests('PUT', '/progress').length === before + 1, 5000, 'progress save');
    await waitFor(page, `(${panelLookup(right)})?.innerText.includes('Create a synthetic report') && (${panelLookup(right)})?.innerText.includes('Collect bounded evidence')`, 5000, 'saved progress report');
    assert.deepEqual(requests('PUT', '/progress').at(-1).body, {
      expectedRevision: 0,
      objective: 'Create a synthetic report',
      note: 'Waiting for explicit review.',
      milestones: [{
        id: requests('PUT', '/progress').at(-1).body.milestones[0].id,
        title: 'Collect bounded evidence',
        status: 'pending',
      }],
    });
  });

  await check('a revision conflict retains the local draft until explicit reload', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Progress');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Initial reported objective')`, 5000, 'existing progress report');
    const evidence = await evaluate(page, `(${panelLookup(left)}).querySelector('.milestone-list a')?.getAttribute('href')`);
    assert.equal(evidence, '/api/sessions/jr-a/download?path=%2Fsynthetic%2Freport.html');
    await clickInPanel(page, left, 'button', 'Edit report');
    await setLabeledControl(page, left, 'Objective', 'Unsaved local objective');
    fixture.failNextProgressConflict = true;
    await clickInPanel(page, left, 'button', 'Save report');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('A newer report exists')`, 5000, 'progress conflict');
    assert.equal(await controlValue(page, left, 'Objective'), 'Unsaved local objective');
    await clickInPanel(page, left, 'button', 'Reload server version');
    await waitFor(page, `((${panelLookup(left)})?.querySelector('label textarea')?.value || '') === 'Remote objective'`, 5000, 'explicit conflict reload');
    assert.equal(await controlValue(page, left, 'Objective'), 'Remote objective');
    await setLabeledControl(page, left, 'Objective', 'Saved after reload');
    await clickInPanel(page, left, 'button', 'Save report');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Saved after reload') && !(${panelLookup(left)})?.querySelector('.progress-form')`, 5000, 'saved reloaded progress');
    assert.equal(requests('PUT', '/progress').at(-1).body.expectedRevision, 2);
  });

  await check('attach sends only read-only tracker fields and a failed request preserves the form', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await clickInPanel(page, left, 'button', 'Track a process');
    await setLabeledControl(page, left, 'Process ID', '7777');
    await setLabeledControl(page, left, 'Title', 'External monitor');
    await setLabeledControl(page, left, 'Log path (optional)', ' /synthetic/logs/external.log ');
    await setLabeledControl(page, left, 'Result paths (optional, one per line)', ' /synthetic/a.csv \n\n/synthetic/b.png ');
    fixture.failNextAttach = true;
    const before = requests('POST', '/jobs/attach').length;
    await clickInPanel(page, left, 'button', 'Track process');
    await waitNode(() => requests('POST', '/jobs/attach').length === before + 1, 5000, 'attach request');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Synthetic attach rejected')`);
    assert.deepEqual(requests('POST', '/jobs/attach').at(-1).body, {
      pid: 7777,
      title: 'External monitor',
      logPath: '/synthetic/logs/external.log',
      outputs: ['/synthetic/a.csv', '/synthetic/b.png'],
    });
    assert.equal(await controlValue(page, left, 'Process ID'), '7777');
    assert.equal(await controlValue(page, left, 'Title'), 'External monitor');
    assert.equal(await controlValue(page, left, 'Log path (optional)'), ' /synthetic/logs/external.log ');
    assert.equal(await controlValue(page, left, 'Result paths (optional, one per line)'), ' /synthetic/a.csv \n\n/synthetic/b.png ');
    assert.match(await evaluate(page, `(${panelLookup(left)}).innerText`), /already running.*no recorded exit code/i);
  });

  await check('successful attach creates a tracker without a launch request', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    const before = fixture.requests.length;
    await clickInPanel(page, left, 'button', 'Track process');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('External monitor')`, 5000, 'attached job row');
    const newRequests = fixture.requests.slice(before);
    assert.equal(newRequests.filter(item => item.method === 'POST').length, 1);
    assert.equal(newRequests[0].path, '/api/sessions/jr-a/jobs/attach');
    assert.equal(newRequests[0].body.command, undefined);
  });

  await check('log tail is marked truncated, downloadable, and rendered as inert text', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await clickJobAction(page, left, 'Live training', 'View log');
    await waitFor(page, `(${panelLookup(left)})?.querySelector('.job-log pre')?.textContent.includes('latest safe line')`, 5000, 'loaded job log');
    const snapshot = await evaluate(page, `(() => {
      const panel = ${panelLookup(left)};
      const card = [...panel.querySelectorAll('.job-card')].find(node => node.querySelector('strong')?.textContent === 'Live training');
      return {
        text: card.querySelector('.job-log pre')?.textContent,
        note: card.querySelector('.job-log')?.innerText,
        markupNodes: card.querySelector('.job-log')?.querySelectorAll('img,script').length,
        download: card.querySelector('a[download]')?.getAttribute('href'),
        xss: window.__jobsResultsXss,
      };
    })()`);
    assert.equal(snapshot.text, maliciousLog);
    assert.match(snapshot.note, /latest log output.*full file/i);
    assert.equal(snapshot.markupNodes, 0);
    assert.equal(snapshot.xss, 0);
    assert.equal(snapshot.download, '/api/sessions/jr-a/download?path=%2Fsynthetic%2Flogs%2Flive.log');
  });

  await check('remove deletes only tracking metadata in the fixture contract', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    const artifacts = [...fixture.serverArtifacts];
    await clickJobAction(page, left, 'Live training', 'Remove tracking');
    await waitFor(page, `!(${panelLookup(left)})?.innerText.includes('Live training')`, 5000, 'removed job row');
    assert.equal(requests('DELETE', '/jobs/job-live').length, 1);
    assert.deepEqual([...fixture.serverArtifacts], artifacts);
    assert.equal(jobsBySession.get('jr-a').some(job => job.id === 'job-live'), false);
    assert.equal(fixture.serverArtifacts.has('/synthetic/logs/live.log'), true);
  });

  await check('results retain cached rows while pending indexing polls and add the discovered offer', async () => {
    fixture.resultGets.set('jr-a', 0);
    resultsBySession.set('jr-a', resultsBySession.get('jr-a').filter(item => item.path !== '/synthetic/historical.txt'));
    await clickInPanel(page, left, '[role="tab"]', 'Jobs');
    await clickInPanel(page, left, '[role="tab"]', 'Results');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Finding earlier offered files') && (${panelLookup(left)})?.innerText.includes('report.html')`, 5000, 'cached result rows during indexing');
    await waitNode(() => (fixture.resultGets.get('jr-a') || 0) >= 2, 5000, 'results indexing poll');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('historical.txt')`, 5000, 'historical offered result');
    assert.equal((fixture.resultGets.get('jr-a') || 0) >= 2, true);
  });

  await check('result rows show provenance and current, missing, and denied file state', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Results');
    const snapshot = await evaluate(page, `(() => {
      const panel = ${panelLookup(left)};
      const row = value => [...panel.querySelectorAll('.results-row')].find(node => node.querySelector('.results-path')?.textContent === value);
      const info = value => {
        const node = row(value);
        return { text: node?.innerText, sources: [...(node?.querySelectorAll('.results-source') || [])].map(item => item.textContent), download: node?.querySelector('a[aria-label^="Download"]')?.getAttribute('href') || null };
      };
      return {
        offered: info('/synthetic/report.html'),
        pinned: info('/synthetic/pinned.csv'),
        job: info('/synthetic/job-output.json'),
        missing: info('/synthetic/missing.pdf'),
        denied: info('/root/secret.dat'),
      };
    })()`);
    assert.deepEqual(snapshot.offered.sources, ['offered']);
    assert.match(snapshot.offered.text, /1\.5 KB current bytes/);
    assert.equal(snapshot.offered.download, '/api/sessions/jr-a/download?path=%2Fsynthetic%2Freport.html');
    assert.deepEqual(snapshot.pinned.sources, ['pinned']);
    assert.deepEqual(snapshot.job.sources, ['job']);
    assert.match(snapshot.job.text, /Finished export/);
    assert.match(snapshot.missing.text, /no longer at the offered path[\s\S]*Unavailable/i);
    assert.equal(snapshot.missing.download, null);
    assert.match(snapshot.denied.text, /cannot read this file[\s\S]*Unavailable/i);
    assert.equal(snapshot.denied.download, null);
  });

  await check('pin and unpin failures preserve input and result rows before retry succeeds', async () => {
    await clickInPanel(page, left, '[role="tab"]', 'Results');
    const pinPath = '/synthetic/user-pinned.txt';
    await setLabeledControl(page, left, 'Pin a file path', pinPath);
    fixture.failNextPin = true;
    const pinBefore = requests('POST', '/results/pins').length;
    await clickInPanel(page, left, 'button', 'Pin');
    await waitNode(() => requests('POST', '/results/pins').length === pinBefore + 1, 5000, 'failed pin request');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Synthetic pin rejected')`);
    assert.equal(await controlValue(page, left, 'Pin a file path'), pinPath);
    assert.deepEqual(requests('POST', '/results/pins').at(-1).body, { path: pinPath });
    await clickInPanel(page, left, 'button', 'Pin');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('user-pinned.txt')`, 5000, 'successful pinned row');

    fixture.failNextUnpin = true;
    const unpinBefore = requests('DELETE', '/results/pins').length;
    await clickResultAction(page, left, pinPath, 'Unpin');
    await waitNode(() => requests('DELETE', '/results/pins').length === unpinBefore + 1, 5000, 'failed unpin request');
    await waitFor(page, `(${panelLookup(left)})?.innerText.includes('Synthetic unpin rejected')`);
    assert.equal(await evaluate(page, `(${panelLookup(left)})?.innerText.includes('user-pinned.txt')`), true);
    await clickResultAction(page, left, pinPath, 'Unpin');
    await waitFor(page, `!(${panelLookup(left)})?.innerText.includes('user-pinned.txt')`, 5000, 'successful unpin removal');
  });

  await check('mobile layout keeps the same per-session Jobs and Results tabs usable', async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(100);
    for (const label of [left, right]) {
      await clickCard(page, label);
      await waitFor(page, `!!(${panelLookup(label)})`, 5000, `mobile panel ${label}`);
      const tabs = await evaluate(page, `([...(${panelLookup(label)}).querySelectorAll('[role="tab"]')].map(tab => ({ name: tab.textContent.trim(), width: tab.getBoundingClientRect().width })))`);
      assert.deepEqual(tabs.map(item => item.name), ['Chat', 'Terminal', 'Progress', 'Jobs', 'Results']);
      assert.equal(tabs.every(item => item.width > 0), true);
    }
    await clickInPanel(page, right, '[role="tab"]', 'Results');
    await waitFor(page, `(${panelLookup(right)})?.innerText.includes('session-b.txt')`, 5000, 'session B mobile results');
    await clickInPanel(page, right, '[role="tab"]', 'Jobs');
    await waitFor(page, `(${panelLookup(right)})?.innerText.includes('Session B watcher')`, 5000, 'session B mobile jobs');
    assert.equal((await evaluate(page, `(${panelLookup(right)}).innerText`)).includes('Finished export'), false);
  });
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error(`Compiled app missing at ${DIST}; provide CC_JOBS_RESULTS_DIST or build the app first`);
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
  const failed = checks.filter(result => !result.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} Jobs/Results browser checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(error => {
  console.error('JOBS/RESULTS BROWSER CRASH', error);
  process.exitCode = 2;
});
