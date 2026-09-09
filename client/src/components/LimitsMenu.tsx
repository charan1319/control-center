import { useState, useEffect, useRef, useCallback } from 'react';
import { api } from '../api';
import { useEscape } from '../hooks/useEscape';
import type { PlanLimits } from '../types';
import './LimitsMenu.css';

function resetsIn(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resets now';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `resets in ${hours}h`;
  return `resets in ${Math.round(hours / 24)}d`;
}

// The worst window decides what the button says: the point of a summary is to
// show the one that will stop you.
function worst(all: { percent: number }[]): number | null {
  return all.length ? Math.max(...all.map(l => l.percent)) : null;
}

function severityOf(percent: number): string {
  return percent >= 100 ? 'exhausted' : percent >= 80 ? 'warning' : 'normal';
}

function Bar({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <span className={`limit-bar limit-${severityOf(percent)}`} aria-hidden="true">
      <span className="limit-bar-fill" style={{ width: `${clamped}%` }} />
    </span>
  );
}

function CliLimits({ name, data }: { name: string; data: PlanLimits | undefined }) {
  return (
    <div className="limits-cli">
      <div className="limits-cli-name">
        {name}
        {data?.plan && <span className="limits-plan">{data.plan}</span>}
      </div>

      {data?.limits?.length ? (
        <ul className="limits-rows">
          {data.limits.map(l => (
            <li key={`${l.kind}-${l.label}`} className="limits-row">
              <span className="limits-label" title={l.label}>{l.label}</span>
              <Bar percent={l.percent} />
              <span className={`limits-percent limit-${severityOf(l.percent)}`}>{l.percent}%</span>
              <span className="limits-reset">{resetsIn(l.resetsAt)}</span>
            </li>
          ))}
        </ul>
      ) : (
        // Never a fake gauge: say what is actually known.
        <div className="limits-none">
          {data?.local
            ? `${data.local.hit ? 'Limit was reached' : 'Limit reported'} (${data.local.label}) · ${resetsIn(data.local.resetsAt)}`
            : data?.error || 'no usage data'}
        </div>
      )}

      {data?.limits?.length && data.error ? <div className="limits-note">{data.error}</div> : null}
      {!data?.limits?.length && data?.local && data?.error ? <div className="limits-note">{data.error}</div> : null}
    </div>
  );
}

// Plan usage for both CLIs. Opened from the header, because the question it
// answers — "how much have I got left?" — is asked about the machine, not about
// any one session.
export function LimitsMenu() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ claude?: PlanLimits; codex?: PlanLimits } | null>(null);
  const [loading, setLoading] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  // Measured rather than anchored in CSS. The header scrolls sideways on a
  // phone, so a panel positioned against the button's right edge ran 185px off
  // the left of the screen with its labels cut off. Fixed to the viewport and
  // clamped to it, this cannot happen at any width, and it also escapes any
  // ancestor that clips overflow.
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    api.getLimits()
      .then(setData)
      .catch(() => setData(null))
      .finally(() => setLoading(false));
  }, []);

  // Fetched once up front so the button can carry the number, then refreshed
  // while the menu is open and every few minutes otherwise. The server caches
  // for a minute, so this costs one upstream call at most.
  useEffect(() => {
    load();
    const t = setInterval(load, open ? 60_000 : 300_000);
    return () => clearInterval(t);
  }, [load, open]);

  const place = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(360, window.innerWidth - margin * 2);
    const left = Math.max(margin, Math.min(r.right - width, window.innerWidth - width - margin));
    setPos({ top: r.bottom + 6, left, width });
  }, []);

  useEffect(() => {
    if (!open) return;
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  useEscape(() => setOpen(false), open);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const all = [...(data?.claude?.limits || []), ...(data?.codex?.limits || [])];
  const peak = worst(all);

  return (
    <div className="limits-menu" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={`btn-limits${peak !== null ? ` limit-${severityOf(peak)}` : ''}`}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-haspopup="true"
        title="Plan usage for Claude Code and Codex"
      >
        Limits{peak !== null ? ` ${peak}%` : ''}
      </button>

      {open && (
        <div
          className="limits-panel"
          role="dialog"
          aria-label="Plan usage"
          style={pos ? { top: pos.top, left: pos.left, width: pos.width } : { visibility: 'hidden' }}
        >
          <CliLimits name="Claude Code" data={data?.claude} />
          <CliLimits name="Codex" data={data?.codex} />
          <div className="limits-foot">
            {loading ? 'refreshing…' : 'percent of each window used'}
          </div>
        </div>
      )}
    </div>
  );
}
