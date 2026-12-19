import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createResourceSampler, findNvidiaSmi, parseNvidiaSmi, registerResourceRoutes } from '../resources.js';

describe('resource sampling', () => {
  it('finds the WSL GPU utility outside a minimal service PATH and prefers a native system install', () => {
    assert.equal(findNvidiaSmi({ isExecutable: path => path === '/usr/lib/wsl/lib/nvidia-smi' }), '/usr/lib/wsl/lib/nvidia-smi');
    assert.equal(findNvidiaSmi({ isExecutable: () => true }), '/usr/bin/nvidia-smi');
    assert.equal(findNvidiaSmi({ isExecutable: () => false }), 'nvidia-smi');
  });
  it('reports read-only host samples, caches for five seconds, and derives CPU only from two observations', async () => {
    let now = 10_000;
    let cpu = 'cpu 100 0 0 900 0 0 0 0\n';
    let reads = 0;
    let gpuCalls = 0;
    let diskCalls = 0;
    const sample = createResourceSampler({
      cwd: '/fixture',
      gpuCommand: 'nvidia-smi',
      now: () => now,
      readFile: async path => {
        reads += 1;
        if (path === '/proc/stat') return cpu;
        if (path === '/proc/meminfo') return 'MemTotal: 1000 kB\nMemAvailable: 400 kB\n';
        throw new Error('unexpected read');
      },
      statfs: async () => { diskCalls += 1; return { bsize: 1024, blocks: 1000, bfree: 400, bavail: 350 }; },
      execFile: (file, args, options, callback) => {
        gpuCalls += 1;
        assert.equal(file, 'nvidia-smi');
        assert.deepEqual(args, [
          '--query-gpu=name,memory.total,memory.used,utilization.gpu',
          '--format=csv,noheader,nounits',
        ]);
        assert.equal(options.timeout, 1500);
        assert.equal(options.shell, undefined);
        callback(null, 'Fixture GPU, 1000, 250, 75\n');
      },
    });

    const first = await sample();
    assert.equal(first.cpu, null, 'a single cumulative /proc observation fabricated utilization');
    assert.deepEqual(first.memory, {
      total_bytes: 1_024_000, used_bytes: 614_400, available_bytes: 409_600, percent: 60,
    });
    assert.deepEqual(first.disk, {
      path: '/fixture', total_bytes: 1_024_000, used_bytes: 614_400, available_bytes: 358_400, percent: 60,
    });
    assert.deepEqual(first.gpus, [{
      name: 'Fixture GPU', memory_total_bytes: 1_048_576_000,
      memory_used_bytes: 262_144_000, utilization_percent: 75,
    }]);

    cpu = 'cpu 200 0 0 1000 0 0 0 0\n';
    now += 4_999;
    assert.strictEqual(await sample(), first, 'sample cache expired before five seconds');
    assert.equal(reads, 2);
    assert.equal(gpuCalls, 1);
    assert.equal(diskCalls, 1);

    now += 1;
    const second = await sample();
    assert.deepEqual(second.cpu, { percent: 50, observed_interval_ms: 5000 });
    assert.equal(gpuCalls, 2);
  });

  it('keeps unavailable and malformed values unknown instead of reporting zero', async () => {
    let now = 20_000;
    const sample = createResourceSampler({
      cwd: '/fixture',
      now: () => now,
      readFile: async path => path.endsWith('/stat') ? 'cpu malformed\n' : 'MemTotal: 100 kB\n',
      statfs: async () => ({ bsize: 4096, blocks: -1, bfree: 0, bavail: 0 }),
      execFile: (file, args, options, callback) => callback(null, 'GPU A, [N/A], nope, [N/A]\n'),
    });
    const result = await sample();
    assert.equal(result.cpu, null);
    assert.equal(result.memory, null);
    assert.equal(result.disk, null);
    assert.deepEqual(result.gpus, [{
      name: 'GPU A', memory_total_bytes: null, memory_used_bytes: null, utilization_percent: null,
    }]);
    now += 5_000;
    assert.equal((await sample()).cpu, null);
    assert.equal(parseNvidiaSmi('unterminated,"name, 1, 2, 3\n'), null);
  });

  it('bounds a nonresponsive GPU probe and shares concurrent in-flight work', async () => {
    let calls = 0;
    const sample = createResourceSampler({
      cwd: '/fixture',
      gpuTimeoutMs: 15,
      readFile: async () => { throw new Error('unavailable'); },
      statfs: async () => { throw new Error('unavailable'); },
      execFile: () => { calls += 1; },
    });
    const started = Date.now();
    const [first, second] = await Promise.all([sample(), sample()]);
    assert.ok(Date.now() - started < 500, 'GPU timeout was not bounded');
    assert.equal(calls, 1);
    assert.strictEqual(first, second);
    assert.deepEqual(first, {
      sampled_at: first.sampled_at, cpu: null, memory: null, disk: null, gpus: null,
    });
  });
});

describe('resource route', () => {
  const app = Fastify({ logger: false });
  const fixture = { sampled_at: '2026-09-30T00:00:00.000Z', cpu: null, memory: null, disk: null, gpus: null };
  registerResourceRoutes(app, { sampleResources: async () => fixture });

  before(async () => app.ready());
  after(async () => app.close());

  it('exposes a GET-only endpoint without mutation controls', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/resources' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), fixture);
    assert.equal((await app.inject({ method: 'POST', url: '/api/resources', payload: {} })).statusCode, 404);
  });
});
