import { execFile as nodeExecFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readFile as nodeReadFile, statfs as nodeStatfs } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const MIN_CACHE_MS = 5_000;
const DEFAULT_GPU_TIMEOUT_MS = 1_500;
const GPU_ARGS = [
  '--query-gpu=name,memory.total,memory.used,utilization.gpu',
  '--format=csv,noheader,nounits',
];

export function findNvidiaSmi({ isExecutable = path => {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
} } = {}) {
  // User services commonly have a minimal PATH. WSL installs its native
  // read-only GPU utility outside that PATH; use known system locations first.
  return ['/usr/bin/nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi'].find(isExecutable) || 'nvidia-smi';
}

function finiteNonnegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function percent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value * 10) / 10)) : null;
}

function parseCpuStat(text) {
  const line = String(text).split(/\r?\n/).find(value => /^cpu\s/.test(value));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (fields.length < 4 || fields.some(value => !Number.isFinite(value) || value < 0)) return null;
  const total = fields.reduce((sum, value) => sum + value, 0);
  const idle = fields[3] + (fields[4] || 0);
  return Number.isSafeInteger(total) && Number.isSafeInteger(idle) ? { total, idle } : null;
}

function parseMemory(text) {
  const values = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([A-Za-z_()]+):\s+(\d+)\s+kB\s*$/.exec(line);
    if (match) values.set(match[1], Number(match[2]) * 1024);
  }
  const total = finiteNonnegative(values.get('MemTotal'));
  const available = finiteNonnegative(values.get('MemAvailable'));
  if (total === null || total <= 0 || available === null || available > total
      || !Number.isSafeInteger(total) || !Number.isSafeInteger(available)) return null;
  const used = total - available;
  return { total_bytes: total, used_bytes: used, available_bytes: available, percent: percent(used / total * 100) };
}

function safeProduct(left, right) {
  if (typeof left === 'bigint' || typeof right === 'bigint') {
    try {
      const value = BigInt(left) * BigInt(right);
      return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    } catch { return null; }
  }
  const value = Number(left) * Number(right);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function diskSample(value, path) {
  if (!value || typeof value !== 'object') return null;
  const total = safeProduct(value.blocks, value.bsize);
  const free = safeProduct(value.bfree, value.bsize);
  const available = safeProduct(value.bavail, value.bsize);
  if (total === null || total <= 0 || free === null || available === null || free > total) return null;
  const used = total - free;
  return {
    path,
    total_bytes: total,
    used_bytes: used,
    available_bytes: Math.min(available, total),
    percent: percent(used / total * 100),
  };
}

function csvFields(line) {
  const fields = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index += 1; }
      else quoted = !quoted;
    } else if (character === ',' && !quoted) {
      fields.push(value.trim());
      value = '';
    } else value += character;
  }
  fields.push(value.trim());
  return quoted ? null : fields;
}

function optionalGpuNumber(value, { maximum = Infinity, multiplier = 1 } = {}) {
  if (value === '' || /^\[?n\/a\]?$/i.test(value)) return null;
  const number = Number(value);
  const scaled = number * multiplier;
  return Number.isFinite(number) && number >= 0 && number <= maximum
    && Number.isSafeInteger(scaled) ? scaled : null;
}

export function parseNvidiaSmi(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = csvFields(line);
    if (!fields || fields.length !== 4) continue;
    const name = fields[0].trim();
    if (!name || name.length > 256 || name.includes('\0')) continue;
    rows.push({
      name,
      memory_total_bytes: optionalGpuNumber(fields[1], { multiplier: 1024 * 1024 }),
      memory_used_bytes: optionalGpuNumber(fields[2], { multiplier: 1024 * 1024 }),
      utilization_percent: optionalGpuNumber(fields[3], { maximum: 100 }),
    });
  }
  return rows.length > 0 ? rows : null;
}

function gpuSample(execFileImpl, timeoutMs, command) {
  return new Promise(resolveSample => {
    let settled = false;
    const timer = setTimeout(() => finish(null), timeoutMs);
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveSample(value);
    };
    try {
      execFileImpl(command, GPU_ARGS, {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      }, (error, stdout) => finish(error ? null : parseNvidiaSmi(stdout)));
    } catch {
      finish(null);
    }
  });
}

