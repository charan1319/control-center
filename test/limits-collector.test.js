import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  LimitReadingStore,
  LimitsCollector,
  claudeProbeArgs,
  labelForWindow,
  paceFor,
  parseAgyUsage,
  parseClaudeRateLimitEvent,
  parseCodexAppServerResult,
  parseStatuslineRateLimits,
  readAgyUsage,
  readCodexAppServer,
  readingsFromPlanLimits,
  registerLimitCollectorRoutes,
  runClaudeProbe,
} from '../limits-collector.js';

// None of this has been run against a signed-in account. The payloads below are
// made up from the shapes the CLIs document (Claude Code's status line input
// and `rate_limit_event`; Codex's `account/rateLimits/read`) or, for
// Antigravity's `agy usage --json`, whose JSON is not documented, from the
// shape third-party tools read. The "CLIs" the runners talk to are small
// scripts written into a temp folder.

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

const T0 = Date.parse('2026-12-19T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const MIN = 60_000;

function memoryStore(clock) {
  const database = new Database(':memory:');
  cleanups.push(() => database.close());
  return new LimitReadingStore(database, { now: () => clock.ms });
}

function collectorWith(overrides = {}) {
  const clock = { ms: T0 };
  const store = memoryStore(clock);
  const calls = { codex: 0, claude: [], gemini: [] };
  const collector = new LimitsCollector({
    store,
    now: () => clock.ms,
    settings: overrides.settings || {},
    readCodexAppServerImpl: async () => { calls.codex += 1; return (overrides.codexAnswer || (() => ({ ok: false, error: 'not set' })))(); },
    readCodexRolloutImpl: overrides.rollout || null,
    runClaudeProbeImpl: async options => { calls.claude.push(options); return (overrides.claudeAnswer || (() => ({ ok: false, readings: [], error: 'not set' })))(options); },
    readAgyUsageImpl: async options => { calls.gemini.push(options); return (overrides.agyAnswer || (() => ({ ok: false, error: 'not set' })))(options); },
  });
  return { clock, store, collector, calls };
}

function statusline(session, five, seven, marks = {}) {
  return {
    session_id: session,
    version: '2.1.340',
    rate_limits: {
      five_hour: five === null ? null : { used_percentage: five, resets_at: (T0 + 3 * 3_600_000) / 1000 },
      seven_day: seven === null ? null : { used_percentage: seven, resets_at: (T0 + 4 * 86_400_000) / 1000 },
    },
    fingerprint: { api_ms: 1000, requests: 3, input: 2000, output: 100, ...marks },
  };
}

describe('parseStatuslineRateLimits', () => {
  it('reads both windows from the documented status line input', () => {
    const out = parseStatuslineRateLimits({
      five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
      seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
      spend_limit: { used_percentage: 62.8, resets_at: 1740787200 },
    });
    assert.deepEqual(out.map(item => [item.provider, item.key, item.percent, item.windowMinutes]), [
      ['claude', 'five_hour', 23.5, 300],
      ['claude', 'seven_day', 41.2, 10080],
    ]);
    assert.equal(out[0].resetsAt, new Date(1738425600 * 1000).toISOString());
  });

  it('takes whichever window is there, since either may be absent', () => {
    assert.deepEqual(parseStatuslineRateLimits({ seven_day: { used_percentage: 9, resets_at: 1738857600 } }).map(item => item.key), ['seven_day']);
    assert.deepEqual(parseStatuslineRateLimits({ five_hour: null }), []);
    assert.deepEqual(parseStatuslineRateLimits(null), []);
    assert.deepEqual(parseStatuslineRateLimits({ five_hour: { used_percentage: 'lots' } }), []);
  });
});

describe('parseClaudeRateLimitEvent', () => {
  it('reads every window a recent CLI attaches', () => {
    const out = parseClaudeRateLimitEvent({
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: 1766150000,
      unifiedWindows: {
        five_hour: { utilization: 0.37, resetsAt: 1766150000 },
        seven_day: { utilization: 0.932, resetsAt: 1766500000 },
      },
    });
    assert.deepEqual(out.map(item => [item.key, item.percent]), [['five_hour', 37], ['seven_day', 93.2]]);
    assert.equal(out[1].resetsAt, new Date(1766500000 * 1000).toISOString());
  });

  it('falls back to the one window the documented fields describe', () => {
    const out = parseClaudeRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.86, resetsAt: 1766500000 });
    assert.deepEqual(out.map(item => [item.key, item.percent]), [['seven_day', 86]]);
  });

  it('treats a rejection as a spent window, the one case that needs no number', () => {
    const out = parseClaudeRateLimitEvent({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1766150000 });
    assert.deepEqual(out.map(item => [item.key, item.percent]), [['five_hour', 100]]);
  });

  it('invents nothing when an allowed event carries no utilization', () => {
    assert.deepEqual(parseClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1766150000 }), []);
    assert.deepEqual(parseClaudeRateLimitEvent({ status: 'allowed' }), []);
    assert.deepEqual(parseClaudeRateLimitEvent(null), []);
  });

  it('does not report paid overage as a plan window', () => {
    assert.deepEqual(parseClaudeRateLimitEvent({ status: 'rejected', rateLimitType: 'overage', resetsAt: 1766150000 }), []);
  });
});

describe('parseCodexAppServerResult', () => {
  it('reads the documented single-snapshot answer', () => {
    const out = parseCodexAppServerResult({
      rateLimits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1766150000 },
        secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1766500000 },
        planType: 'plus',
      },
    });
    assert.deepEqual(out.readings.map(item => [item.provider, item.key, item.percent, item.windowMinutes]), [
      ['codex', 'five_hour', 25, 300],
      ['codex', 'seven_day', 61, 10080],
    ]);
    assert.equal(out.plan, 'plus');
    assert.equal(out.resetCredits, null);
  });

  it('names a window by its length, not its slot', () => {
    // A weekly-only plan reports the weekly window as primary.
    const out = parseCodexAppServerResult({ rateLimits: { primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1766500000 }, secondary: null } });
    assert.deepEqual(out.readings.map(item => item.key), ['seven_day']);
  });

  it('keeps a second limit group apart from the account-wide one', () => {
    const out = parseCodexAppServerResult({
      rateLimits: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1766150000 } },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1766150000 } },
        codex_spark: { limitId: 'codex_spark', limitName: 'Spark', primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1766150000 } },
      },
    });
    assert.deepEqual(out.readings.map(item => [item.key, item.percent, item.scope]), [
      ['five_hour', 25, null],
      ['five_hour:Spark', 3, 'Spark'],
    ]);
  });

  it('counts banked resets in the forms seen so far, and says nothing otherwise', () => {
    const base = { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1766150000 } } };
    assert.deepEqual(parseCodexAppServerResult({ ...base, rateLimitResetCredits: { availableCount: 2 } }).resetCredits,
      { available: 2, nextExpiresAt: null });
    assert.deepEqual(parseCodexAppServerResult({
      ...base,
      rateLimitResetCredits: { credits: [
        { id: 'a', status: 'available', expiresAt: '2027-01-10T00:00:00Z' },
        { id: 'b', status: 'consumed', expiresAt: '2026-12-25T00:00:00Z' },
        { id: 'c', status: 'available', expiresAt: 1767000000 },
      ] },
    }).resetCredits, { available: 2, nextExpiresAt: new Date(1767000000 * 1000).toISOString() });
    assert.equal(parseCodexAppServerResult({ ...base, rateLimitResetCredits: 'two' }).resetCredits, null);
  });

  it('returns nothing rather than guessing at an unrecognisable answer', () => {
    assert.deepEqual(parseCodexAppServerResult(null).readings, []);
    assert.deepEqual(parseCodexAppServerResult({ rateLimits: { primary: { windowDurationMins: 300 } } }).readings, []);
  });
});

