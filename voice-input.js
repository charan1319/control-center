import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const SUPPORTED_CLIS = new Set(['claude', 'codex']);
const LINE_CONTROL_INPUT = /[\t\r\n]/;
const CONTROL_INPUT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const DIVIDER = /^(?=.*[─━═-])[ ─━═-]{8,}$/;

export class VoiceInputError extends Error {
  constructor(message, statusCode = 409, { pasted = false, submissionUncertain = false } = {}) {
    super(message);
    this.name = 'VoiceInputError';
    this.statusCode = statusCode;
    this.pasted = pasted;
    this.submissionUncertain = submissionUncertain;
  }
}

export function validateVoiceRequest({ text, cliType, expectedTmuxTarget }) {
  if (!SUPPORTED_CLIS.has(cliType)) {
    throw new VoiceInputError('Voice input is supported only for Claude and Codex sessions');
  }
  if (typeof expectedTmuxTarget !== 'string' || !expectedTmuxTarget) {
    throw new VoiceInputError('Voice input requires the expected tmux target', 400);
  }
  if (LINE_CONTROL_INPUT.test(text)) {
    throw new VoiceInputError('Dictated messages must fit on one line; remove line breaks or tabs before sending', 400);
  }
  if (CONTROL_INPUT.test(text)) {
    throw new VoiceInputError('Dictated messages cannot contain ASCII control characters', 400);
  }
}

export function parseProcessTable(output) {
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      tpgid: Number(match[4]),
      command: match[5],
    });
  }
  return rows;
}

function isDescendant(pid, ancestorPid, byPid) {
  const seen = new Set();
  let current = pid;
  while (current > 0 && !seen.has(current)) {
    if (current === ancestorPid) return true;
    seen.add(current);
    current = byPid.get(current)?.ppid || 0;
  }
  return false;
}

// Select the actual agent executable in the pane's foreground process group.
// Codex commonly runs as bash -> node -> codex, so pane_current_command alone
// is insufficient. Only process metadata is read; command arguments are not.
export function findForegroundAgent({ panePid, cliType, processes }) {
  if (!SUPPORTED_CLIS.has(cliType)) return null;
  const byPid = new Map(processes.map(process => [process.pid, process]));
  const paneProcess = byPid.get(Number(panePid));
  const foregroundPgid = paneProcess?.tpgid;
  if (!paneProcess || !Number.isInteger(foregroundPgid) || foregroundPgid <= 0) return null;

  const matches = processes.filter(process =>
    process.pgid === foregroundPgid
    && isDescendant(process.pid, paneProcess.pid, byPid)
    && process.command === cliType,
  );
  const matchIds = new Set(matches.map(process => process.pid));
  const roots = matches.filter(process => {
    let parent = byPid.get(process.ppid);
    const seen = new Set();
    while (parent && !seen.has(parent.pid) && parent.pid !== paneProcess.pid) {
      if (matchIds.has(parent.pid)) return false;
      seen.add(parent.pid);
      parent = byPid.get(parent.ppid);
    }
    return true;
  });
  return roots.length === 1 ? roots[0] : null;
}

function processStartTime(pid) {
  // /proc/<pid>/stat field 22 is stable for the lifetime of a process and
  // distinguishes a recycled PID from the process inspected before the paste.
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const fields = close === -1 ? [] : stat.slice(close + 1).trim().split(/\s+/);
  const startTime = fields[19];
  if (!/^\d+$/.test(startTime || '')) throw new Error('Process start time is unavailable');
  return startTime;
}

function cleanScreen(screen) {
  // capture-pane normally emits plain text, but stripping SGR/CSI sequences
  // here makes the decision fail consistently if a tmux setting preserves them.
  return String(screen || '').replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '');
}

function recentLines(screen, count = 20) {
  return cleanScreen(screen).split('\n').slice(-count);
}

function hasBlockingUi(lines) {
  const tail = lines.join('\n');
  if (/(?:esc|ctrl\+c) to interrupt/i.test(tail)) return 'The agent is busy';
  if (/Press enter to (?:confirm|continue)|esc to cancel/i.test(tail)) return 'A terminal dialog is open';
  if (lines.some(line => /^\s*[›❯>]\s*\d+\.\s+\S/.test(line))) return 'A terminal approval menu is open';
  return null;
}

function dividerNear(lines, index, direction, distance = 4) {
  for (let step = 1; step <= distance; step++) {
    const line = lines[index + direction * step];
    if (line === undefined) break;
    if (DIVIDER.test(line)) return true;
  }
  return false;
}

