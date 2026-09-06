import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, existsSync, writeFileSync, unlinkSync, rmdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import config from './config.js';

const execFileP = promisify(execFile);

// Snapshot repos live next to the database, so an isolated CC_DB_PATH (tests,
// a second instance) never writes into another instance's data directory.
const SNAPSHOTS_DIR = join(dirname(config.dbPath), 'snapshots');

// Never hashed into a snapshot: credentials and caches that a session's cwd
// may contain, on top of the usual build output.
const EXCLUDES = [
  'node_modules/', '.env', '.env.*', 'dist/', 'build/', '.next/',
  '*.log', '.DS_Store', '__pycache__/', '*.pyc', '.git/', '.control-center/',
  '.venv/', 'venv/', '.cache/',
  '.ssh/', '.aws/', '.gnupg/', '.claude/', '.codex/', '.gemini/', '.config/',
  '*.pem', '*.key',
];

/**
 * Whether a session directory may be snapshotted: it must exist, must not be
 * the home directory, a filesystem root or an ancestor of home (that would
 * hash credentials and take forever), and must look like a project — a git
 * checkout or a configured project preset.
 */
export function isSnapshottable(cwd, presetCwds = []) {
  if (!cwd) return false;
  const path = resolve(cwd);
  const home = resolve(homedir());
  if (path === '/' || path === home || home.startsWith(path + sep)) return false;
  try { if (!statSync(path).isDirectory()) return false; } catch { return false; }
  return existsSync(join(path, '.git')) || presetCwds.some(p => p && resolve(p) === path);
}

function repoDir(cwd) {
  const hash = createHash('sha256').update(cwd).digest('hex').slice(0, 16);
  return join(SNAPSHOTS_DIR, hash);
}

function gitEnv(cwd) {
  return { GIT_DIR: join(repoDir(cwd), 'repo.git'), GIT_WORK_TREE: cwd };
}

// Run git against the session's snapshot repo without blocking the event loop.
function git(cwd, args, timeout) {
  return execFileP('git', args, {
    env: { ...process.env, ...gitEnv(cwd) },
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export async function initRepo(cwd) {
  const dir = join(repoDir(cwd), 'repo.git');
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true });
  await execFileP('git', ['init', '--bare'], { cwd: dir });
  const excludeDir = join(dir, 'info');
  mkdirSync(excludeDir, { recursive: true });
  writeFileSync(join(excludeDir, 'exclude'), EXCLUDES.join('\n') + '\n');
}

export async function capture(cwd) {
  await git(cwd, ['add', '-A'], 30_000);
  const { stdout } = await git(cwd, ['write-tree'], 10_000);
  return stdout.trim() || null;
}

export async function diff(cwd, treeHash) {
  const currentHash = await capture(cwd);
  if (!currentHash) return { added: [], modified: [], deleted: [] };
  const { stdout } = await git(cwd, ['diff-tree', '-r', '--name-status', treeHash, currentHash], 10_000);
  const result = { added: [], modified: [], deleted: [] };
  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const [status, filePath] = line.split('\t');
    if (status === 'A') result.added.push(filePath);
    else if (status === 'M') result.modified.push(filePath);
    else if (status === 'D') result.deleted.push(filePath);
  }
  return result;
}

/**
 * Put the working tree back to the snapshot: rewrite only the files the diff
 * reports as modified or deleted, and remove the ones added since. Files the
 * session never touched are left alone.
 */
export async function restore(cwd, treeHash) {
  const changes = await diff(cwd, treeHash);
  await git(cwd, ['read-tree', treeHash], 10_000);
  const toRestore = [...changes.modified, ...changes.deleted];
  if (toRestore.length > 0) {
    await git(cwd, ['checkout-index', '-f', '--', ...toRestore], 30_000);
  }
  for (const f of changes.added) {
    const fullPath = join(cwd, f);
    try { unlinkSync(fullPath); } catch {}
    const parentDir = dirname(fullPath);
    if (parentDir !== cwd) {
      try { rmdirSync(parentDir); } catch {}
    }
  }
  return [...changes.added, ...changes.modified, ...changes.deleted];
}