// `agy usage --json` as a Google AI Pro account would print it: the shared
// Gemini quota with both windows, and the third-party models' own quota.
function agyUsage({ weeklyLeft = 0.88, fiveHourLeft = 0.78, groups } = {}) {
  return {
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-23T05:43:25Z',
    command: {
      name: 'usage',
      data: {
        description: 'Model quota for your account.',
        groups: groups || [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: weeklyLeft, reset_time: iso(T0 + 4 * 86_400_000) },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: fiveHourLeft, reset_time: iso(T0 + 134 * MIN) },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.42, reset_time: iso(T0 + 245 * MIN) },
            ],
          },
        ],
      },
    },
  };
}

describe('parseAgyUsage', () => {
  const rows = parsed => parsed.readings.map(item => [item.key, item.percent, item.windowMinutes, item.scope]);

  it('turns what is left into what is used, for both Gemini windows', () => {
    const parsed = parseAgyUsage(agyUsage(), { now: T0 });
    assert.equal(parsed.error, null);
    assert.deepEqual(rows(parsed).slice(0, 2), [
      ['seven_day', 12, 10080, null],
      ['five_hour', 22, 300, null],
    ]);
    assert.ok(parsed.readings.every(item => item.provider === 'gemini'));
    assert.equal(parsed.readings[0].resetsAt, iso(T0 + 4 * 86_400_000));
  });

  it('keeps another model group apart from the shared Gemini quota', () => {
    const parsed = parseAgyUsage(agyUsage(), { now: T0 });
    assert.deepEqual(rows(parsed).slice(2), [
      ['seven_day:Claude and GPT', 0, 10080, 'Claude and GPT'],
      ['five_hour:Claude and GPT', 58, 300, 'Claude and GPT'],
    ]);
  });

  it('shows no reset for a window that has not started, rather than 1970', () => {
    const parsed = parseAgyUsage(agyUsage(), { now: T0 });
    assert.equal(parsed.readings[2].resetsAt, null);
    const past = parseAgyUsage(agyUsage({ groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: iso(T0 - MIN) },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5 },
    ] }] }), { now: T0 });
    assert.deepEqual(past.readings.map(item => item.resetsAt), [null, null]);
  });

  it('reads a weekly-only account, as the Free and AI Plus plans are', () => {
    const parsed = parseAgyUsage(agyUsage({ groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9891999959945679, reset_time: iso(T0 + 6 * 86_400_000) },
    ] }] }), { now: T0 });
    assert.deepEqual(rows(parsed), [['seven_day', 1.1, 10080, null]]);
  });

  it('names a window by its id or label when `window` is missing', () => {
    const parsed = parseAgyUsage({ groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', remaining_fraction: 0.25 },
      { name: 'Five Hour Limit Remaining', remainingFraction: 0.5 },
    ] }] }, { now: T0 });
    assert.deepEqual(rows(parsed), [['seven_day', 75, 10080, null], ['five_hour', 50, 300, null]]);
  });

  it('leaves out a switched-off bucket and one without a number', () => {
    const parsed = parseAgyUsage(agyUsage({ groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: iso(T0 + 86_400_000) },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 1, disabled: true },
      { id: 'gemini-credits', name: 'Requests', remaining_amount: 40 },
    ] }] }), { now: T0 });
    assert.deepEqual(rows(parsed), [['seven_day', 100, 10080, null]]);
  });

  it('gives a model with a pool of its own a scope, never the shared windows', () => {
    const parsed = parseAgyUsage(agyUsage({ groups: [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.6 }] },
      { name: 'Gemini Argon', buckets: [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.1 }] },
    ] }), { now: T0 });
    assert.deepEqual(rows(parsed), [['seven_day', 40, 10080, null], ['seven_day:Gemini Argon', 90, 10080, 'Gemini Argon']]);
  });

  it('says why when agy has no numbers to give', () => {
    assert.match(parseAgyUsage({ status: 'ERROR', response: '', error: "authentication required. Run 'agy' to log in, then retry." }).error, /not signed in/);
    assert.match(parseAgyUsage({ status: 'SUCCESS', response: '/usage is not available with a Gemini API key', command: { data: { groups: [] } } }).error, /API key/);
    assert.match(parseAgyUsage({ status: 'SUCCESS', command: { data: { description: 'No account quota summary is available for this account.', groups: [] } } }).error, /No account quota summary/);
    assert.match(parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [] }] } } }).error, /without any quota number/);
    assert.match(parseAgyUsage('Gemini Models 88%').error, /other than a JSON object/);
    assert.deepEqual(parseAgyUsage(null).readings, []);
  });
});

describe('readingsFromPlanLimits', () => {
  it('maps the header reader\'s Claude windows onto the same keys', () => {
    const out = readingsFromPlanLimits('claude', { limits: [
      { kind: 'session', group: 'session', label: 'session', percent: 22, resetsAt: '2026-12-19T15:00:00Z', scope: null },
      { kind: 'weekly_all', group: 'weekly', label: 'weekly', percent: 23, resetsAt: '2026-12-23T12:00:00Z', scope: null },
      { kind: 'weekly_scoped', group: 'weekly', label: 'weekly · Fable', percent: 18, resetsAt: '2026-12-23T12:00:00Z', scope: 'Fable' },
    ] });
    assert.deepEqual(out.map(item => [item.key, item.percent, item.windowMinutes]), [
      ['five_hour', 22, 300],
      ['seven_day', 23, 10080],
      ['seven_day:Fable', 18, 10080],
    ]);
    assert.equal(labelForWindow(out[2].key, out[2].windowMinutes, out[2].scope), 'Weekly · Fable');
  });

  it('maps the Codex rollout windows by their length', () => {
    const out = readingsFromPlanLimits('codex', { limits: [
      { kind: 'primary', group: 'weekly', label: 'weekly', percent: 100, resetsAt: '2026-12-23T12:00:00Z', scope: null },
      { kind: 'secondary', group: 'session', label: '5h', percent: 24, resetsAt: '2026-12-19T15:00:00Z', scope: null },
    ] });
    assert.deepEqual(out.map(item => [item.key, item.percent]), [['seven_day', 100], ['five_hour', 24]]);
  });
});

