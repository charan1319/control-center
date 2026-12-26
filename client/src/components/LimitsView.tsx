import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useNow } from '../hooks/useNow';
import { resetsIn } from '../hooks/useLimits';
import { useToast } from './Toast';
import type {
  LimitHistory, LimitHistoryPoint, LimitProvider, LimitProviderSnapshot, LimitSnapshot, LimitSource, LimitWindowReading,
} from '../types';
// The bar and its severity colours are the header's.
import './LimitsMenu.css';
import './LimitsView.css';

interface LimitsViewProps {
  onClose: () => void;
}

type Provider = LimitProvider;

// Gemini is the Google account's quota, read through Antigravity CLI. Its card
// is only shown on a server that reads it (see the render below).
const PROVIDERS: Array<{ id: Provider; name: string }> = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini' },
];

const CHECK_HINT: Record<Provider, string> = {
  claude: 'Runs one tiny claude -p request, which counts against your plan',
  codex: 'Asks codex app-server; uses none of your plan',
  gemini: 'Asks agy usage (Antigravity CLI); uses none of your quota',
};

const SOURCE_LABEL: Record<LimitSource, string> = {
  statusline: 'Claude Code status line',
  headless: 'headless check',
  'app-server': 'codex app-server',
  rollout: 'Codex session file',
  'usage-endpoint': 'usage endpoint (header reader)',
  'agy-usage': 'agy usage (Antigravity CLI)',
};

function ago(iso: string | null, now: number): string {
  if (!iso) return 'never';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return min % 60 && hours < 6 ? `${hours}h ${min % 60}m ago` : `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// The countdown says how long; this says when, for planning around it.
function clockTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function shortDate(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// The line a window has followed since it opened, against the straight line
// that would spend it exactly by the reset. Above the diagonal is ahead of pace.
function WindowChart({ win, points, now }: { win: LimitWindowReading; points: LimitHistoryPoint[]; now: number }) {
  const end = win.resetsAt ? Date.parse(win.resetsAt) : NaN;
  if (!Number.isFinite(end) || !win.windowMinutes) return null;
  const start = end - win.windowMinutes * 60_000;
  const W = 300;
  const H = 56;
  const x = (t: number) => Math.max(0, Math.min(W, ((t - start) / (end - start)) * W));
  const y = (percent: number) => H - (Math.max(0, Math.min(100, percent)) / 100) * H;

  // Only this window's readings: an earlier window's numbers belong to a
  // different line.
  const inWindow = points
    .filter(point => !point.resetsAt || Math.abs(Date.parse(point.resetsAt) - end) <= 120_000)
    .map(point => ({ t: Date.parse(point.t), percent: point.percent }))
    .filter(point => Number.isFinite(point.t) && point.t >= start && point.t <= end);
  if (inWindow.length === 0) return null;

  // Usage is flat between readings and steps up at each one. The line starts
  // at the first reading: before it, nothing was being recorded, and a line
  // along the floor would claim the window sat at zero.
  let last = inWindow[0].percent;
  let path = `M${x(inWindow[0].t).toFixed(1)},${y(last).toFixed(1)}`;
  for (const point of inWindow.slice(1)) {
    path += ` L${x(point.t).toFixed(1)},${y(last).toFixed(1)} L${x(point.t).toFixed(1)},${y(point.percent).toFixed(1)}`;
    last = point.percent;
  }
  const lastX = x(inWindow[inWindow.length - 1].t);
  const lastY = y(last);
  const nowX = x(Math.min(now, end));

  return (
    <svg
      className={`lv-chart limit-${win.severity}`}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${win.label} window so far: ${win.percent}% used`}
    >
      <line className="lv-chart-even" x1="0" y1={H} x2={W} y2="0" />
      <path className="lv-chart-line" d={path} />
      {/* Past the last reading nothing is known, so the line stops there. */}
      {nowX > lastX + 1 && <line className="lv-chart-unknown" x1={lastX} y1={lastY} x2={nowX} y2={lastY} />}
      <line className="lv-chart-now" x1={nowX} y1="0" x2={nowX} y2={H} />
      {/* The latest reading. A zero-length round-capped stroke stays a dot
          however the chart is stretched; a circle would not. */}
      <line className="lv-chart-dot" x1={lastX} y1={lastY} x2={lastX} y2={lastY} />
    </svg>
  );
}

