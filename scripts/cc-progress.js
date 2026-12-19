#!/usr/bin/env node

import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAX_INPUT_BYTES = 256 * 1024;
const USAGE = [
  'Usage:',
  '  cc-progress session --session ID --file JSON',
  '  cc-progress project --project NAME --file JSON',
].join('\n');

function loopbackApiUrl() {
  const value = process.env.CC_URL || `http://127.0.0.1:${process.env.CC_PORT || '7700'}`;
  let url;
  try { url = new URL(value); }
  catch { throw new Error('CC_URL must be a valid loopback http(s) URL'); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('CC_URL must use HTTP(S) on loopback');
  }
  url.pathname = url.pathname.replace(/\/$/, '');
  return url;
}

function parseArgs(argv) {
  const kind = argv[0];
  if (!['session', 'project'].includes(kind)) throw new Error(USAGE);
  const idFlag = kind === 'session' ? '--session' : '--project';
  const values = new Map();
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (![idFlag, '--file'].includes(flag)) throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    if (values.has(flag)) throw new Error(`${flag} may be given only once`);
    values.set(flag, value);
  }
  if (!values.get(idFlag) || !values.get('--file')) throw new Error(USAGE);
  return { kind, id: values.get(idFlag), file: values.get('--file') };
}

function readJsonFile(path) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_INPUT_BYTES) {
      throw new Error(`JSON input must be a regular file no larger than ${MAX_INPUT_BYTES} bytes`);
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > MAX_INPUT_BYTES) {
      throw new Error('JSON input file identity changed while opening it');
    }
    const parsed = JSON.parse(readFileSync(fd, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON input must contain an object');
    }
    if (Object.hasOwn(parsed, 'expectedRevision')) {
      throw new Error('JSON input must not contain expectedRevision; cc-progress fetches it immediately before writing');
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`JSON input is invalid: ${error.message}`);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function endpointFor(apiUrl, request) {
  const suffix = request.kind === 'session'
    ? `/api/sessions/${encodeURIComponent(request.id)}/progress`
    : `/api/projects/${encodeURIComponent(request.id)}/checkpoint`;
  return new URL(`${apiUrl.pathname}${suffix}`, apiUrl);
}

async function responseError(response) {
  let detail = `HTTP ${response.status}`;
  try {
    const body = await response.json();
    if (typeof body?.error === 'string') detail = body.error;
  } catch { /* retain status */ }
  return detail;
}

async function writeOnce(request, body, { apiUrl = loopbackApiUrl(), fetchImpl = fetch } = {}) {
  const endpoint = endpointFor(apiUrl, request);
  const current = await fetchImpl(endpoint, { method: 'GET', signal: AbortSignal.timeout(10_000) });
  if (!current.ok) throw new Error(`Could not read current revision: ${await responseError(current)}`);
  const currentBody = await current.json();
  const record = request.kind === 'session' ? currentBody?.progress : currentBody?.checkpoint;
  const revision = record === null || record === undefined ? 0 : record.revision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Server returned an invalid current revision');

  // Deliberately one PUT and no retry: a 409 requires the reporter to review
  // the newer context rather than silently overwriting it.
  const response = await fetchImpl(endpoint, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, expectedRevision: revision }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Progress update failed: ${await responseError(response)}`);
  return response.json();
}

export async function runProgressCli(argv, options = {}) {
  const writeStdout = options.writeStdout || (message => console.log(message));
  const writeStderr = options.writeStderr || (message => console.error(message));
  try {
    const request = parseArgs(argv);
    const body = readJsonFile(request.file);
    const saved = await writeOnce(request, body, options);
    writeStdout(JSON.stringify(saved));
    return 0;
  } catch (error) {
    writeStderr(String(error?.message || error));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runProgressCli(process.argv.slice(2));
}