describe('paceFor', () => {
  it('projects where the window ends at the rate so far', () => {
    // 2.5 hours into a 5-hour window at 60%: on course for 120%.
    const pace = paceFor({ percent: 60, resetsAt: iso(T0 + 150 * MIN), windowMinutes: 300, measuredAt: iso(T0) });
    assert.deepEqual(pace, { elapsedPercent: 50, projectedPercent: 120 });
  });

  it('says nothing in the first minutes of a window or without a reset time', () => {
    assert.equal(paceFor({ percent: 4, resetsAt: iso(T0 + 295 * MIN), windowMinutes: 300, measuredAt: iso(T0) }), null);
    assert.equal(paceFor({ percent: 4, resetsAt: null, windowMinutes: 300, measuredAt: iso(T0) }), null);
    assert.equal(paceFor({ percent: 4, resetsAt: iso(T0 - MIN), windowMinutes: 300, measuredAt: iso(T0) }), null);
  });
});

describe('LimitReadingStore', () => {
  const sample = (percent, resetsAt = iso(T0 + 180 * MIN)) => [{ provider: 'claude', key: 'five_hour', percent, resetsAt, windowMinutes: 300, scope: null }];

  it('keeps one row for a run of identical readings and a new one when the number moves', () => {
    const clock = { ms: T0 };
    const store = memoryStore(clock);
    store.record(sample(40), { source: 'statusline' });
    clock.ms += 10 * MIN;
    store.record(sample(40), { source: 'statusline' });
    clock.ms += 10 * MIN;
    store.record(sample(42.5), { source: 'statusline' });

    const rows = store.history({ hours: 1 });
    assert.deepEqual(rows.map(row => [row.percent, row.first_at, row.last_at]), [
      [40, iso(T0), iso(T0 + 10 * MIN)],
      [42.5, iso(T0 + 20 * MIN), iso(T0 + 20 * MIN)],
    ]);
    const [latest] = store.latest('claude');
    assert.equal(latest.percent, 42.5);
    assert.equal(latest.source, 'statusline');
  });

  it('never lets an older reading pass for the newest, or store it twice', () => {
    const clock = { ms: T0 };
    const store = memoryStore(clock);
    store.record(sample(50), { source: 'app-server' });
    // A session file written half an hour ago, re-read on every check.
    for (let i = 0; i < 3; i += 1) store.record(sample(45), { source: 'rollout', measuredAt: iso(T0 - 30 * MIN) });
    assert.equal(store.latest('claude')[0].percent, 50);
    assert.equal(store.history({ hours: 2 }).length, 2);
  });

  it('starts a new row when the same number comes from another source', () => {
    const clock = { ms: T0 };
    const store = memoryStore(clock);
    store.record(sample(40), { source: 'statusline' });
    clock.ms += MIN;
    store.record(sample(40), { source: 'headless' });
    assert.deepEqual(store.history({ hours: 1 }).map(row => row.source), ['statusline', 'headless']);
  });

  it('drops a window nothing has reported for over a week from the latest view', () => {
    const clock = { ms: T0 };
    const store = memoryStore(clock);
    store.record(sample(40), { source: 'statusline' });
    clock.ms += 9 * 86_400_000;
    assert.deepEqual(store.latest('claude'), []);
  });

  it('prunes readings past the history window', () => {
    const clock = { ms: T0 };
    const store = memoryStore(clock);
    store.record(sample(40), { source: 'statusline' });
    clock.ms += 31 * 86_400_000;
    assert.equal(store.prune(), 1);
  });

  it('refuses a source it does not know and ignores readings with no number', () => {
    const store = memoryStore({ ms: T0 });
    assert.throws(() => store.record(sample(1), { source: 'guesswork' }), /unknown limit source/);
    assert.equal(store.record([{ provider: 'claude', key: 'five_hour', percent: null }], { source: 'statusline' }), 0);
    assert.equal(store.record([{ provider: 'other', key: 'five_hour', percent: 5 }], { source: 'statusline' }), 0);
  });

  it('keeps small state objects by key', () => {
    const store = memoryStore({ ms: T0 });
    assert.deepEqual(store.getState('claude.probe'), {});
    store.setState('claude.probe', { emptyRuns: 2 });
    assert.deepEqual(store.getState('claude.probe'), { emptyRuns: 2 });
  });
});

describe('LimitsCollector: Claude Code status line', () => {
  it('stores the first reading from a session', () => {
    const { collector, store } = collectorWith();
    assert.deepEqual(collector.recordStatusline(statusline('s1', 23.5, 41.2)), { recorded: 2, fresh: true });
    assert.deepEqual(store.latest('claude').map(row => [row.window_key, row.percent, row.source]).sort(), [
      ['five_hour', 23.5, 'statusline'],
      ['seven_day', 41.2, 'statusline'],
    ]);
  });

  it('does not count a redraw as a new reading', () => {
    // The status line also runs on a mode change or a refresh timer, repeating
    // the numbers of the session's last reply.
    const { collector, clock } = collectorWith();
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    clock.ms += 30 * MIN;
    assert.deepEqual(collector.recordStatusline(statusline('s1', 23.5, 41.2)), { recorded: 0, fresh: false });
    assert.equal(collector.snapshot().providers.claude.measuredAt, iso(T0));
  });

  it('moves the time on when the session has had another reply, even at the same numbers', () => {
    const { collector, clock } = collectorWith();
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    clock.ms += 30 * MIN;
    assert.equal(collector.recordStatusline(statusline('s1', 23.5, 41.2, { requests: 4, api_ms: 1900 })).fresh, true);
    assert.equal(collector.snapshot().providers.claude.measuredAt, iso(T0 + 30 * MIN));
  });

  it('does not take an idle session\'s old numbers as fresh after a restart', () => {
    const first = collectorWith();
    first.collector.recordStatusline(statusline('s1', 23.5, 41.2));
    // A new collector over the same store is what a server restart looks like.
    const restarted = new LimitsCollector({ store: first.store, now: () => T0 + 45 * MIN });
    assert.equal(restarted.recordStatusline(statusline('s1', 23.5, 41.2)).fresh, false);
    assert.equal(restarted.recordStatusline(statusline('s2', 26, 41.4)).fresh, true);
  });

  it('notes that the status line is installed even before it has limits to report', () => {
    const { collector } = collectorWith();
    assert.deepEqual(collector.recordStatusline({ session_id: 's1', version: '2.1.340', rate_limits: { five_hour: null, seven_day: null } }), { recorded: 0, fresh: false });
    const line = collector.snapshot().providers.claude.statusline;
    assert.equal(line.seenAt, iso(T0));
    assert.equal(line.reporting, false);
  });

  it('ignores a body that is not a status line report', () => {
    const { collector } = collectorWith();
    assert.deepEqual(collector.recordStatusline(null), { recorded: 0, fresh: false });
    assert.deepEqual(collector.recordStatusline({ rate_limits: 'none' }), { recorded: 0, fresh: false });
  });
});