function WindowRow({ win, points, now }: { win: LimitWindowReading; points: LimitHistoryPoint[]; now: number }) {
  const clamped = Math.max(0, Math.min(100, win.percent));
  const shown = Number.isInteger(win.percent) ? win.percent : win.percent.toFixed(1);
  const pace = win.pace;
  // Only worth a warning colour when the window would actually run out.
  const paceClass = pace && pace.projectedPercent > 100 ? ' lv-pace-over' : '';

  return (
    <li className={`lv-window${win.expired ? ' lv-window-expired' : ''}`}>
      <div className="lv-window-head">
        <span className="lv-window-label">{win.label}</span>
        <span className={`lv-window-percent limit-${win.severity}`}>{shown}%</span>
      </div>
      <span className={`limit-bar lv-bar limit-${win.severity}`} aria-hidden="true">
        <span className="limit-bar-fill" style={{ width: `${clamped}%` }} />
      </span>
      <div className="lv-window-meta">
        {win.expired ? (
          <span className="lv-expired">Reset {clockTime(win.resetsAt)}; no reading since.</span>
        ) : (
          <span>
            {win.resetsAt ? `${resetsIn(win.resetsAt)} (${clockTime(win.resetsAt)})` : 'reset time unknown'}
          </span>
        )}
        {!win.expired && pace && (
          <span
            className={`lv-pace${paceClass}`}
            title={`${pace.elapsedPercent}% of the window had passed when this was read`}
          >
            on pace for {pace.projectedPercent}% by reset
          </span>
        )}
      </div>
      {!win.expired && <WindowChart win={win} points={points} now={now} />}
    </li>
  );
}

function providerNotes(id: Provider, data: LimitProviderSnapshot, now: number): string[] {
  const notes: string[] = [];
  if (id === 'claude') {
    const line = data.statusline;
    const quiet = !line?.seenAt || now - Date.parse(line.seenAt) > 24 * 3_600_000;
    if (quiet) {
      notes.push('Claude Code\u2019s status line is not reporting. Turn it on with install.sh, or the commands under \u201cPlan limits\u201d in SETUP.md, to get a reading after every reply.');
    } else if (!line?.reporting) {
      notes.push('The status line is installed but has no limits to report yet. Claude Code sends them after a session\u2019s first reply, on Pro, Max and Ultra plans.');
    }
    if (data.check.error) notes.push(`Headless check: ${data.check.error}`);
    else if (!data.check.enabled) notes.push('Scheduled Claude checks are off, so readings arrive only while Claude Code runs on this machine.');
  } else if (id === 'gemini') {
    if (data.check.error) {
      notes.push(data.windows.length > 0
        ? `Last check failed (${data.check.error}). These numbers are from the check before it.`
        : `Gemini: ${data.check.error}`);
    } else if (data.windows.length === 0) {
      notes.push('Gemini quota is read from the Antigravity CLI signed in on this server. The first check runs shortly after the server starts.');
    }
  } else {
    if (data.check.error) {
      notes.push(data.windows.length > 0 && data.check.via === 'rollout'
        ? `Live read failed (${data.check.error}). These numbers are from the last Codex session on this machine.`
        : `Codex: ${data.check.error}`);
    }
  }
  return notes;
}

function ProviderCard({
  id, name, data, history, now, checking, onCheck,
}: {
  id: Provider;
  name: string;
  data: LimitProviderSnapshot;
  history: Record<string, LimitHistoryPoint[]>;
  now: number;
  checking: boolean;
  onCheck: (id: Provider) => void;
}) {
  const sources = [...new Set(data.windows.filter(w => !w.expired).map(w => SOURCE_LABEL[w.source] || w.source))];
  const notes = providerNotes(id, data, now);
  const resets = data.resetCredits;

  return (
    <section className="lv-card" aria-labelledby={`lv-${id}`}>
      <div className="lv-card-head">
        <h3 id={`lv-${id}`}>
          {name}
          {data.plan && <span className="limits-plan">{data.plan}</span>}
        </h3>
        <button
          type="button"
          className="lv-check-btn"
          onClick={() => onCheck(id)}
          disabled={checking}
          title={CHECK_HINT[id]}
        >
          {checking ? 'Checking…' : 'Check now'}
        </button>
      </div>

      {data.windows.length > 0 ? (
        <>
          <div className={`lv-read${data.stale ? ' lv-read-stale' : ''}`}>
            Read {ago(data.measuredAt, now)}
            {sources.length > 0 && ` · from ${sources.join(' and ')}`}
            {data.stale && ' · may be out of date'}
          </div>
          <ul className="lv-windows">
            {data.windows.map(reading => (
              <WindowRow key={reading.key} win={reading} points={history[reading.key] || []} now={now} />
            ))}
          </ul>
        </>
      ) : (
        // Never a fake gauge: say what is actually known.
        <div className="lv-none">No reading yet.</div>
      )}

      {resets && (
        <div className="lv-resets">
          {resets.available === 0
            ? 'No banked resets'
            : `${resets.available} banked reset${resets.available === 1 ? '' : 's'} available`}
          {resets.available > 0 && resets.nextExpiresAt && ` · next expires ${shortDate(resets.nextExpiresAt)}`}
        </div>
      )}
      {data.credits && (
        <div className="lv-resets">
          {data.credits.unlimited ? 'Credits: unlimited' : data.credits.balance ? `Credits: ${data.credits.balance}` : 'Credits available'}
        </div>
      )}

      {id === 'claude' && data.check.enabled && data.check.waiting && data.windows.length > 0 && (
        <div className="lv-note lv-note-quiet">No headless check due: {data.check.waiting}.</div>
      )}
      {notes.map(note => <div key={note} className="lv-note">{note}</div>)}
    </section>
  );
}

