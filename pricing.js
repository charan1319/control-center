// Per-token price table for Claude and Codex (OpenAI) models, used to turn
// transcript token counts into a dollar cost.
//
// Prices are DATA, not part of the app, and they change as providers add
// models and adjust rates. So they are not hardcoded: the authoritative
// source is a maintained public table (LiteLLM's model_prices JSON) fetched
// on startup and once a day, cached under the data directory. A committed
// snapshot (pricing-fallback.json) is the offline floor, and a machine-local
// data/pricing-overrides.json wins over everything so a brand-new model can be
// priced by hand before the upstream table catches up.
//
// Resolution order, highest priority last: fallback < remote cache < overrides.
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = dirname(config.dbPath);
const FALLBACK_PATH = join(HERE, 'pricing-fallback.json');
const CACHE_PATH = join(DATA_DIR, 'pricing-cache.json');
const OVERRIDES_PATH = join(DATA_DIR, 'pricing-overrides.json');
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;

// A per-token rate lookup from the LiteLLM entry shape.
function ratesFromLiteLLM(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.input_cost_per_token !== 'number' || typeof entry.output_cost_per_token !== 'number') return null;
  return {
    input: entry.input_cost_per_token,
    output: entry.output_cost_per_token,
    // OpenAI models have no cache-creation cost (cache writes are free) — absent → 0.
    cache_read: typeof entry.cache_read_input_token_cost === 'number' ? entry.cache_read_input_token_cost : entry.input_cost_per_token,
    cache_write: typeof entry.cache_creation_input_token_cost === 'number' ? entry.cache_creation_input_token_cost : 0,
    // Anthropic bills a 1-hour cache write at 2x base input, a 5-minute one at
    // 1.25x. Claude Code uses the 1-hour TTL for almost everything it writes,
    // so this is the rate that actually applies.
    cache_write_1h: typeof entry.cache_creation_input_token_cost_above_1hr === 'number' ? entry.cache_creation_input_token_cost_above_1hr : null,
    context_window: typeof entry.max_input_tokens === 'number' ? entry.max_input_tokens : null,
  };
}

// Our own snapshot / overrides already use the compact {input,output,cache_read,cache_write} shape.
function ratesFromCompact(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.input !== 'number' || typeof entry.output !== 'number') return null;
  return {
    input: entry.input,
    output: entry.output,
    cache_read: typeof entry.cache_read === 'number' ? entry.cache_read : entry.input,
    cache_write: typeof entry.cache_write === 'number' ? entry.cache_write : 0,
    cache_write_1h: typeof entry.cache_write_1h === 'number' ? entry.cache_write_1h : null,
    context_window: typeof entry.context_window === 'number' ? entry.context_window : null,
  };
}