describe('LimitsCollector: Codex check', () => {
  const answer = {
    ok: true,
    result: {
      rateLimits: {
        planType: 'pro',
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: (T0 + 200 * MIN) / 1000 },
        secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: (T0 + 5 * 86_400_000) / 1000 },
      },
      rateLimitResetCredits: { availableCount: 1 },
    },
  };

  it('stores what codex app-server reports, with the plan and banked resets', async () => {
    const { collector } = collectorWith({ codexAnswer: () => answer });
    assert.deepEqual(await collector.checkCodex(), { ok: true, via: 'app-server', readings: 2 });
    const codex = collector.snapshot().providers.codex;
    assert.deepEqual(codex.windows.map(window => [window.label, window.percent, window.source]), [
      ['5-hour', 12, 'app-server'],
      ['Weekly', 55, 'app-server'],
    ]);
    assert.equal(codex.plan, 'pro');
    assert.deepEqual(codex.resetCredits, { available: 1, nextExpiresAt: null });
    assert.equal(codex.check.error, null);
    assert.equal(codex.check.via, 'app-server');
  });

  it('falls back to the newest session file, at the file\'s own time', async () => {
    const { collector } = collectorWith({
      codexAnswer: () => ({ ok: false, error: 'codex was not found' }),
      rollout: async () => ({
        source: 'rollout',
        measuredAt: iso(T0 - 90 * MIN),
        limits: [{ kind: 'primary', group: 'session', label: '5h', percent: 31, resetsAt: iso(T0 + 60 * MIN), scope: null }],
        error: null,
      }),
    });
    const result = await collector.checkCodex();
    assert.equal(result.via, 'rollout');
    const codex = collector.snapshot().providers.codex;
    assert.equal(codex.windows[0].source, 'rollout');
    assert.equal(codex.measuredAt, iso(T0 - 90 * MIN), 'an old file must not look like a fresh reading');
    assert.equal(codex.stale, true);
    assert.match(codex.check.error, /not found/, 'why the live read failed stays visible');
  });

  it('skips app-server when it is turned off', async () => {
    const { collector, calls } = collectorWith({ settings: { codexAppServer: false }, codexAnswer: () => answer });
    const result = await collector.checkCodex();
    assert.equal(calls.codex, 0);
    assert.equal(result.ok, false);
  });

  it('reports plainly when neither source has anything', async () => {
    const { collector } = collectorWith({
      codexAnswer: () => ({ ok: false, error: 'Codex is not signed in with ChatGPT on this server (run `codex login` there)' }),
      rollout: async () => ({ source: null, limits: [], measuredAt: null, error: 'no rate-limit data in any recent rollout' }),
    });
    const result = await collector.checkCodex();
    assert.equal(result.ok, false);
    assert.match(collector.snapshot().providers.codex.check.error, /not signed in/);
    assert.deepEqual(collector.snapshot().providers.codex.windows, []);
  });
});

describe('LimitsCollector: Gemini check', () => {
  const on = { settings: { geminiUsage: true, agyBin: '/opt/agy' } };

  it('is off, and runs nothing, unless Antigravity is set up', async () => {
    const { collector, calls } = collectorWith({ agyAnswer: () => ({ ok: true, result: agyUsage() }) });
    const result = await collector.checkGemini();
    assert.equal(result.ok, false);
    assert.match(result.skipped, /CC_ANTIGRAVITY_ENABLED/);
    assert.equal(calls.gemini.length, 0);
    const gemini = collector.snapshot().providers.gemini;
    assert.deepEqual(gemini.windows, []);
    assert.equal(gemini.check.enabled, false);
    assert.equal(gemini.check.error, null);
    assert.equal(collector.snapshot().settings.geminiUsage, false);
  });

  it('stores what agy usage reports, from the configured CLI in the probe folder', async () => {
    const built = collectorWith({ ...on, agyAnswer: () => ({ ok: true, result: agyUsage() }) });
    built.collector.probeCwd = '/tmp/limits-probe';
    assert.deepEqual(await built.collector.checkGemini(), { ok: true, via: 'agy-usage', readings: 4 });
    assert.deepEqual(built.calls.gemini, [{ bin: '/opt/agy', cwd: '/tmp/limits-probe' }]);
    const gemini = built.collector.snapshot().providers.gemini;
    assert.deepEqual(gemini.windows.map(window => [window.label, window.percent, window.source, window.scope]), [
      ['5-hour', 22, 'agy-usage', null],
      ['5-hour · Claude and GPT', 58, 'agy-usage', 'Claude and GPT'],
      ['Weekly', 12, 'agy-usage', null],
      ['Weekly · Claude and GPT', 0, 'agy-usage', 'Claude and GPT'],
    ]);
    assert.equal(gemini.check.enabled, true);
    assert.equal(gemini.check.via, 'agy-usage');
    assert.equal(gemini.check.error, null);
    assert.equal(gemini.stale, false);
    assert.equal(gemini.plan, null);
    assert.deepEqual(built.collector.history({ hours: 24 }).providers.gemini.seven_day.map(point => point.percent), [12]);
  });

  it('keeps the last reading and says why when a later check fails', async () => {
    let answer = { ok: true, result: agyUsage() };
    const { collector, clock } = collectorWith({ ...on, agyAnswer: () => answer });
    await collector.checkGemini();
    clock.ms += 15 * MIN;
    answer = { ok: false, signedOut: true, error: 'Antigravity CLI is not signed in on this server (run `agy login` there)' };
    const result = await collector.checkGemini();
    assert.equal(result.ok, false);
    const gemini = collector.snapshot().providers.gemini;
    assert.match(gemini.check.error, /not signed in/);
    assert.equal(gemini.windows.length, 4, 'the earlier reading stays, with its own time');
    assert.equal(gemini.measuredAt, iso(T0));
    assert.equal(gemini.check.lastOkAt, iso(T0));
  });

  it('reports an answer with no numbers instead of storing anything', async () => {
    const { collector } = collectorWith({ ...on, agyAnswer: () => ({ ok: true, result: { status: 'SUCCESS', response: '/usage is not available with a Gemini API key', command: { data: { groups: [] } } } }) });
    const result = await collector.checkGemini();
    assert.equal(result.ok, false);
    assert.match(result.error, /API key/);
    assert.deepEqual(collector.snapshot().providers.gemini.windows, []);
  });

  it('runs with the other two on the timer, and shares one run between callers', async () => {
    const { collector, calls } = collectorWith({ ...on, agyAnswer: () => ({ ok: true, result: agyUsage() }) });
    const [a, b] = await Promise.all([collector.checkGemini(), collector.checkGemini()]);
    assert.deepEqual(a, b);
    assert.equal(calls.gemini.length, 1);
    const tick = await collector.tick();
    assert.equal(tick.gemini.ok, true);
    assert.equal(calls.gemini.length, 2);
  });
});

