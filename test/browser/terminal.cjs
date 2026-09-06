// End-to-end terminal check. Not part of `npm test`: it needs a running
// server, a headless Chromium and tmux, and it creates a throwaway tmux
// session named cctest-term on the default tmux server (killed at the end).
//
//   npm i --no-save playwright && npx playwright install chromium
//   CC_SMOKE_URL=http://127.0.0.1:7701 node test/browser/terminal.cjs
//
// Checks: the terminal tab attaches, the resize messages sent on connect are
// sane (a 1-row resize would shrink the shared tmux window for every attached
// client), tmux follows the size, typing reaches the pane and the output
// renders, killing tmux yields the error state, and Retry reconnects.
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.CC_SMOKE_URL || 'http://127.0.0.1:7701';
const TMUX = 'cctest-term';
const SID = 'smoke-term-1';
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const post = (url, body) => fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

(async () => {
  try { tmux('kill-session', '-t', `=${TMUX}:`); } catch {}
  tmux('new-session', '-d', '-s', TMUX, '-x', '100', '-y', '30');
  const dir = path.join(os.tmpdir(), 'cc-smoke');
  fs.mkdirSync(dir, { recursive: true });
  const fixture = path.join(dir, 'terminal.jsonl');
  fs.writeFileSync(fixture, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello terminal' }, timestamp: new Date().toISOString(), uuid: 'u0' }) + '\n');
  await post('/api/hooks', { event: 'SessionStart', session_id: SID, cwd: path.join(os.tmpdir(), 'cc-smoke-cwd'), transcript_path: fixture, tmux_session: TMUX, model: 'claude-sonnet-4-6' });
  await fetch(BASE + '/api/sessions/' + SID, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Terminal probe', project: 'Smoke Project' }) });
  const s = await (await fetch(BASE + '/api/sessions/' + SID)).json();
  check('session linked to tmux', s.tmux_target === TMUX && s.status !== 'stopped', `tmux_target=${s.tmux_target} status=${s.status}`);

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.addInitScript(() => {
    window.__wsSends = [];
    const orig = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) { try { const m = JSON.parse(data); if (m.type === 'resize') window.__wsSends.push(m); } catch {} return orig.call(this, data); };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.locator('button.card-label', { hasText: 'Terminal probe' }).first().click();
  await page.waitForSelector('.session-detail');
  await page.locator('[role="tab"]', { hasText: 'Terminal' }).click();
  await page.waitForSelector('.terminal-history-btn', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(800);
  const resizes = await page.evaluate(() => window.__wsSends);
  console.log('resize messages:', JSON.stringify(resizes));
  check('terminal connected (History button shown)', (await page.locator('.terminal-history-btn').count()) === 1);
  check('at least one resize sent', resizes.length >= 1);
  check('no degenerate resize (rows < 5)', resizes.every(m => m.rows >= 5), JSON.stringify(resizes));
  const winSize = tmux('display', '-p', '-t', `=${TMUX}:`, '#{window_width}x#{window_height}').trim();
  const last = resizes[resizes.length - 1];
  // tmux keeps one row for its status line: window height = client rows - 1
  check('tmux window follows the last resize', !!last && (winSize === `${last.cols}x${last.rows}` || winSize === `${last.cols}x${last.rows - 1}`), `window=${winSize} last=${last && last.cols + 'x' + last.rows}`);

  const live = page.locator('.terminal-container:not(.terminal-scrollback)');
  await live.click();
  await page.keyboard.type('echo smoke-typed-ok');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(700);
  check('typed command reached the tmux pane', tmux('capture-pane', '-p', '-t', `=${TMUX}:`).includes('smoke-typed-ok'));
  const termText = await page.evaluate(() => document.querySelector('.terminal-container .xterm')?.textContent || '');
  check('pane output rendered in xterm', termText.includes('smoke-typed-ok'));

  // Kill tmux -> error state with Retry; recreate -> Retry reconnects
  tmux('kill-session', '-t', `=${TMUX}:`);
  let sawError = false;
  for (let i = 0; i < 40 && !sawError; i++) { await page.waitForTimeout(500); sawError = (await page.locator('.terminal-error').count()) === 1; }
  check('error state after tmux dies', sawError, sawError ? await page.locator('.terminal-error').textContent() : 'no .terminal-error');
  tmux('new-session', '-d', '-s', TMUX, '-x', '100', '-y', '30');
  await page.locator('.terminal-error button', { hasText: 'Retry' }).click();
  let reconnected = false;
  for (let i = 0; i < 30 && !reconnected; i++) { await page.waitForTimeout(500); reconnected = (await page.locator('.terminal-history-btn').count()) === 1; }
  check('Retry reconnects after tmux is back', reconnected);
  if (reconnected) {
    await live.click();
    await page.keyboard.type('echo after-retry-ok');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(700);
    check('typing works after retry', tmux('capture-pane', '-p', '-t', `=${TMUX}:`).includes('after-retry-ok'));
  }
  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  try { tmux('kill-session', '-t', `=${TMUX}:`); } catch {}
  await post('/api/hooks', { event: 'SessionEnd', session_id: SID });
  console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch(e => { console.error('TERMINAL PROBE CRASH', e); try { tmux('kill-session', '-t', `=${TMUX}:`); } catch {} process.exit(2); });
