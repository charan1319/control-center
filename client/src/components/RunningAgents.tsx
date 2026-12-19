import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useWebSocket } from '../hooks/useWebSocket';
import './RunningAgents.css';

type ModelSource = 'transcript' | 'metadata' | 'index' | 'registration' | null;

// Kept local until all servers expose model_source. Older servers simply
// render an explicit unknown provenance instead of implying the launch model
// was the model that ran.
type VisibleRunningSubagent = {
  session_id: string;
  model: string | null;
  model_source?: ModelSource;
  started_at: string | null;
  running_seconds: number | null;
  task: string;
  activity: { tool: string; detail: string } | null;
};

function modelSourceTitle(source: ModelSource | undefined): string {
  switch (source) {
    case 'transcript': return 'Model reported by this agent’s own transcript';
    case 'metadata': return 'Model from this agent’s metadata; no transcript report yet';
    case 'index': return 'Model from the Codex thread index; no transcript report yet';
    case 'registration': return 'Registered launch model; no transcript report yet';
    default: return 'This agent has not reported its model';
  }
}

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
  const [openPref, setOpenPref] = useState<boolean | null>(() => readOpenPref());
  const { sessions } = useWebSocket();

  // Count transitions and repeated zero snapshots supersede older requests.
  // HTTP started after a snapshot can discover new work even when its count
  // was zero. An unchanged positive count also arrives on ordinary heartbeat
  // clones, so it must not revive workers after a newer HTTP empty response.
  // Hook rows are a compatibility fallback for servers without verified counts.
  const parent = sessions.find(s => s.session_id === sessionId);
  const verifiedCount = parent?.running_subagents;
  const subagentSignal = verifiedCount !== undefined
    ? `working:${verifiedCount}`
    : sessions
    .filter(s => s.parent_session_id === sessionId && s.status !== 'stopped')
    .map(s => s.session_id)
    .sort()
    .join(',');
  const snapshotCount = verifiedCount ?? (subagentSignal ? subagentSignal.split(',').length : 0);
  const snapshotRef = useRef({ sessionId, parent, subagentSignal, count: snapshotCount, generation: 0, retainFrom: 0 });
  if (snapshotRef.current.sessionId !== sessionId || snapshotRef.current.subagentSignal !== subagentSignal || (snapshotCount === 0 && snapshotRef.current.parent !== parent)) {
    const previous = snapshotRef.current;
    const generation = previous.generation + 1;
    const resetRows = previous.sessionId !== sessionId || previous.count !== snapshotCount || snapshotCount === 0;
    snapshotRef.current = { sessionId, parent, subagentSignal, count: snapshotCount, generation, retainFrom: resetRows ? generation : previous.retainFrom };
  }
  type Details = {
    sessionId: string;
    generation: number;
    agents: VisibleRunningSubagent[];
    stalled: number;
    fetched: boolean;
    error: boolean;
  };
  const [details, setDetails] = useState<Details | null>(null);
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const refreshRef = useRef<(() => void) | null>(null);

  // Keep one request and one timer per selected session. Snapshot changes can
  // request another refresh without repeatedly resetting the polling timer.
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let requestedSnapshot = snapshotRef.current;
    let refreshAgain = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (cancelled || snapshotRef.current.sessionId !== sessionId) return;
      if (inFlight) {
        if (requestedSnapshot !== snapshotRef.current) refreshAgain = true;
        return;
      }
      clearTimeout(timer);
      inFlight = true;
      requestedSnapshot = snapshotRef.current;
      const request = requestedSnapshot;
      try {
        const r = await api.getSubagents(sessionId);
        if (!cancelled && request === snapshotRef.current) {
          const next = { sessionId, generation: request.generation, agents: r.subagents, stalled: r.stalled ?? 0, fetched: true, error: false };
          detailsRef.current = next;
          setDetails(next);
        }
      } catch {
        if (!cancelled && request === snapshotRef.current) {
          const previous = detailsRef.current;
          const retain = previous?.sessionId === sessionId && previous.generation >= request.retainFrom && (previous.generation === request.generation || (request.count > 0 && previous.agents.length === request.count));
          const next = {
            sessionId, generation: request.generation,
            agents: retain ? previous.agents : [], stalled: retain ? previous.stalled : 0,
            fetched: retain ? previous.fetched : false, error: true,
          };
          detailsRef.current = next;
          setDetails(next);
        }
      } finally {
        inFlight = false;
        if (!cancelled) {
          if (refreshAgain || request !== snapshotRef.current) {
            refreshAgain = false;
            void refresh();
          } else {
            const current = detailsRef.current;
            const working = snapshotRef.current.count > 0 || (current?.generation === snapshotRef.current.generation && current.agents.length > 0);
            timer = setTimeout(refresh, working ? 5000 : 15000);
          }
        }
      }
    };
    refreshRef.current = refresh;
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (refreshRef.current === refresh) refreshRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => { refreshRef.current?.(); }, [sessionId, parent, subagentSignal]);

  // Scope details at render time, so switching sessions or receiving zero
  // hides old rows before an effect or another HTTP response can run. Keep
  // already verified rows across unchanged positive counts while refreshing.
  const sameSession = details?.sessionId === sessionId;
  const current = sameSession && details.generation === snapshotRef.current.generation;
  const retainRows = sameSession && details.generation >= snapshotRef.current.retainFrom && snapshotCount > 0 && details.fetched && details.agents.length === snapshotCount;
  const agents = current || retainRows ? details.agents : [];
  const stalled = current || retainRows ? details.stalled : 0;
  const count = current && details.fetched ? agents.length : snapshotCount;
  const error = (current || retainRows) && details.error;

  if (count === 0) return null;

  // No stored choice yet: open for one or two, collapsed for a crowd.
  const open = openPref ?? count <= AUTO_COLLAPSE_ABOVE;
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
          {count} agent{count !== 1 ? 's' : ''} working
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
          {(error || agents.length === 0) && (
            <li className="running-agent-detail" role="status">
              {error ? (agents.length > 0 ? 'Agent details may be out of date; retrying…' : 'Agent details unavailable; retrying…') : 'Loading agent details…'}
            </li>
          )}
          {agents.map(a => (
            <li key={a.session_id} className="running-agent">
              <div className="running-agent-top">
                <span className="running-agent-task" title={a.task || undefined}>
                  {a.task || 'Starting…'}
                </span>
                <span
                  className={`running-agent-model${a.model ? '' : ' running-agent-model-unknown'}`}
                  title={modelSourceTitle(a.model_source)}
                >
                  {a.model || 'model unknown'}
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