/** On-demand host sampler. It owns no timer and shares cache/in-flight work. */
export function createResourceSampler({
  cwd = process.cwd(),
  diskPath = cwd,
  procRoot = '/proc',
  readFile = nodeReadFile,
  statfs = nodeStatfs,
  execFile = nodeExecFile,
  now = Date.now,
  cacheMs = MIN_CACHE_MS,
  gpuTimeoutMs = DEFAULT_GPU_TIMEOUT_MS,
  gpuCommand = findNvidiaSmi(),
} = {}) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new TypeError('cwd must be an absolute path');
  if (typeof diskPath !== 'string' || !isAbsolute(diskPath)) throw new TypeError('diskPath must be an absolute path');
  if (typeof readFile !== 'function' || typeof statfs !== 'function' || typeof execFile !== 'function') {
    throw new TypeError('resource sampler dependencies must be functions');
  }
  const resolvedDiskPath = resolve(diskPath);
  const effectiveCacheMs = Math.max(MIN_CACHE_MS, Number.isFinite(cacheMs) ? cacheMs : MIN_CACHE_MS);
  const effectiveGpuTimeoutMs = Math.min(DEFAULT_GPU_TIMEOUT_MS,
    Math.max(1, Number.isFinite(gpuTimeoutMs) ? gpuTimeoutMs : DEFAULT_GPU_TIMEOUT_MS));
  let cache = null;
  let inFlight = null;
  let cpuBaseline = null;

  const collect = async () => {
    const sampledMs = Number(now());
    const timestamp = Number.isFinite(sampledMs) ? sampledMs : Date.now();
    const cpuPromise = Promise.resolve().then(() => readFile(`${procRoot}/stat`, 'utf8')).catch(() => null);
    const memoryPromise = Promise.resolve().then(() => readFile(`${procRoot}/meminfo`, 'utf8')).catch(() => null);
    const diskPromise = Promise.resolve().then(() => statfs(resolvedDiskPath)).catch(() => null);
    const gpuPromise = gpuSample(execFile, effectiveGpuTimeoutMs, gpuCommand);
    const [cpuText, memoryText, diskValue, gpus] = await Promise.all([
      cpuPromise, memoryPromise, diskPromise, gpuPromise,
    ]);

    const currentCpu = cpuText === null ? null : parseCpuStat(cpuText);
    let cpu = null;
    if (currentCpu && cpuBaseline) {
      const totalDelta = currentCpu.total - cpuBaseline.value.total;
      const idleDelta = currentCpu.idle - cpuBaseline.value.idle;
      const interval = timestamp - cpuBaseline.at;
      if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta && interval >= 0) {
        cpu = { percent: percent((totalDelta - idleDelta) / totalDelta * 100), observed_interval_ms: interval };
      }
    }
    if (currentCpu) cpuBaseline = { value: currentCpu, at: timestamp };

    const sample = {
      sampled_at: new Date(timestamp).toISOString(),
      cpu,
      memory: memoryText === null ? null : parseMemory(memoryText),
      disk: diskSample(diskValue, resolvedDiskPath),
      gpus,
    };
    cache = { at: timestamp, value: sample };
    return sample;
  };

  return async function sampleResources() {
    const current = Number(now());
    const age = cache && Number.isFinite(current) ? current - cache.at : null;
    if (cache && age !== null && age >= 0 && age < effectiveCacheMs) return cache.value;
    if (inFlight) return inFlight;
    inFlight = collect().finally(() => { inFlight = null; });
    return inFlight;
  };
}

export function registerResourceRoutes(fastify, options = {}) {
  if (!fastify?.get) throw new TypeError('registerResourceRoutes requires a Fastify instance');
  const sampleResources = options.sampleResources || createResourceSampler(options);
  if (typeof sampleResources !== 'function') throw new TypeError('sampleResources must be a function');
  fastify.get('/api/resources', async () => sampleResources());
  return sampleResources;
}
