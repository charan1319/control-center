import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../api';
import { useToast } from './Toast';
import type { UsageSummary } from '../types';
import './UsagePanel.css';

interface UsagePanelProps {
  onClose: () => void;
  onSelectSession: (id: string) => void;
}

const RANGES: Array<{ label: string; days: number }> = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'All time', days: 0 },
];

function fmtUsd(n: number): string {
  if (n >= 100) return `$${n.toFixed(0)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

function fmtTokens(n: number): string {
  // Thresholds sit where the smaller unit would round up to "1000": 999,999
  // reads "1.0M", not "1000K".
  if (n >= 999_950_000) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 999_500) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 999.5) return `${(n / 1e3).toFixed(0)}K`;
  return `${n}`;
}

function fmtAgo(iso: string | null): string {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return 'unknown';
  const min = Math.round(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

function fmtDay(day: string): string {
  // The server groups by UTC date; render the same calendar day (no TZ shift).
  const d = new Date(day + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function UsagePanel({ onClose, onSelectSession }: UsagePanelProps) {
  const { showToast } = useToast();
  const [days, setDays] = useState(30);
  const [data, setData] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Only the latest request may update the view: a slow response for a range
  // the user has since switched away from must not overwrite the current one.
  const loadSeq = useRef(0);
  const load = useCallback(async (d: number) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const result = await api.getUsage(d);
      if (seq !== loadSeq.current) return;
      setData(result);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      showToast(`Failed to load usage: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [showToast]);

  useEffect(() => { load(days); }, [days, load]);

  const handleRefreshPrices = useCallback(async () => {
    setRefreshing(true);
    try {
      const r = await api.refreshPricing();
      showToast(r.refreshed ? 'Prices updated from the live table' : 'Prices already current', r.refreshed ? 'success' : 'info');
      await load(days);
    } catch (err) {
      showToast(`Price refresh failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRefreshing(false);
    }
  }, [days, load, showToast]);

  const maxDayCost = useMemo(
    () => (data ? Math.max(1e-9, ...data.byDay.map(d => d.costUsd)) : 1),
    [data]
  );

  return (
    <div className="usage-view">
      <div className="usage-header">
        <h2>Cost &amp; Tokens</h2>
        <button type="button" className="usage-close" onClick={onClose} title="Close" aria-label="Close cost view">
          {'×'}
        </button>
      </div>

      <div className="usage-controls">
        {/* A filter, not tabs: toggle buttons need no arrow-key pattern */}
        <div className="usage-range" role="group" aria-label="Time range">
          {RANGES.map(r => (
            <button
              key={r.days}
              type="button"
              aria-pressed={days === r.days}
              className={`usage-range-btn${days === r.days ? ' active' : ''}`}
              onClick={() => setDays(r.days)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {loading && !data ? (
        <div className="usage-loading" role="status">Loading usage…</div>
      ) : !data ? (
        <div className="usage-empty">No usage data.</div>
      ) : (
        <div className="usage-body">
          <div className="usage-totals">
            <div className="usage-total-cost">
              <span className="usage-total-value">{fmtUsd(data.totals.costUsd)}</span>
              <span className="usage-total-label">estimated spend</span>
            </div>
            <div className="usage-total-tokens">
              <span className="usage-total-value">{fmtTokens(data.totals.tokens.total)}</span>
              <span className="usage-total-label">tokens</span>
            </div>
          </div>

          {data.totals.unpricedSessions > 0 && (
            <div className="usage-warn" role="status">
              {data.totals.unpricedSessions} session{data.totals.unpricedSessions === 1 ? '' : 's'} use a model with no
              known price: their tokens are counted but their cost is not. Add rates in <code>data/pricing-overrides.json</code>.
            </div>
          )}

          {data.byDay.length > 0 && (
            <section className="usage-section" aria-labelledby="usage-byday">
              <h3 id="usage-byday">By day <span className="usage-h-note">(UTC days)</span></h3>
              <div className="usage-bars">
                {data.byDay.map(d => (
                  <div key={d.day} className="usage-bar-row">
                    <span className="usage-bar-day">{fmtDay(d.day)}</span>
                    <span className="usage-bar-track">
                      <span className="usage-bar-fill" style={{ width: `${Math.max(2, (d.costUsd / maxDayCost) * 100)}%` }} />
                    </span>
                    <span className="usage-bar-cost">{fmtUsd(d.costUsd)}</span>
                    <span className="usage-bar-tokens">{fmtTokens(d.tokens)}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {data.byModel.length > 0 && (
            <section className="usage-section" aria-labelledby="usage-bymodel">
              <h3 id="usage-bymodel">By model</h3>
              <table className="usage-table">
                <thead>
                  <tr><th>Model</th><th>Sessions</th><th className="num">Tokens</th><th className="num">Cost</th></tr>
                </thead>
                <tbody>
                  {data.byModel.map(m => (
                    <tr key={m.model}>
                      <td>
                        <span className={`usage-cli usage-cli-${m.cli_type}`}>{m.cli_type}</span>
                        {m.model}{!m.priced && <span className="usage-unpriced" title="No known price for this model"> (unpriced)</span>}
                      </td>
                      <td>{m.sessions}</td>
                      <td className="num">{fmtTokens(m.tokens)}</td>
                      <td className="num">{fmtUsd(m.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {data.topSessions.length > 0 && (
            <section className="usage-section" aria-labelledby="usage-top">
              <h3 id="usage-top">Most expensive sessions</h3>
              <div className="usage-sessions">
                {data.topSessions.map(s => (
                  <button
                    key={s.session_id}
                    type="button"
                    className="usage-session-row"
                    onClick={() => onSelectSession(s.session_id)}
                    title="Open this session"
                  >
                    <span className="usage-session-label">{s.label || s.session_id.slice(0, 12)}</span>
                    {s.project && <span className="usage-session-project">{s.project}</span>}
                    <span className="usage-session-tokens">{fmtTokens(s.tokens)}</span>
                    <span className="usage-session-cost">{fmtUsd(s.costUsd)}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <div className="usage-footer">
            <span className="usage-pricing-src">
              Prices: {data.pricing.modelCount} models, updated {fmtAgo(data.pricing.fetchedAt)}
              {data.pricing.overrides ? ` · ${data.pricing.overrides} local override${data.pricing.overrides === 1 ? '' : 's'}` : ''}
            </span>
            <button type="button" className="usage-refresh-btn" onClick={handleRefreshPrices} disabled={refreshing}>
              {refreshing ? 'Refreshing…' : 'Refresh prices'}
            </button>
          </div>
          <p className="usage-note">
            Estimated from transcript token counts at public list prices; cached input is billed at its lower rate.
            Actual billing may differ.
          </p>
        </div>
      )}
    </div>
  );
}
