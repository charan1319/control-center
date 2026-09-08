// Browser smoke test for the dashboard. Not part of `npm test`: it needs a
// running server and a headless Chromium.
//
//   npm i --no-save playwright @axe-core/playwright && npx playwright install chromium
//   CC_SMOKE_URL=http://127.0.0.1:7701 node test/browser/smoke.cjs
//
// Seeds a session with a synthetic transcript through the hook endpoint, then
// checks: no console/page errors, text renders unescaped, chat entries render,
// scroll-up pagination loads the whole history without duplicates and releases
// its spinner, jump-to-latest, live streaming keeps following, Escape closes
// one layer at a time, dialog focus trap and focus restore, labelled fields,
// axe (no critical/serious violations) on the main views, and the phone layout.
// Screenshots land in <tmpdir>/cc-smoke/.
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.CC_SMOKE_URL || 'http://127.0.0.1:7701';
const OUT = path.join(os.tmpdir(), 'cc-smoke');
fs.mkdirSync(OUT, { recursive: true });
// Fresh transcript per run (the live-append check adds a line, which would
// otherwise change what the next run sees), re-bound via SessionStart.
const FIXTURE = path.join(OUT, `transcript-${Date.now()}.jsonl`);
const SESSION_ID = 'smoke-session-1';

function writeFixture() {
  const lines = []; let t = Date.now() - 3600e3;
  for (let i = 0; i < 180; i++) {
    t += 7000; const ts = new Date(t).toISOString();
    if (i % 3 === 0) lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Question number ' + i + ': please summarize the module & explain <the> "parser"' }, timestamp: ts, uuid: 'u' + i }));
    else if (i % 3 === 1) lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu' + i, name: 'Bash', input: { command: 'grep -n "foo" src/ > out.txt && echo done' } }], stop_reason: 'tool_use' }, timestamp: ts, uuid: 'a' + i }));
    else lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer ' + i + ': the **parser** handles `a && b` and reports errors.' }], stop_reason: 'end_turn' }, timestamp: ts, uuid: 'a' + i }));
  }
  fs.writeFileSync(FIXTURE, lines.join('\n') + '\n');
}