describe('LimitsCollector: Claude check', () => {
  const windows = (five, seven) => ({
    ok: true,
    status: 'allowed',
    version: '2.1.340',
    readings: [
      { provider: 'claude', key: 'five_hour', percent: five, resetsAt: iso(T0 + 4 * 3_600_000), windowMinutes: 300, scope: null },
      { provider: 'claude', key: 'seven_day', percent: seven, resetsAt: iso(T0 + 3 * 86_400_000), windowMinutes: 10080, scope: null },
    ],
  });

  it('runs a headless check when there is no reading at all', async () => {
    const { collector, calls } = collectorWith({ claudeAnswer: () => windows(8, 30) });
    assert.deepEqual(await collector.checkClaude(), { ok: true, readings: 2 });
    assert.equal(calls.claude.length, 1);
    assert.equal(calls.claude[0].model, 'haiku');
    assert.equal(calls.claude[0].lean, true);
    assert.deepEqual(collector.snapshot().providers.claude.windows.map(window => [window.key, window.percent, window.source]), [
      ['five_hour', 8, 'headless'],
      ['seven_day', 30, 'headless'],
    ]);
  });

  it('spends nothing while a recent reading exists', async () => {
    const { collector, calls, clock } = collectorWith({ claudeAnswer: () => windows(8, 30) });
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    clock.ms += 59 * MIN;
    const result = await collector.checkClaude();
    assert.match(result.skipped, /recent enough/);
    assert.equal(calls.claude.length, 0);
    clock.ms += 2 * MIN;
    await collector.checkClaude();
    assert.equal(calls.claude.length, 1, 'past the stale threshold the check runs');
  });

  it('never runs when headless checks are turned off, unless asked by hand', async () => {
    const { collector, calls } = collectorWith({ settings: { claudeProbe: false }, claudeAnswer: () => windows(8, 30) });
    assert.match((await collector.checkClaude()).skipped, /off/);
    assert.equal(calls.claude.length, 0);
    assert.equal((await collector.checkClaude({ force: true })).ok, true);
    assert.equal(calls.claude.length, 1);
  });

  it('retries without the optional flags when the CLI rejects them, and remembers', async () => {
    const { collector, calls, clock } = collectorWith({
      claudeAnswer: options => (options.lean ? { ok: false, flagError: true, readings: [], error: 'exited' } : windows(8, 30)),
    });
    assert.equal((await collector.checkClaude()).ok, true);
    assert.deepEqual(calls.claude.map(call => call.lean), [true, false]);
    clock.ms += 2 * 3_600_000;
    await collector.checkClaude();
    assert.deepEqual(calls.claude.map(call => call.lean), [true, false, false]);
  });

  it('backs off when headless runs keep returning no limits', async () => {
    // What an older CLI does: the request is spent and no number comes back.
    const { collector, calls, clock } = collectorWith({
      claudeAnswer: () => ({ ok: false, noEvent: true, readings: [], error: 'this Claude Code version printed no limits in a headless run' }),
    });
    await collector.checkClaude();
    clock.ms += 61 * MIN;
    await collector.checkClaude();
    assert.equal(calls.claude.length, 2);
    clock.ms += 61 * MIN;
    assert.match((await collector.checkClaude()).skipped, /no limits/);
    clock.ms += 5 * 3_600_000;
    await collector.checkClaude();
    assert.equal(calls.claude.length, 3, 'one more try after six hours');
    assert.match(collector.snapshot().providers.claude.check.error, /printed no limits/);
  });

  it('waits out a window that is already spent', async () => {
    const { collector, calls, clock, store } = collectorWith({ claudeAnswer: () => windows(8, 30) });
    store.record([{ provider: 'claude', key: 'five_hour', percent: 100, resetsAt: iso(T0 + 3 * 3_600_000), windowMinutes: 300, scope: null }], { source: 'statusline' });
    clock.ms += 2 * 3_600_000;
    assert.match((await collector.checkClaude()).skipped, /5-hour limit is reached/);
    assert.equal(calls.claude.length, 0);
    clock.ms += 61 * MIN;
    await collector.checkClaude();
    assert.equal(calls.claude.length, 1, 'once it has reset, the check runs again');
  });

  it('will not run twice in a minute even when asked by hand', async () => {
    const { collector, calls } = collectorWith({ claudeAnswer: () => windows(8, 30) });
    await collector.checkClaude({ force: true });
    assert.match((await collector.checkClaude({ force: true })).skipped, /less than a minute/);
    assert.equal(calls.claude.length, 1);
  });

  it('shares one run between callers that ask at the same time', async () => {
    const { collector, calls } = collectorWith({ claudeAnswer: () => windows(8, 30) });
    const [a, b] = await Promise.all([collector.checkClaude(), collector.checkClaude()]);
    assert.deepEqual(a, b);
    assert.equal(calls.claude.length, 1);
  });
});

describe('LimitsCollector: snapshot and history', () => {
  it('orders windows, marks the ones that have reset, and works out pace', () => {
    const { collector, clock, store } = collectorWith();
    store.record([
      { provider: 'claude', key: 'seven_day', percent: 93, resetsAt: iso(T0 + 37 * 3_600_000), windowMinutes: 10080, scope: null },
      { provider: 'claude', key: 'five_hour', percent: 60, resetsAt: iso(T0 + 150 * MIN), windowMinutes: 300, scope: null },
      { provider: 'claude', key: 'seven_day:Fable', percent: 4, resetsAt: iso(T0 + 37 * 3_600_000), windowMinutes: 10080, scope: 'Fable' },
    ], { source: 'statusline' });

    let claude = collector.snapshot().providers.claude;
    assert.deepEqual(claude.windows.map(window => window.label), ['5-hour', 'Weekly', 'Weekly · Fable']);
    assert.deepEqual(claude.windows[0].pace, { elapsedPercent: 50, projectedPercent: 120 });
    assert.equal(claude.windows[0].severity, 'normal');
    assert.equal(claude.windows[1].severity, 'warning');
    assert.equal(claude.stale, false);

    clock.ms += 3 * 3_600_000;
    claude = collector.snapshot().providers.claude;
    assert.equal(claude.windows[0].expired, true, 'the 5-hour window has reset since it was read');
    assert.equal(claude.windows[1].expired, false);
    assert.equal(claude.stale, true);
  });

  it('reports its settings and why no Claude check is due', () => {
    const { collector } = collectorWith({ settings: { checkMinutes: 30, claudeStaleMinutes: 120 } });
    collector.recordStatusline(statusline('s1', 1, 2));
    const snapshot = collector.snapshot();
    assert.deepEqual(snapshot.settings, { checkMinutes: 30, claudeProbe: true, claudeStaleMinutes: 120, codexAppServer: true, geminiUsage: false });
    assert.match(snapshot.providers.claude.check.waiting, /recent enough/);
    assert.equal(snapshot.generatedAt, iso(T0));
  });

  it('turns stored runs into points for a chart', () => {
    const { collector, clock } = collectorWith();
    collector.recordStatusline(statusline('s1', 10, 40));
    clock.ms += 20 * MIN;
    collector.recordStatusline(statusline('s1', 10, 40, { requests: 4 }));
    clock.ms += 20 * MIN;
    collector.recordStatusline(statusline('s1', 15, 41, { requests: 5 }));
    const { providers } = collector.history({ hours: 24 });
    assert.deepEqual(providers.claude.five_hour.map(point => [point.t, point.percent]), [
      [iso(T0), 10],
      [iso(T0 + 20 * MIN), 10],
      [iso(T0 + 40 * MIN), 15],
    ]);
    assert.deepEqual(providers.codex, {});
  });

  it('falls back to safe settings when given nonsense', () => {
    const { collector } = collectorWith({ settings: { checkMinutes: -5, claudeStaleMinutes: 1, claudeProbeModel: 'haiku; rm -rf /' } });
    assert.equal(collector.settings.checkMinutes, 15);
    assert.equal(collector.settings.claudeStaleMinutes, 60);
    assert.equal(collector.settings.claudeProbeModel, 'haiku');
  });

  it('does not start a timer when the interval is zero', () => {
    const { collector } = collectorWith({ settings: { checkMinutes: 0 } });
    assert.equal(collector.start(), false);
    const timed = collectorWith();
    assert.equal(timed.collector.start(), true);
    timed.collector.stop();
  });
});

