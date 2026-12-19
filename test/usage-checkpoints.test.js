import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  UsageCheckpointStore,
  registerUsageCheckpointRoutes,
  usageDelta,
} from '../usage-checkpoints.js';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

function usage(sessionId, total, overrides = {}) {
  return {
    session_id: sessionId,
    model: 'gpt-test',
    cli_type: 'codex',
    source: 'computed',
    priced: true,
    costUsd: total / 1000,
    pricing_key: 'rates-v1',
    tokens: {
      uncachedInput: total,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      total,
    },
    ...overrides,
  };
}

describe('usageDelta', () => {
  it('subtracts monotonic counters and treats a new session as a known zero baseline', () => {
    const result = usageDelta(
      [usage('existing', 100)],
      [usage('existing', 140), usage('new', 25)],
    );
    assert.equal(result.tokens, 65);
    assert.equal(result.costUsd, 0.065);
    assert.equal(result.partial, false);
    assert.deepEqual(result.rows.map(row => [row.session_id, row.tokens]), [['existing', 40], ['new', 25]]);
  });

  it('never subtracts a missing old row or a rewound counter', () => {
    const result = usageDelta(
      [usage('missing', 80), usage('rewound', 100), usage('sound', 10)],
      [usage('rewound', 90), usage('sound', 15)],
    );
    assert.equal(result.tokens, 5, 'the valid subtotal remains visible');
    assert.ok(Math.abs(result.costUsd - 0.005) < 1e-12);
    assert.equal(result.partial, true);
    assert.match(result.reason, /missing.*not subtracted/i);
    assert.match(result.reason, /moved backwards/i);
    assert.equal(result.rows.find(row => row.session_id === 'missing').tokens, null);
    assert.equal(result.rows.find(row => row.session_id === 'rewound').tokens, null);
  });

  it('keeps token deltas but invalidates cost after repricing or a model change', () => {
    const repriced = usageDelta(
      [usage('s', 100)],
      [usage('s', 120, { pricing_key: 'rates-v2', costUsd: 0.25 })],
    );
    assert.equal(repriced.tokens, 20);
    assert.equal(repriced.costUsd, null);
    assert.equal(repriced.partial, true);
    assert.match(repriced.reason, /Pricing changed/);

    const changedModel = usageDelta(
      [usage('s', 100)],
      [usage('s', 120, { model: 'gpt-other' })],
    );
    assert.equal(changedModel.tokens, 20);
    assert.equal(changedModel.costUsd, null);
    assert.match(changedModel.reason, /Model changed/);
  });

  it('does not compare ledger and computed scopes or fabricate unknown-source zeroes', () => {
    const scopeChanged = usageDelta(
      [usage('s', 100)],
      [usage('s', 140, { source: 'ledger' })],
    );
    assert.equal(scopeChanged.tokens, null);
    assert.equal(scopeChanged.costUsd, null);
    assert.match(scopeChanged.reason, /scope changed/);

    const unknown = usageDelta([], [usage('new', 0, { source: null })]);
    assert.equal(unknown.tokens, null);
    assert.equal(unknown.costUsd, null);
    assert.match(unknown.reason, /source is unknown/);
  });
});

describe('UsageCheckpointStore', () => {
  it('persists checkpoints across store and database restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-usage-checkpoint-'));
    const path = join(dir, 'control-center.sqlite');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    let database = new Database(path);
    let store = new UsageCheckpointStore(database, { now: () => Date.parse('2026-09-30T12:00:00Z') });
    const saved = store.capture('root', usage('root', 100), null);
    assert.equal(saved.ok, true);
    database.close();

    database = new Database(path);
    store = new UsageCheckpointStore(database);
    cleanups.push(() => database.close());
    assert.deepEqual(store.get('root'), saved.checkpoint);
  });

  it('uses captured_at as an optimistic compare token', () => {
    const database = new Database(':memory:');
    cleanups.push(() => database.close());
    let tick = Date.parse('2026-09-30T12:00:00Z');
    const store = new UsageCheckpointStore(database, { now: () => tick++ });
    const first = store.capture('root', usage('root', 10), null);
    const second = store.capture('root', usage('root', 20), first.checkpoint.captured_at);
    const stale = store.capture('root', usage('root', 30), first.checkpoint.captured_at);
    assert.equal(second.ok, true);
    assert.equal(stale.ok, false);
    assert.deepEqual(stale.checkpoint, second.checkpoint);
  });
});

describe('usage checkpoint routes', () => {
  async function fixture(getUsage) {
    const database = new Database(':memory:');
    const store = new UsageCheckpointStore(database, { now: (() => {
      let tick = Date.parse('2026-09-30T12:00:00Z');
      return () => tick++;
    })() });
    const app = Fastify();
    registerUsageCheckpointRoutes(app, {
      store,
      getSession: id => id === 'root'
        ? { session_id: id, parent_session_id: null }
        : id === 'child'
          ? { session_id: id, parent_session_id: 'root' }
          : null,
      getUsage,
    });
    cleanups.push(async () => { await app.close(); database.close(); });
    await app.ready();
    return { app, store };
  }

  it('captures, reports deltas, and returns the latest checkpoint on a race', async () => {
    let current = usage('root', 100);
    const { app } = await fixture(() => current);
    const first = await app.inject({
      method: 'POST', url: '/api/sessions/root/usage-checkpoint', payload: { expectedCapturedAt: null },
    });
    assert.equal(first.statusCode, 200);
    const baseline = first.json().checkpoint.captured_at;

    current = usage('root', 140);
    const read = await app.inject({ method: 'GET', url: '/api/sessions/root/usage-checkpoint' });
    assert.equal(read.json().delta.tokens, 40);

    const updated = await app.inject({
      method: 'POST', url: '/api/sessions/root/usage-checkpoint', payload: { expectedCapturedAt: baseline },
    });
    assert.equal(updated.statusCode, 200);
    const raced = await app.inject({
      method: 'POST', url: '/api/sessions/root/usage-checkpoint', payload: { expectedCapturedAt: baseline },
    });
    assert.equal(raced.statusCode, 409);
    assert.equal(raced.json().checkpoint.captured_at, updated.json().checkpoint.captured_at);
    assert.equal(raced.json().delta.tokens, 0);
  });

  it('keeps unavailable usage null and does not write a fake checkpoint', async () => {
    const { app, store } = await fixture(() => null);
    const read = await app.inject({ method: 'GET', url: '/api/sessions/root/usage-checkpoint' });
    assert.deepEqual(read.json(), { checkpoint: null, current: null, delta: null });
    const save = await app.inject({
      method: 'POST', url: '/api/sessions/root/usage-checkpoint', payload: { expectedCapturedAt: null },
    });
    assert.equal(save.statusCode, 503);
    assert.equal(store.get('root'), null);
  });

  it('rejects child sessions and malformed compare bodies', async () => {
    const { app } = await fixture(session => usage(session.session_id, 10));
    const child = await app.inject({ method: 'GET', url: '/api/sessions/child/usage-checkpoint' });
    assert.equal(child.statusCode, 400);
    const malformed = await app.inject({
      method: 'POST', url: '/api/sessions/root/usage-checkpoint', payload: {},
    });
    assert.equal(malformed.statusCode, 400);
  });
});
