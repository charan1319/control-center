import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// pricing.js loads its bundled fallback at import; config only needs a db path.
process.env.CC_DB_PATH = join(mkdtempSync(join(tmpdir(), 'cc-pricing-')), 'test.sqlite');
process.env.CC_PRICING_REFRESH = 'false'; // never hit the network in tests
const pricing = await import('../pricing.js');

describe('pricing: model normalization', () => {
  it('matches an exact bundled model', () => {
    assert.equal(pricing.normalizeModel('claude-sonnet-4-6'), 'claude-sonnet-4-6');
  });

  it('is case-insensitive', () => {
    assert.equal(pricing.normalizeModel('Claude-Sonnet-4-6'), 'claude-sonnet-4-6');
  });

  it('strips a bedrock/vertex provider prefix', () => {
    assert.equal(pricing.normalizeModel('anthropic.claude-sonnet-4-6'), 'claude-sonnet-4-6');
    assert.equal(pricing.normalizeModel('us.anthropic.claude-sonnet-4-6'), 'claude-sonnet-4-6');
  });

  it('strips a dated suffix down to a bundled family', () => {
    assert.equal(pricing.normalizeModel('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  });

  it('returns null for an unknown model', () => {
    assert.equal(pricing.normalizeModel('totally-made-up-model'), null);
    assert.equal(pricing.normalizeModel(''), null);
    assert.equal(pricing.normalizeModel(null), null);
  });
});

describe('pricing: cost computation', () => {
  it('bills each token bucket at its own rate (Claude)', () => {
    const rates = pricing.priceForModel('claude-sonnet-4-6');
    assert.ok(rates, 'sonnet must be priced');
    const tokens = { uncachedInput: 1000, cacheRead: 2000, cacheWrite: 500, output: 300 };
    const expected = 1000 * rates.input + 2000 * rates.cache_read + 500 * rates.cache_write + 300 * rates.output;
    const { costUsd, priced } = pricing.costFor(tokens, 'claude-sonnet-4-6');
    assert.equal(priced, true);
    assert.ok(Math.abs(costUsd - expected) < 1e-12, `${costUsd} vs ${expected}`);
  });

  it('cache reads cost far less than fresh input', () => {
    const r = pricing.priceForModel('claude-sonnet-4-6');
    assert.ok(r.cache_read < r.input, 'cache read should be cheaper than fresh input');
    const cached = pricing.costFor({ uncachedInput: 0, cacheRead: 1e6, cacheWrite: 0, output: 0 }, 'claude-sonnet-4-6').costUsd;
    const fresh = pricing.costFor({ uncachedInput: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 }, 'claude-sonnet-4-6').costUsd;
    assert.ok(cached < fresh);
  });

  it('reports priced:false and zero cost for an unknown model rather than guessing', () => {
    const { costUsd, priced } = pricing.costFor({ uncachedInput: 1e6, output: 1e6 }, 'no-such-model');
    assert.equal(priced, false);
    assert.equal(costUsd, 0);
  });

  it('treats OpenAI cache writes as free (no cache-creation rate)', () => {
    const r = pricing.priceForModel('gpt-5-codex');
    assert.ok(r, 'gpt-5-codex must be priced');
    assert.equal(r.cache_write, 0);
  });
});

describe('pricing: context window', () => {
  it('returns the real window for current models (not a hardcoded 200k)', () => {
    assert.equal(pricing.contextWindowForModel('claude-fable-5-1'), 1_000_000);
    assert.equal(pricing.contextWindowForModel('claude-opus-4-8'), 1_000_000);
    assert.equal(pricing.contextWindowForModel('claude-sonnet-4-6'), 1_000_000);
  });
  it('normalizes provider prefixes for the window too', () => {
    assert.equal(pricing.contextWindowForModel('anthropic.claude-sonnet-4-6'), 1_000_000);
  });
  it('returns null for an unknown model rather than guessing', () => {
    assert.equal(pricing.contextWindowForModel('no-such-model'), null);
    assert.equal(pricing.contextWindowForModel(null), null);
  });
});

describe('pricing: metadata', () => {
  it('reports the bundled fallback when the network is disabled', () => {
    const meta = pricing.pricingMeta();
    assert.ok(meta.modelCount >= 10);
    assert.equal(meta.fetchedAt, null); // no cache written in this test env
  });
});
