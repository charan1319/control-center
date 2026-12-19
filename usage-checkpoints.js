const TOKEN_KEYS = ['uncachedInput', 'cacheRead', 'cacheWrite', 'output'];

function finiteNonnegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function tokenCounters(usage) {
  if (!usage?.tokens || typeof usage.tokens !== 'object') return null;
  const values = {};
  for (const key of TOKEN_KEYS) {
    if (!finiteNonnegative(usage.tokens[key])) return null;
    values[key] = usage.tokens[key];
  }
  return values;
}

function accountingSource(usage) {
  return typeof usage?.source === 'string' && usage.source.trim()
    ? usage.source.trim()
    : null;
}

function pricingKey(usage) {
  return typeof usage?.pricing_key === 'string' && usage.pricing_key.trim()
    ? usage.pricing_key.trim()
    : null;
}

function modelName(usage) {
  return typeof usage?.model === 'string' && usage.model.trim()
    ? usage.model.trim()
    : null;
}

function reasonText(reasons) {
  return [...new Set(reasons)].join('; ') || null;
}

function deltaRow(baseline, current, sessionId) {
  const reasons = [];
  let tokens = null;
  let costUsd = null;

  if (!current) {
    reasons.push('Session is missing from current usage; its counters were not subtracted');
    return { session_id: sessionId, model: modelName(baseline), source: accountingSource(baseline), tokens, costUsd, partial: true, reason: reasonText(reasons) };
  }

  const currentSource = accountingSource(current);
  const baselineSource = baseline ? accountingSource(baseline) : currentSource;
  const currentCounters = tokenCounters(current);
  const baselineCounters = baseline ? tokenCounters(baseline) : Object.fromEntries(TOKEN_KEYS.map(key => [key, 0]));
  let countersValid = true;

  if (!currentSource || (baseline && !baselineSource)) {
    countersValid = false;
    reasons.push('Token accounting source is unknown');
  } else if (baseline && baselineSource !== currentSource) {
    countersValid = false;
    reasons.push(`Token accounting scope changed from ${baselineSource} to ${currentSource}`);
  }
  if (!currentCounters || !baselineCounters) {
    countersValid = false;
    reasons.push('Token counters are unavailable');
  } else if (TOKEN_KEYS.some(key => currentCounters[key] < baselineCounters[key])) {
    countersValid = false;
    reasons.push('Token counters moved backwards');
  }
  if (countersValid) {
    tokens = TOKEN_KEYS.reduce((sum, key) => sum + currentCounters[key] - baselineCounters[key], 0);
  }

  const currentModel = modelName(current);
  const baselineModel = baseline ? modelName(baseline) : currentModel;
  const currentPricing = pricingKey(current);
  const baselinePricing = baseline ? pricingKey(baseline) : currentPricing;
  let costValid = countersValid;
  if (!current.priced || (baseline && !baseline.priced)) {
    costValid = false;
    reasons.push('Estimated API cost is unavailable for an unpriced model');
  }
  if (!currentModel || (baseline && !baselineModel)) {
    costValid = false;
    reasons.push('Model is unknown, so estimated API cost cannot be compared');
  } else if (baseline && baselineModel !== currentModel) {
    costValid = false;
    reasons.push(`Model changed from ${baselineModel} to ${currentModel}`);
  }
  if (!currentPricing || (baseline && !baselinePricing)) {
    costValid = false;
    reasons.push('Pricing identity is unavailable');
  } else if (baseline && baselinePricing !== currentPricing) {
    costValid = false;
    reasons.push('Pricing changed since the checkpoint');
  }
  const currentCost = current.costUsd;
  const baselineCost = baseline ? baseline.costUsd : 0;
  if (!finiteNonnegative(currentCost) || !finiteNonnegative(baselineCost)) {
    costValid = false;
    reasons.push('Estimated API cost counters are unavailable');
  } else if (currentCost < baselineCost) {
    costValid = false;
    reasons.push('Estimated API cost moved backwards');
  }
  if (costValid) costUsd = currentCost - baselineCost;

  return {
    session_id: sessionId,
    model: currentModel,
    source: currentSource,
    tokens,
    costUsd,
    partial: tokens === null || costUsd === null,
    reason: reasonText(reasons),
  };
}

/**
 * Compare cumulative session counters without treating missing or incompatible
 * accounting as zero. Valid rows remain useful as explicit partial subtotals.
 */
export function usageDelta(baseline = [], current = []) {
  const before = new Map();
  const after = new Map();
  for (const usage of Array.isArray(baseline) ? baseline : []) {
    if (typeof usage?.session_id === 'string' && usage.session_id) before.set(usage.session_id, usage);
  }
  for (const usage of Array.isArray(current) ? current : []) {
    if (typeof usage?.session_id === 'string' && usage.session_id) after.set(usage.session_id, usage);
  }

  const ids = [...after.keys(), ...[...before.keys()].filter(id => !after.has(id))];
  const rows = ids.map(id => deltaRow(before.get(id) || null, after.get(id) || null, id));
  const tokenRows = rows.filter(row => row.tokens !== null);
  const costRows = rows.filter(row => row.costUsd !== null);
  const partial = rows.some(row => row.partial);
  const reasons = rows.filter(row => row.reason).map(row => `${row.session_id}: ${row.reason}`);

  return {
    tokens: tokenRows.length > 0 ? tokenRows.reduce((sum, row) => sum + row.tokens, 0) : (rows.length === 0 ? 0 : null),
    costUsd: costRows.length > 0 ? costRows.reduce((sum, row) => sum + row.costUsd, 0) : (rows.length === 0 ? 0 : null),
    partial,
    reason: reasonText(reasons),
    rows,
  };
}

