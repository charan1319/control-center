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

// Work happening inside this session. A subagent has no card of its own, so
// without this the chat gives no sign that three agents are off doing things on
// its behalf — the only trace is a task-notification once each one finishes.
// Finished ones are deliberately absent: their summaries are already in the
// transcript above.
export function RunningAgents({ sessionId }: { sessionId: string }) {
  const [agents, setAgents] = useState<RunningSubagent[]>([]);
  const [open, setOpen] = useState(true);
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
      .then(r => { if (!cancelled) setAgents(r.subagents); })
      .catch(() => { if (!cancelled) setAgents([]); });
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    const cancel = refresh();
    if (!subagentSignal) return cancel;
    const t = setInterval(refresh, 5000);
    return () => { cancel(); clearInterval(t); };
  }, [refresh, subagentSignal]);

  if (agents.length === 0) return null;

  return (
    <div className="running-agents">
      <button
        type="button"
        className="running-agents-head"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
      >
        <span className="running-agents-dot" aria-hidden="true" />
        <span className="running-agents-count">
          {agents.length} agent{agents.length !== 1 ? 's' : ''} working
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