function codexComposer(lines) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = /^›(?: (.*))?$/.exec(lines[index]);
    if (!match) continue;
    const footer = lines.slice(index + 1).join('\n');
    const trustedFooter = /(?:\bcontext left\b|\bfor shortcuts\b|\btab to queue message\b|[\w.-]+\s+·\s+(?:~|\/))/i.test(footer);
    if (trustedFooter && dividerNear(lines, index, -1, 6)) {
      return (match[1] ?? '').trimEnd();
    }
  }
  return null;
}

function claudeComposer(lines) {
  for (let index = lines.length - 1; index >= 0; index--) {
    // Claude renders the gap after its prompt marker as either an ASCII space
    // or NBSP, depending on the CLI build. Keep the marker unindented and
    // accept exactly one separator before the composer contents.
    const match = /^❯(?:[ \u00a0](.*))?$/.exec(lines[index]);
    if (!match) continue;
    const footer = lines.slice(index + 1).join('\n');
    const trustedFooter = /(?:\bfor shortcuts\b|shift\+tab|bypass permissions|accept edits|context left|auto-compact)/i.test(footer);
    if (trustedFooter && dividerNear(lines, index, -1) && dividerNear(lines, index, 1)) {
      return (match[1] ?? '').trimEnd();
    }
  }
  return null;
}

export function voiceComposerDecision({ cliType, screen, expectedText = null }) {
  if (!SUPPORTED_CLIS.has(cliType)) return { ok: false, error: 'Unsupported voice session type' };
  const lines = recentLines(screen);
  const blocked = hasBlockingUi(lines);
  if (blocked) return { ok: false, error: blocked };

  const composer = cliType === 'codex' ? codexComposer(lines) : claudeComposer(lines);
  if (composer === null) return { ok: false, error: 'Could not verify an agent prompt' };

  if (expectedText === null) {
    const empty = cliType === 'codex' ? composer === 'Ask Codex to do anything' : composer === '';
    return empty
      ? { ok: true }
      : { ok: false, error: 'The agent composer is not empty' };
  }

  return composer === expectedText
    ? { ok: true }
    : { ok: false, error: 'The voice draft in the agent composer changed before submission' };
}

export function sameVoiceBinding(first, next) {
  const valid = binding => !!binding
    && /^%\d+$/.test(binding.paneId || '')
    && Number.isInteger(binding.agentPid)
    && binding.agentPid > 0
    && /^\d+$/.test(String(binding.agentStartTime || ''))
    && SUPPORTED_CLIS.has(binding.cliType);
  return valid(first) && valid(next)
    && first.paneId === next.paneId
    && first.agentPid === next.agentPid
    && first.agentStartTime === next.agentStartTime
    && first.cliType === next.cliType;
}

export function inspectVoicePane({ target, cliType }) {
  const pane = execFileSync(
    'tmux',
    ['display-message', '-p', '-t', target, '#{pane_id}\t#{pane_pid}'],
    { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
  const [paneId, panePidText, ...extra] = pane.split('\t');
  if (!/^%\d+$/.test(paneId || '') || !/^\d+$/.test(panePidText || '') || extra.length) {
    throw new Error('Could not resolve one exact tmux pane');
  }

  const processes = parseProcessTable(execFileSync(
    'ps',
    ['-eo', 'pid=,ppid=,pgid=,tpgid=,comm='],
    { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] },
  ));
  const agent = findForegroundAgent({ panePid: Number(panePidText), cliType, processes });
  if (!agent) throw new Error('Could not verify the expected foreground agent process');

  const screen = execFileSync(
    'tmux',
    ['capture-pane', '-p', '-J', '-t', paneId],
    { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return {
    paneId,
    agentPid: agent.pid,
    agentStartTime: processStartTime(agent.pid),
    cliType,
    screen,
  };
}

export function createTmuxVoiceSender() {
  return {
    async write({ paneId, cliType, text }) {
      if (!/^%\d+$/.test(paneId || '')) throw new Error('Invalid inspected tmux pane');
      if (cliType === 'codex') {
        execFileSync('tmux', ['send-keys', '-t', paneId, '-l', '--', text], { timeout: 10_000 });
        return;
      }
      const buffer = `cc-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      execFileSync('tmux', ['load-buffer', '-b', buffer, '-'], { input: text, timeout: 10_000 });
      execFileSync('tmux', ['paste-buffer', '-t', paneId, '-b', buffer, '-d'], { timeout: 10_000 });
    },
    async submit({ paneId }) {
      if (!/^%\d+$/.test(paneId || '')) throw new Error('Invalid inspected tmux pane');
      execFileSync('tmux', ['send-keys', '-t', paneId, 'Enter'], { timeout: 10_000 });
    },
  };
}
