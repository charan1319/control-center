import { useState, useEffect, useCallback } from 'react';
import { api } from '../api';
import type { PlanLimits } from '../types';

export interface LimitsState {
  claude?: PlanLimits;
  codex?: PlanLimits;
}

// Plan usage for both CLIs. Shared, because the header shows this two ways —
// inline on a wide screen, behind a button on a phone — and they must not each
// keep their own copy or their own poll.
//
// `intervalMs` is how often to refetch; the server caches for a minute, so a
// faster poll here costs nothing upstream.
export function useLimits(intervalMs = 300_000) {
  const [data, setData] = useState<LimitsState | null>(null);
  const [loading, setLoading] = useState(false);

  const reload = useCallback(() => {
    setLoading(true);
    return api.getLimits()
      .then(d => setData(d))
      .catch(() => setData(null))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    reload();
    const t = setInterval(reload, intervalMs);
    return () => clearInterval(t);
  }, [reload, intervalMs]);

  const all = [...(data?.claude?.limits || []), ...(data?.codex?.limits || [])];
  // The worst window is the one that will stop you, so it speaks for the rest.
  const peak = all.length ? Math.max(...all.map(l => l.percent)) : null;

  return { data, loading, reload, peak };
}

export function limitSeverity(percent: number): 'normal' | 'warning' | 'exhausted' {
  return percent >= 100 ? 'exhausted' : percent >= 80 ? 'warning' : 'normal';
}

// Minutes are kept for anything under a day: "3h" for a window that comes back
// in 3h 55m is the wrong answer to the only question being asked, and rounding
// to the hour was also capable of saying "24h". Past a day the minutes are
// noise, so days stand alone.
export function resetsIn(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resets now';
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return 'resets in <1m'; // rather than the "0m" the rounding gives
  if (mins < 60) return `resets in ${mins}m`;
  if (mins < 1440) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `resets in ${h}h ${m}m` : `resets in ${h}h`;
  }
  return `resets in ${Math.round(mins / 1440)}d`;
}