describe('LimitsCollector: filling the header reader\'s gaps', () => {
  const none = { source: 'local', limits: [], local: null, error: 'disabled (CC_CLAUDE_LIMITS_API=false)' };

  it('leaves the reader alone when it has percentages of its own', () => {
    const { collector } = collectorWith();
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    const own = { source: 'api', limits: [{ kind: 'session', label: 'session', percent: 20 }], error: null };
    assert.equal(collector.planLimitsFallback('claude', own), own);
  });

  it('fills an empty gauge from the kept reading, in the labels the header uses', () => {
    const { collector, store } = collectorWith();
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    store.record([{ provider: 'claude', key: 'seven_day:Fable', percent: 4, resetsAt: iso(T0 + 86_400_000), windowMinutes: 10080, scope: 'Fable' }], { source: 'usage-endpoint' });
    const filled = collector.planLimitsFallback('claude', none);
    assert.equal(filled.source, 'kept');
    assert.equal(filled.error, null);
    assert.equal(filled.measuredAt, iso(T0));
    assert.deepEqual(filled.limits.map(limit => [limit.label, limit.percent, limit.group, limit.severity]), [
      ['session', 24, 'session', 'normal'],
      ['weekly', 41, 'weekly', 'normal'],
      ['weekly · Fable', 4, 'weekly', 'normal'],
    ]);

    store.record([{ provider: 'codex', key: 'five_hour', percent: 85, resetsAt: iso(T0 + 3_600_000), windowMinutes: 300, scope: null }], { source: 'app-server' });
    const codex = collector.planLimitsFallback('codex', { source: null, limits: [], error: 'no rate-limit data in any recent rollout' });
    assert.deepEqual(codex.limits.map(limit => [limit.label, limit.percent, limit.severity]), [['5h', 85, 'warning']]);
  });

  it('shows no gauge rather than an old number or a window that has reset', () => {
    const { collector, clock } = collectorWith();
    assert.equal(collector.planLimitsFallback('claude', none), none, 'nothing kept yet');
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    clock.ms += 2 * 3_600_000;
    assert.equal(collector.planLimitsFallback('claude', none), none, 'two hours old is past the stale threshold');
  });
});

// ─── the two runners, against stand-in CLIs ───

function fakeCli(name, source) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-limits-cli-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return { dir, path };
}

const APP_SERVER = `
const readline = require('node:readline');
const mode = process.env.FAKE_CODEX_MODE || 'ok';
if (process.argv[2] !== 'app-server') { console.error('unexpected args'); process.exit(2); }
if (mode === 'exit') process.exit(3);
const say = message => process.stdout.write(JSON.stringify(message) + '\\n');
let initialized = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (message.params.clientInfo.name !== 'control_center') process.exit(4);
    // A server may talk first, and may reuse small ids for its own requests.
    say({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
    say({ id: 2, method: 'some/serverRequest', params: {} });
    say({ id: message.id, result: { userAgent: 'fake' } });
  } else if (message.method === 'initialized') {
    initialized = true;
  } else if (message.method === 'account/rateLimits/read') {
    if (!initialized) { say({ id: message.id, error: { code: -32600, message: 'Not initialized' } }); return; }
    if (mode === 'silent') return;
    if (mode === 'signed-out') {
      say({ id: message.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } });
      return;
    }
    process.stdout.write('some log line that is not JSON\\n');
    say({ id: message.id, result: { rateLimits: {
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1766150000 },
      secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1766500000 },
    } } });
  }
});
`;

describe('readCodexAppServer', () => {
  function withMode(mode) {
    const previous = process.env.FAKE_CODEX_MODE;
    process.env.FAKE_CODEX_MODE = mode;
    cleanups.push(() => { if (previous === undefined) delete process.env.FAKE_CODEX_MODE; else process.env.FAKE_CODEX_MODE = previous; });
  }

  it('does the handshake and returns the rate limits', async () => {
    withMode('ok');
    const { path } = fakeCli('codex', APP_SERVER);
    const answer = await readCodexAppServer({ bin: path, timeoutMs: 10_000 });
    assert.equal(answer.ok, true);
    assert.deepEqual(parseCodexAppServerResult(answer.result).readings.map(item => [item.key, item.percent]), [
      ['five_hour', 25],
      ['seven_day', 61],
    ]);
  });

  it('says so when Codex is not signed in', async () => {
    withMode('signed-out');
    const { path } = fakeCli('codex', APP_SERVER);
    const answer = await readCodexAppServer({ bin: path, timeoutMs: 10_000 });
    assert.equal(answer.ok, false);
    assert.equal(answer.signedOut, true);
    assert.match(answer.error, /not signed in/);
  });

  it('gives up on a server that never answers', async () => {
    withMode('silent');
    const { path } = fakeCli('codex', APP_SERVER);
    const answer = await readCodexAppServer({ bin: path, timeoutMs: 400 });
    assert.equal(answer.ok, false);
    assert.match(answer.error, /did not answer in time/);
  });

  it('reports a CLI that exits or is not installed', async () => {
    withMode('exit');
    const { path, dir } = fakeCli('codex', APP_SERVER);
    assert.match((await readCodexAppServer({ bin: path, timeoutMs: 10_000 })).error, /exited \(3\)/);
    const missing = await readCodexAppServer({ bin: join(dir, 'no-such-codex'), timeoutMs: 10_000 });
    assert.equal(missing.ok, false);
    assert.equal(missing.missing, true);
    assert.match(missing.error, /CC_CODEX_BIN/);
  });
});