async function seedSession() {
  writeFixture();
  const r = await fetch(BASE + '/api/hooks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'SessionStart', session_id: SESSION_ID, cwd: path.join(os.tmpdir(), 'cc-smoke-cwd'), transcript_path: FIXTURE, tmux_session: 'cctest-none', model: 'claude-sonnet-4-6' }) });
  if (r.status !== 204 && !r.ok) throw new Error('seed failed: ' + r.status);
  await fetch(BASE + '/api/sessions/' + SESSION_ID, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Smoke & <test> session', project: 'Smoke Project' }) });
}

let AxeBuilder = null;
try { AxeBuilder = require('@axe-core/playwright').default; } catch {}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const atBottom = (page) => page.evaluate(() => { const el = document.querySelector('.transcript-view'); return el.scrollTop + el.clientHeight >= el.scrollHeight - 5; });
const scrollTo = (page, top) => page.evaluate((t) => { document.querySelector('.transcript-view').scrollTop = t; }, top);

(async () => {
  await seedSession();
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForSelector('.session-card', { timeout: 10000 });
  await page.screenshot({ path: path.join(OUT, '01-dashboard.png') });

  const labelText = await page.locator('button.card-label').first().textContent();
  check('card label not double-escaped', labelText.includes('Smoke & <test>'), labelText);

  await page.locator('button.card-label').first().focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.session-detail', { timeout: 5000 });
  check('Enter on card label opens the panel', await page.locator('.session-detail').count() === 1);

  await page.waitForSelector('.transcript-view .tx-entry', { timeout: 10000 });
  const initialCount = await page.locator('.transcript-view .tx-entry').count();
  check('chat entries rendered', initialCount > 20, `${initialCount} entries`);
  const assistantHtml = await page.locator('.tx-assistant').last().innerHTML();
  check('assistant markdown: inline code + bold rendered', /<code class="tx-inline-code">a &amp;&amp; b<\/code>/.test(assistantHtml) && /<strong>parser<\/strong>/.test(assistantHtml), assistantHtml.slice(0, 120));
  const toolSummary = await page.locator('.tx-tool-summary').first().textContent();
  check('tool summary not double-escaped', toolSummary.includes('"foo"') && toolSummary.includes('>'), toolSummary);
  await page.screenshot({ path: path.join(OUT, '02-chat.png') });
  // A flex column gives an item with overflow:hidden a zero minimum size, so a
  // collapsed tool entry could be squashed to its borders — a bare line in the chat.
  const squashed = await page.evaluate(() => {
    const es = [...document.querySelectorAll('.transcript-view .tx-entry')];
    return { total: es.length, flat: es.filter(e => e.getBoundingClientRect().height < 6).length };
  });
  check('no entry is squashed to a bare line', squashed.flat === 0, `${squashed.flat} of ${squashed.total} flattened`);

  check('chat starts scrolled to the bottom', await atBottom(page));

  // Scroll-up pagination
  await scrollTo(page, 0);
  await page.waitForTimeout(1500);
  const afterCount = await page.locator('.transcript-view .tx-entry').count();
  check('scroll-up loads older entries', afterCount > initialCount, `${initialCount} -> ${afterCount}`);
  for (let i = 0; i < 6; i++) { await scrollTo(page, 0); await page.waitForTimeout(800); }
  const spinnerAtEnd = await page.locator('.transcript-top-loader').count();
  check('spinner released at end of history', spinnerAtEnd === 0, `spinner elements: ${spinnerAtEnd}`);
  const allTexts = await page.locator('.transcript-view .tx-user').allTextContents();
  check('full history without duplicates', allTexts.length === new Set(allTexts).size && allTexts.length === 60, `${allTexts.length} user entries`);

  // Jump to latest
  await scrollTo(page, 100);
  await page.waitForTimeout(300);
  const jump = page.locator('.transcript-jump');
  check('jump button visible when scrolled up', await jump.count() === 1);
  if (await jump.count()) {
    check('jump button floats (absolute)', (await jump.evaluate(el => getComputedStyle(el).position)) === 'absolute');
    await jump.click();
    let bottomAgain = false; // smooth scroll takes ~1s for a long transcript
    for (let i = 0; i < 30 && !bottomAgain; i++) { await page.waitForTimeout(100); bottomAgain = await atBottom(page); }
    check('jump to latest reaches the bottom and hides the button', bottomAgain && (await jump.count()) === 0);
  }

  // Live append keeps following
  fs.appendFileSync(FIXTURE, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'LIVE APPEND marker ' + Date.now() }], stop_reason: 'end_turn' }, timestamp: new Date().toISOString(), uuid: 'live1' }) + '\n');
  await page.waitForTimeout(2500);
  const liveVisible = await page.locator('.tx-assistant', { hasText: 'LIVE APPEND marker' }).count();
  const followed = await atBottom(page);
  check('live entry streamed in and view followed', liveVisible === 1 && followed, `visible=${liveVisible} followed=${followed}`);

  // Escape layering + dialog focus management
  await page.locator('.session-card .btn-edit').first().click();
  await page.waitForSelector('[role="dialog"]', { timeout: 3000 });
  check('edit dialog takes focus', await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')));
  for (let i = 0; i < 12; i++) await page.keyboard.press('Tab');
  check('Tab stays inside the dialog', await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('Escape closes the modal only', (await page.locator('[role="dialog"]').count()) === 0 && (await page.locator('.session-detail').count()) === 1);
  const focusBack = await page.evaluate(() => document.activeElement?.className || '');
  check('focus returns to the Edit button', /btn-edit/.test(focusBack), focusBack);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('second Escape closes the panel', (await page.locator('.session-detail').count()) === 0);

  await page.locator('.btn-new-session').click();
  await page.waitForSelector('[role="dialog"]');
  check('New Session fields have associated labels', (await page.locator('label[for="ns-label"]').count()) === 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('Escape closes New Session', (await page.locator('[role="dialog"]').count()) === 0);

  // axe across the main views (after fade-ins: mid-animation colours are blended)
  if (AxeBuilder) {
    const scan = async (label) => {
      const r = await new AxeBuilder({ page }).analyze();
      console.log(`axe ${label}: ${r.violations.length} violation rules`);
      for (const v of r.violations) console.log(`  - [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} nodes) e.g. ${v.nodes[0]?.target?.[0]}`);
      return r.violations;
    };
    const all = [];
    all.push(...await scan('dashboard'));
    await page.locator('button.card-label').first().click();
    await page.waitForSelector('.transcript-view .tx-entry');
    all.push(...await scan('session detail'));
    await page.keyboard.press('Escape');
    await page.locator('.btn-new-session').click();
    await page.waitForSelector('[role="dialog"]');
    await page.waitForTimeout(600);
    all.push(...await scan('new session modal'));
    await page.keyboard.press('Escape');
    for (const [sel, label] of [['.btn-history', 'history view'], ['.btn-usage', 'cost view'], ['.btn-pulse', 'pulse panel']]) {
      const btn = page.locator(sel);
      if (!(await btn.count())) continue;
      await btn.first().click(); await page.waitForTimeout(800);
      all.push(...await scan(label));
      await page.screenshot({ path: path.join(OUT, `05-${label.replace(/ /g, '-')}.png`) });
      await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    }
    check('axe: no critical/serious violations', !all.some(v => v.impact === 'critical' || v.impact === 'serious'));
    await page.goto(BASE + '/', { waitUntil: 'networkidle' });
    await page.waitForSelector('.session-card');
  } else {
    console.log('axe not installed; skipping accessibility scan');
  }

  // Phone layout
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '03-mobile.png') });
  await page.locator('button.card-label').first().click();
  await page.waitForSelector('.transcript-view .tx-entry');
  await page.waitForTimeout(300);
  check('no horizontal page overflow on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  const inputFont = await page.locator('.input-bar-textarea').evaluate(el => getComputedStyle(el).fontSize);
  check('input is 16px on phones (no iOS zoom)', inputFont === '16px', inputFont);
  await page.screenshot({ path: path.join(OUT, '04-mobile-chat.png') });

  check('no console or page errors', consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' | '));
  await browser.close();
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed; screenshots in ${OUT}`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('SMOKE CRASH', e); process.exit(2); });