// The kept plan limits for each CLI: each window with when it was read and
// from what, how it compares with an even pace, and when it resets. The header
// answers "how much is left?"; this is for "can I trust that number, and will
// it last?".
export function LimitsView({ onClose }: LimitsViewProps) {
  const { showToast } = useToast();
  const now = useNow();
  const [snapshot, setSnapshot] = useState<LimitSnapshot | null>(null);
  const [history, setHistory] = useState<LimitHistory | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [checking, setChecking] = useState<Provider | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const [snap, hist] = await Promise.all([api.getLimitSnapshot(), api.getLimitHistory(168)]);
      if (!mounted.current) return;
      setSnapshot(snap);
      setHistory(hist);
      setFailed(null);
    } catch (err) {
      if (mounted.current) setFailed(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // The server takes the readings on its own schedule; this only re-reads what
  // it holds, so once a minute costs nothing upstream.
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 60_000);
    return () => clearInterval(timer);
  }, [load]);

  const handleCheck = useCallback(async (provider: Provider) => {
    setChecking(provider);
    try {
      const { results, snapshot: next } = await api.checkLimits(provider);
      if (!mounted.current) return;
      setSnapshot(next);
      const result = results[provider];
      const name = provider === 'claude' ? 'Claude' : provider === 'codex' ? 'Codex' : 'Gemini';
      if (result?.ok) showToast(`${name} limits updated`, 'success');
      else showToast(`${name}: ${result?.skipped || result?.error || 'no reading'}`, result?.skipped ? 'info' : 'error');
      api.getLimitHistory(168).then(hist => { if (mounted.current) setHistory(hist); }).catch(() => {});
    } catch (err) {
      showToast(`Check failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      if (mounted.current) setChecking(null);
    }
  }, [showToast]);

  const schedule = useMemo(() => {
    if (!snapshot) return '';
    const { checkMinutes, claudeProbe, claudeStaleMinutes, geminiUsage } = snapshot.settings;
    if (checkMinutes <= 0) return 'Scheduled checks are off (CC_LIMITS_CHECK_MINUTES=0).';
    const claude = claudeProbe
      ? `A Claude check sends one tiny request, and only when no reading is newer than ${claudeStaleMinutes} min.`
      : 'Claude is never checked by request (CC_LIMITS_CLAUDE_PROBE=false).';
    const free = geminiUsage ? 'Codex and Gemini checks use none of your plan.' : 'A Codex check uses none of your plan.';
    return `Checked every ${checkMinutes} min. ${free} ${claude}`;
  }, [snapshot]);

  // Gemini has a card only where the server reads it, or still holds a reading
  // from when it did: most servers have no Antigravity CLI, and an empty card
  // would be a standing question. The first test also covers a server that has
  // not been restarted since this client was built and sends no Gemini at all.
  const shown = PROVIDERS.filter(({ id }) => {
    const data = snapshot?.providers[id];
    return !!data && (id !== 'gemini' || snapshot?.settings.geminiUsage === true || data.windows.length > 0);
  });

  return (
    <div className="usage-view limits-view">
      <div className="usage-header">
        <h2>Plan limits</h2>
        <button type="button" className="usage-close" onClick={onClose} title="Close" aria-label="Close limits view">
          {'×'}
        </button>
      </div>

      {!snapshot ? (
        failed
          ? <div className="usage-empty" role="alert">Could not load plan limits: {failed}</div>
          : <div className="usage-loading" role="status">Loading plan limits…</div>
      ) : (
        <div className="lv-body">
          {failed && <div className="lv-note" role="status">Could not refresh: {failed}</div>}
          <div className="lv-cards">
            {shown.map(({ id, name }) => (
              <ProviderCard
                key={id}
                id={id}
                name={name}
                data={snapshot.providers[id]}
                history={history?.providers[id] || {}}
                now={now}
                checking={checking === id}
                onCheck={handleCheck}
              />
            ))}
          </div>
          <p className="usage-note">
            {schedule} The dashed line in each chart is an even pace: above it, the window runs out before it resets.
            Percentages are of each window used, as the CLIs report them.
          </p>
        </div>
      )}
    </div>
  );
}