const CLAUDE_CLI = `
const mode = process.env.FAKE_CLAUDE_MODE || 'windows';
const args = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_ARGS) require('node:fs').writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify({ args, skip: process.env.CC_SKIP_REPORT, cwd: process.cwd() }));
if (mode === 'old-flags' && args.includes('--strict-mcp-config')) { console.error("error: unknown option '--strict-mcp-config'"); process.exit(1); }
const say = message => process.stdout.write(JSON.stringify(message) + '\\n');
let prompt = '';
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => {
  say({ type: 'system', subtype: 'init', model: 'claude-haiku', claude_code_version: '2.1.340', session_id: 's' });
  if (mode === 'signed-out') {
    say({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: 's' });
    process.exit(1);
  }
  if (mode !== 'no-event') {
    say({ type: 'rate_limit_event', rate_limit_info: mode === 'single'
      ? { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.88, resetsAt: 1766500000 }
      : { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1766150000, unifiedWindows: {
          five_hour: { utilization: 0.04, resetsAt: 1766150000 },
          seven_day: { utilization: 0.93, resetsAt: 1766500000 },
        } }, uuid: 'u', session_id: 's' });
  }
  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] }, session_id: 's' });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'OK', prompt_seen: prompt.trim(), session_id: 's' });
});
`;

describe('runClaudeProbe', () => {
  function withMode(mode) {
    const previous = process.env.FAKE_CLAUDE_MODE;
    process.env.FAKE_CLAUDE_MODE = mode;
    cleanups.push(() => { if (previous === undefined) delete process.env.FAKE_CLAUDE_MODE; else process.env.FAKE_CLAUDE_MODE = previous; });
  }

  it('asks for the smallest possible request', () => {
    const lean = claudeProbeArgs({ model: 'haiku' });
    assert.deepEqual(lean.slice(0, 5), ['-p', '--output-format', 'stream-json', '--verbose', '--model']);
    assert.ok(lean.includes('--no-session-persistence'));
    assert.equal(lean[lean.indexOf('--tools') + 1], '', 'no tools');
    assert.ok(lean.includes('--strict-mcp-config'));
    assert.ok(!lean.includes('--bare'), 'bare mode would not use the subscription sign-in');
    assert.ok(!claudeProbeArgs({ lean: false }).includes('--tools'));
  });

  it('reads both windows from a recent CLI, in its own folder, with the hooks told to stay quiet', async () => {
    withMode('windows');
    const { path, dir } = fakeCli('claude', CLAUDE_CLI);
    const argsFile = join(dir, 'args.json');
    process.env.FAKE_CLAUDE_ARGS = argsFile;
    cleanups.push(() => { delete process.env.FAKE_CLAUDE_ARGS; });
    const cwd = join(dir, 'probe', 'cwd');
    const answer = await runClaudeProbe({ bin: path, cwd, timeoutMs: 10_000 });
    assert.equal(answer.ok, true);
    assert.equal(answer.status, 'allowed');
    assert.equal(answer.version, '2.1.340');
    assert.deepEqual(answer.readings.map(item => [item.key, item.percent]), [['five_hour', 4], ['seven_day', 93]]);
    const { readFileSync, realpathSync } = await import('node:fs');
    const seen = JSON.parse(readFileSync(argsFile, 'utf8'));
    assert.equal(seen.skip, '1');
    assert.equal(realpathSync(seen.cwd), realpathSync(cwd));
  });

  it('takes the single window an older event describes', async () => {
    withMode('single');
    const { path } = fakeCli('claude', CLAUDE_CLI);
    const answer = await runClaudeProbe({ bin: path, timeoutMs: 10_000 });
    assert.deepEqual(answer.readings.map(item => [item.key, item.percent]), [['seven_day', 88]]);
  });

  it('flags a CLI that rejects the optional flags, so the caller can retry without them', async () => {
    withMode('old-flags');
    const { path } = fakeCli('claude', CLAUDE_CLI);
    const lean = await runClaudeProbe({ bin: path, timeoutMs: 10_000 });
    assert.equal(lean.ok, false);
    assert.equal(lean.flagError, true);
    const plain = await runClaudeProbe({ bin: path, lean: false, timeoutMs: 10_000 });
    assert.equal(plain.ok, true);
  });

  it('says so when the run prints no limits, or the CLI is signed out or missing', async () => {
    withMode('no-event');
    const { path, dir } = fakeCli('claude', CLAUDE_CLI);
    const none = await runClaudeProbe({ bin: path, timeoutMs: 10_000 });
    assert.equal(none.ok, false);
    assert.equal(none.noEvent, true);
    assert.match(none.error, /printed no limits/);

    process.env.FAKE_CLAUDE_MODE = 'signed-out';
    assert.match((await runClaudeProbe({ bin: path, timeoutMs: 10_000 })).error, /Not logged in/);

    const missing = await runClaudeProbe({ bin: join(dir, 'no-such-claude'), timeoutMs: 10_000 });
    assert.equal(missing.missing, true);
    assert.match(missing.error, /CC_CLAUDE_BIN/);
  });
});

const AGY_CLI = `
const mode = process.env.FAKE_AGY_MODE || 'ok';
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_ARGS) require('node:fs').writeFileSync(process.env.FAKE_AGY_ARGS, JSON.stringify({ args, skip: process.env.CC_SKIP_REPORT, cwd: process.cwd() }));
if (mode === 'old') { console.error('Error: unknown subcommand: usage'); process.exit(1); }
if (args[0] !== 'usage' || args[1] !== '--json') { console.error('unexpected args'); process.exit(2); }
if (mode === 'signed-out') { console.error("Error: authentication required. Run 'agy' to log in, then retry."); process.exit(1); }
if (mode === 'api-key') { console.error('/usage is not available with a Gemini API key'); process.exit(2); }
if (mode === 'crash') { console.error('panic: something else entirely'); process.exit(3); }
if (mode === 'silent') { setInterval(() => {}, 1000); }
else {
  const answer = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2099-01-01T00:00:00Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5 },
  ] }] } } };
  if (mode === 'pretty') process.stdout.write('A newer version of agy is available.\\n' + JSON.stringify(answer, null, 2) + '\\n');
  else process.stdout.write(JSON.stringify(answer) + '\\n');
}
`;

