import { useEffect, useState, useCallback } from 'react';
import { api } from '../api';
import { useWebSocket } from '../hooks/useWebSocket';
import type { RunningSubagent } from '../types';
import './RunningAgents.css';

function formatRunning(seconds: number | null): string {
  if (seconds == null) return '';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Remembered per browser, because whether this list is wanted open is a
// preference, not something to re-decide on every visit.
const OPEN_KEY = 'cc-running-agents-open';
// Above this many, it opens collapsed: a fan-out of six would otherwise take
// over the chat before anyone had asked to see it.
const AUTO_COLLAPSE_ABOVE = 2;

function readOpenPref(): boolean | null {
  try {
    const v = localStorage.getItem(OPEN_KEY);
    return v === null ? null : v === '1';
  } catch { return null; } // private mode, or site data blocked
}

// Work happening inside this session. A subagent has no card of its own, so
// without this the chat gives no sign that three agents are off doing things on
// its behalf — the only trace is a task-notification once each one finishes.
// Finished ones are deliberately absent: their summaries are already in the
// transcript above. So are ones that stopped writing: a crash takes a subagent
// without a stop event, and listing it as "working" for hours was the bug this
// view had.
export function RunningAgents({ sessionId }: { sessionId: string }) {
  const [agents, setAgents] = useState<RunningSubagent[]>([]);
  const [stalled, setStalled] = useState(0);
  const [openPref, setOpenPref] = useState<boolean | null>(() => readOpenPref());
  const { sessions } = useWebSocket();

  // The WS reports subagent starts and stops, but not what they are doing, so
  // the details are polled — only while at least one is running, and the poll
  // restarts whenever the session's rows change so a start is picked up at once.
  const subagentSignal = sessions
    .filter(s => s.parent_session_id === sessionId && s.status !== 'stopped')
    .map(s => s.session_id)
    .sort()
    .join(',');

  const refresh = useCallback(() => {
    let cancelled = false;
    api.getSubagents(sessionId)
      .then(r => { if (!cancelled) { setAgents(r.subagents); setStalled(r.stalled ?? 0); } })
      .catch(() => { if (!cancelled) { setAgents([]); setStalled(0); } });
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    const cancel = refresh();
    if (!subagentSignal) return cancel;
    const t = setInterval(refresh, 5000);
    return () => { cancel(); clearInterval(t); };
  }, [refresh, subagentSignal]);

  if (agents.length === 0) return null;

  // No stored choice yet: open for one or two, collapsed for a crowd.
  const open = openPref ?? agents.length <= AUTO_COLLAPSE_ABOVE;
  const toggle = () => {
    const next = !open;
    setOpenPref(next);
    try { localStorage.setItem(OPEN_KEY, next ? '1' : '0'); } catch { /* nothing to remember with */ }
  };

  return (
    <div className="running-agents">
      <button
        type="button"
        className="running-agents-head"
        onClick={toggle}
        aria-expanded={open}
      >
        <span className="running-agents-dot" aria-hidden="true" />
        <span className="running-agents-count">
          {agents.length} agent{agents.length !== 1 ? 's' : ''} working
          {stalled > 0 && (
            <span className="running-agents-stalled">
              {' · '}{stalled} stopped reporting
            </span>
          )}
        </span>
        <span className="running-agents-toggle" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <ul className="running-agents-list">
          {agents.map(a => (
            <li key={a.session_id} className="running-agent">
              <div className="running-agent-top">
                <span className="running-agent-task" title={a.task || undefined}>
                  {a.task || 'Starting…'}
                </span>
                <span className="running-agent-time">{formatRunning(a.running_seconds)}</span>
              </div>
              {a.activity && (
                <div className="running-agent-activity">
                  {a.activity.tool && <span className="running-agent-tool">{a.activity.tool}</span>}
                  <span className="running-agent-detail">{a.activity.detail}</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