function capturedAt(now, previous = null) {
  const value = now();
  let date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) date = new Date();
  const previousMs = previous ? Date.parse(previous) : NaN;
  if (Number.isFinite(previousMs) && date.getTime() <= previousMs) date = new Date(previousMs + 1);
  return date.toISOString();
}

function parseCheckpoint(row) {
  if (!row) return null;
  try {
    const usage = JSON.parse(row.usage_json);
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
    return { captured_at: row.captured_at, usage };
  } catch { return null; }
}

export class UsageCheckpointStore {
  constructor(database, { now = () => Date.now() } = {}) {
    if (!database?.prepare || !database?.exec || typeof now !== 'function') {
      throw new TypeError('UsageCheckpointStore requires a better-sqlite3 database and optional now callback');
    }
    this.database = database;
    this.now = now;
    database.exec(`
      CREATE TABLE IF NOT EXISTS usage_checkpoints (
        session_id TEXT PRIMARY KEY,
        captured_at TEXT NOT NULL,
        usage_json TEXT NOT NULL
      )
    `);
    this.selectOne = database.prepare('SELECT captured_at, usage_json FROM usage_checkpoints WHERE session_id = ?');
    this.insert = database.prepare('INSERT OR IGNORE INTO usage_checkpoints (session_id, captured_at, usage_json) VALUES (?, ?, ?)');
    this.update = database.prepare(`
      UPDATE usage_checkpoints SET captured_at = ?, usage_json = ?
      WHERE session_id = ? AND captured_at = ?
    `);
    this.captureTransaction = database.transaction((sessionId, usage, expectedCapturedAt) => {
      const existing = parseCheckpoint(this.selectOne.get(sessionId));
      if ((existing?.captured_at || null) !== expectedCapturedAt) return { ok: false, checkpoint: existing };
      const timestamp = capturedAt(this.now, existing?.captured_at || null);
      const json = JSON.stringify(usage);
      if (existing) {
        const result = this.update.run(timestamp, json, sessionId, expectedCapturedAt);
        if (result.changes !== 1) return { ok: false, checkpoint: parseCheckpoint(this.selectOne.get(sessionId)) };
      } else {
        const result = this.insert.run(sessionId, timestamp, json);
        if (result.changes !== 1) return { ok: false, checkpoint: parseCheckpoint(this.selectOne.get(sessionId)) };
      }
      return { ok: true, checkpoint: { captured_at: timestamp, usage: JSON.parse(json) } };
    });
  }

  get(sessionId) {
    return parseCheckpoint(this.selectOne.get(sessionId));
  }

  capture(sessionId, usage, expectedCapturedAt) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required');
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new TypeError('usage snapshot is required');
    if (expectedCapturedAt !== null && typeof expectedCapturedAt !== 'string') {
      throw new TypeError('expectedCapturedAt must be a timestamp or null');
    }
    return this.captureTransaction(sessionId, usage, expectedCapturedAt);
  }
}

function exactExpectedBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'expectedCapturedAt') return null;
  if (body.expectedCapturedAt !== null && typeof body.expectedCapturedAt !== 'string') return null;
  return body;
}

function rootSession(getSession, id, reply) {
  const session = getSession(id);
  if (!session) {
    reply.status(404).send({ error: 'Session not found' });
    return null;
  }
  if (session.parent_session_id) {
    reply.status(400).send({ error: 'Usage checkpoints are only available for root sessions' });
    return null;
  }
  return session;
}

function envelope(checkpoint, current) {
  return {
    checkpoint,
    current: current || null,
    delta: checkpoint && current ? usageDelta([checkpoint.usage], [current]) : null,
  };
}

export function registerUsageCheckpointRoutes(fastify, { store, getSession, getUsage }) {
  if (!(store instanceof UsageCheckpointStore)
      || typeof getSession !== 'function'
      || typeof getUsage !== 'function') {
    throw new TypeError('registerUsageCheckpointRoutes requires store, getSession, and getUsage');
  }

  fastify.get('/api/sessions/:id/usage-checkpoint', async (request, reply) => {
    const session = rootSession(getSession, request.params.id, reply);
    if (!session) return;
    const checkpoint = store.get(session.session_id);
    const current = await getUsage(session);
    return envelope(checkpoint, current);
  });

  fastify.post('/api/sessions/:id/usage-checkpoint', { bodyLimit: 4_096 }, async (request, reply) => {
    const session = rootSession(getSession, request.params.id, reply);
    if (!session) return;
    const body = exactExpectedBody(request.body);
    if (!body) return reply.status(400).send({ error: 'Body must be { expectedCapturedAt: string | null }' });
    const current = await getUsage(session);
    if (!current) {
      return reply.status(503).send({
        error: 'Usage is unavailable for this session',
        ...envelope(store.get(session.session_id), null),
      });
    }
    const result = store.capture(session.session_id, current, body.expectedCapturedAt);
    const response = envelope(result.checkpoint, current);
    if (!result.ok) {
      return reply.status(409).send({ error: 'Usage checkpoint changed; reload the latest checkpoint', ...response });
    }
    return response;
  });
}