// Normalize any table (LiteLLM or compact) into model → compact-rates.
function normalizeTable(raw) {
  const out = {};
  for (const [key, entry] of Object.entries(raw || {})) {
    if (key.startsWith('_')) continue; // metadata like _fetched_at
    const rates = ratesFromCompact(entry) || ratesFromLiteLLM(entry);
    if (rates) out[key.toLowerCase()] = rates;
  }
  return out;
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

let table = {};        // model(lowercased) → {input, output, cache_read, cache_write}
let meta = { source: 'none', fetchedAt: null, modelCount: 0 };

function loadTable() {
  const fallback = normalizeTable(readJson(FALLBACK_PATH) || {});
  const cacheRaw = readJson(CACHE_PATH);
  const cache = cacheRaw ? normalizeTable(cacheRaw) : {};
  const overrides = normalizeTable(readJson(OVERRIDES_PATH) || {});
  table = { ...fallback, ...cache, ...overrides };
  if (cacheRaw && Object.keys(cache).length) {
    meta = { source: cacheRaw._source || config.pricingUrl, fetchedAt: cacheRaw._fetched_at || null, modelCount: Object.keys(table).length };
  } else {
    meta = { source: 'bundled fallback', fetchedAt: null, modelCount: Object.keys(table).length };
  }
  if (Object.keys(overrides).length) meta.overrides = Object.keys(overrides).length;
}
loadTable();

// Fetch the upstream table and cache it. Never throws; returns true on success.
export async function refreshPricing({ force = false } = {}) {
  if (!config.pricingRefreshEnabled && !force) return false;
  try {
    if (!force && existsSync(CACHE_PATH)) {
      const age = Date.now() - statSync(CACHE_PATH).mtimeMs;
      if (age < REFRESH_TTL_MS) return false; // still fresh
    }
    const res = await fetch(config.pricingUrl, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return false;
    const data = await res.json();
    // Sanity check: a real table has many models with the LiteLLM cost fields.
    const priced = Object.values(data).filter(v => v && typeof v === 'object' && typeof v.input_cost_per_token === 'number').length;
    if (priced < 50) return false;
    data._fetched_at = new Date().toISOString();
    data._source = config.pricingUrl;
    writeFileSync(CACHE_PATH, JSON.stringify(data));
    loadTable();
    return true;
  } catch {
    return false; // offline / bad JSON / timeout — keep whatever we already have
  }
}

// Refresh on startup only if the cache is missing or stale (fire and forget).
export function maybeRefreshOnStartup() {
  if (!config.pricingRefreshEnabled) return;
  const stale = !existsSync(CACHE_PATH) || (Date.now() - statSync(CACHE_PATH).mtimeMs) >= REFRESH_TTL_MS;
  if (stale) refreshPricing().catch(() => {});
}

// Map a session's model string to a table key. Providers report models with
// prefixes (bedrock "anthropic.", vertex, azure "azure/") and dated suffixes
// ("-20250929"); try the exact name, then progressively looser forms.
export function normalizeModel(model) {
  if (!model || typeof model !== 'string') return null;
  const m = model.toLowerCase().trim();
  const candidates = [m];
  const stripPrefix = m.replace(/^(anthropic\.|azure\/|openrouter\/openai\/|vertex_ai\/|bedrock\/|[a-z]{2}\.anthropic\.)/, '');
  if (stripPrefix !== m) candidates.push(stripPrefix);
  for (const c of [...candidates]) {
    // Claude Code marks a long-context session as "claude-fable-5-1[1m]"; the
    // suffix says which window is in force, not which model is billed.
    const noWindow = c.replace(/\[\d+m\]$/, '');
    if (noWindow !== c) candidates.push(noWindow);
  }
  for (const c of [...candidates]) {
    // Dated releases: Anthropic's "-20250929", OpenAI's "-2026-01-01".
    const noDate = c
      .replace(/-\d{8}(-v\d+:\d+|@\d{8})?$/, '')
      .replace(/-\d{4}-\d{2}-\d{2}$/, '')
      .replace(/-v\d+:\d+$/, '');
    if (noDate !== c) candidates.push(noDate);
  }
  for (const c of candidates) if (table[c]) return c;
  return null;
}

export function priceForModel(model) {
  const key = normalizeModel(model);
  return key ? { ...table[key], key } : null;
}

// The model's context window in tokens, from the same self-updating table, so
// it can't go stale the way a hardcoded number does. null when unknown.
export function contextWindowForModel(model) {
  const key = normalizeModel(model);
  const w = key ? table[key].context_window : null;
  return typeof w === 'number' && w > 0 ? w : null;
}

// Given disjoint token buckets, return the dollar cost and whether it is priced.
// Counts are uncachedInput/cacheRead/cacheWrite (5-minute TTL)/cacheWrite1h/
// output; a model with no known rate yields priced:false and cost 0 so the UI
// can flag it rather than lie.
export function costFor(tokens, model) {
  const rates = priceForModel(model);
  if (!rates) return { costUsd: 0, priced: false, model: model || null };
  const write1h = typeof rates.cache_write_1h === 'number' ? rates.cache_write_1h : rates.cache_write;
  const cost =
    (tokens.uncachedInput || 0) * rates.input +
    (tokens.cacheRead || 0) * rates.cache_read +
    (tokens.cacheWrite || 0) * rates.cache_write +
    (tokens.cacheWrite1h || 0) * write1h +
    (tokens.output || 0) * rates.output;
  return { costUsd: cost, priced: true, model: rates.key };
}

// Sum costFor() over a {model: buckets} map — a session that switches models
// must be billed per model, not entirely at the one it started on.
export function costForByModel(byModel) {
  let costUsd = 0;
  let priced = true;
  let unpriced = [];
  for (const [model, tokens] of Object.entries(byModel || {})) {
    const r = costFor(tokens, model);
    costUsd += r.costUsd;
    if (!r.priced) { priced = false; unpriced.push(model); }
  }
  return { costUsd, priced, unpriced };
}

export function pricingMeta() {
  return { ...meta };
}

// For tests / diagnostics.
export function _table() { return table; }