describe('readAgyUsage', () => {
  function withMode(mode) {
    const previous = process.env.FAKE_AGY_MODE;
    process.env.FAKE_AGY_MODE = mode;
    cleanups.push(() => { if (previous === undefined) delete process.env.FAKE_AGY_MODE; else process.env.FAKE_AGY_MODE = previous; });
  }
  const keys = answer => parseAgyUsage(answer.result, { now: T0 }).readings.map(item => [item.key, item.percent]);

  it('runs `agy usage --json` in its own folder, with the hooks told to stay quiet', async () => {
    withMode('ok');
    const { path, dir } = fakeCli('agy', AGY_CLI);
    const argsFile = join(dir, 'args.json');
    process.env.FAKE_AGY_ARGS = argsFile;
    cleanups.push(() => { delete process.env.FAKE_AGY_ARGS; });
    const cwd = join(dir, 'probe', 'cwd');
    const answer = await readAgyUsage({ bin: path, cwd, timeoutMs: 10_000 });
    assert.equal(answer.ok, true);
    assert.deepEqual(keys(answer), [['seven_day', 25], ['five_hour', 50]]);
    const { readFileSync, realpathSync } = await import('node:fs');
    const seen = JSON.parse(readFileSync(argsFile, 'utf8'));
    assert.deepEqual(seen.args, ['usage', '--json'], 'the quota command, never a prompt');
    assert.equal(seen.skip, '1');
    assert.equal(realpathSync(seen.cwd), realpathSync(cwd));
  });

  it('finds the answer when it is pretty-printed under a notice', async () => {
    withMode('pretty');
    const { path } = fakeCli('agy', AGY_CLI);
    const answer = await readAgyUsage({ bin: path, timeoutMs: 10_000 });
    assert.equal(answer.ok, true);
    assert.deepEqual(keys(answer), [['seven_day', 25], ['five_hour', 50]]);
  });

  it('says what to do when agy is signed out, on an API key, or too old', async () => {
    const { path } = fakeCli('agy', AGY_CLI);
    withMode('signed-out');
    const signedOut = await readAgyUsage({ bin: path, timeoutMs: 10_000 });
    assert.equal(signedOut.ok, false);
    assert.equal(signedOut.signedOut, true);
    assert.match(signedOut.error, /agy login/);

    process.env.FAKE_AGY_MODE = 'api-key';
    const apiKey = await readAgyUsage({ bin: path, timeoutMs: 10_000 });
    assert.equal(apiKey.apiKey, true);
    assert.match(apiKey.error, /no account quota/);

    process.env.FAKE_AGY_MODE = 'old';
    const old = await readAgyUsage({ bin: path, timeoutMs: 10_000 });
    assert.equal(old.unsupported, true);
    assert.match(old.error, /agy update/);
  });

  it('reports a CLI that fails some other way, never answers, or is not installed', async () => {
    const { path, dir } = fakeCli('agy', AGY_CLI);
    withMode('crash');
    assert.match((await readAgyUsage({ bin: path, timeoutMs: 10_000 })).error, /something else entirely/);

    process.env.FAKE_AGY_MODE = 'silent';
    const silent = await readAgyUsage({ bin: path, timeoutMs: 400 });
    assert.equal(silent.ok, false);
    assert.match(silent.error, /did not answer in time/);

    const missing = await readAgyUsage({ bin: join(dir, 'no-such-agy'), timeoutMs: 10_000 });
    assert.equal(missing.ok, false);
    assert.equal(missing.missing, true);
    assert.match(missing.error, /CC_ANTIGRAVITY_BIN/);
  });
});

// ─── routes ───

describe('limit routes', () => {
  async function app(overrides = {}) {
    const built = collectorWith(overrides);
    const fastify = Fastify({ logger: false });
    registerLimitCollectorRoutes(fastify, { collector: built.collector, rateLimited: overrides.rateLimited });
    await fastify.ready();
    cleanups.push(() => fastify.close());
    return { fastify, ...built };
  }

  it('accepts a status line report and serves it back in the snapshot', async () => {
    const { fastify } = await app();
    const posted = await fastify.inject({ method: 'POST', url: '/api/hooks/statusline', payload: statusline('s1', 23.5, 41.2) });
    assert.equal(posted.statusCode, 204);
    const snapshot = (await fastify.inject({ method: 'GET', url: '/api/limits/snapshot' })).json();
    assert.deepEqual(snapshot.providers.claude.windows.map(window => [window.key, window.percent]), [['five_hour', 23.5], ['seven_day', 41.2]]);
    assert.deepEqual(snapshot.providers.codex.windows, []);
    assert.deepEqual(snapshot.providers.gemini.windows, [], 'always there, so a reader can tell "not set up" from "missing"');
    assert.ok(!JSON.stringify(snapshot).includes('fingerprint'));
  });

  it('rejects a body that is not an object, and honours the rate limit', async () => {
    const { fastify } = await app();
    const bad = await fastify.inject({ method: 'POST', url: '/api/hooks/statusline', payload: [1, 2] });
    assert.equal(bad.statusCode, 400);
    const limited = await app({ rateLimited: () => true });
    const refused = await limited.fastify.inject({ method: 'POST', url: '/api/hooks/statusline', payload: statusline('s1', 1, 2) });
    assert.equal(refused.statusCode, 429);
  });

  it('serves history with a bounded range', async () => {
    const { fastify, collector } = await app();
    collector.recordStatusline(statusline('s1', 23.5, 41.2));
    const body = (await fastify.inject({ method: 'GET', url: '/api/limits/history?hours=48' })).json();
    assert.equal(body.hours, 48);
    assert.equal(body.providers.claude.five_hour.length, 1);
    assert.equal((await fastify.inject({ method: 'GET', url: '/api/limits/history?hours=999999' })).json().hours, 168);
  });

  it('checks on request, one provider or both', async () => {
    const { fastify, calls } = await app({
      codexAnswer: () => ({ ok: true, result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: (T0 + 60 * MIN) / 1000 } } } }),
      claudeAnswer: () => ({ ok: true, readings: [{ provider: 'claude', key: 'five_hour', percent: 9, resetsAt: iso(T0 + 60 * MIN), windowMinutes: 300, scope: null }] }),
    });
    const codexOnly = (await fastify.inject({ method: 'POST', url: '/api/limits/check', payload: { provider: 'codex' } })).json();
    assert.deepEqual(Object.keys(codexOnly.results), ['codex']);
    assert.equal(calls.claude.length, 0);
    assert.equal(codexOnly.snapshot.providers.codex.windows[0].percent, 5);

    const both = (await fastify.inject({ method: 'POST', url: '/api/limits/check' })).json();
    assert.equal(both.results.claude.ok, true);
    assert.equal(both.snapshot.providers.claude.windows[0].percent, 9);

    assert.match(both.results.gemini.skipped, /off/, 'asked with the others, and says it is not set up');

    const bad = await fastify.inject({ method: 'POST', url: '/api/limits/check', payload: { provider: 'copilot' } });
    assert.equal(bad.statusCode, 400);
  });

  it('checks Gemini on request where Antigravity is set up', async () => {
    const { fastify, calls } = await app({
      settings: { geminiUsage: true },
      agyAnswer: () => ({ ok: true, result: agyUsage() }),
    });
    const body = (await fastify.inject({ method: 'POST', url: '/api/limits/check', payload: { provider: 'gemini' } })).json();
    assert.deepEqual(Object.keys(body.results), ['gemini']);
    assert.equal(body.results.gemini.ok, true);
    assert.equal(calls.codex, 0);
    assert.equal(calls.claude.length, 0);
    assert.deepEqual(
      body.snapshot.providers.gemini.windows.filter(window => !window.scope).map(window => [window.key, window.percent]),
      [['five_hour', 22], ['seven_day', 12]],
    );
  });
});
