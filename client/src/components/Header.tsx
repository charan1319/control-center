import { useCallback, useMemo } from 'react';
import { useWebSocket } from '../hooks/useWebSocket';
import { LimitsMenu } from './LimitsMenu';
import { LimitsInline } from './LimitsInline';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useSessions } from '../hooks/useSessions';
import { useApi } from '../hooks/useApi';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { api } from '../api';
import { useToast } from './Toast';
import type { Stats, VersionInfo } from '../types';
import './Header.css';

// Enrols this browser for push, which is per device and per origin: a phone
// has to do it once itself, and only over the https address.
function NotificationToggle() {
  const { state, detail, enable, disable } = usePushNotifications();
  const { showToast } = useToast();

  const onClick = useCallback(async () => {
    if (state === 'on') {
      await disable();
      showToast('Notifications off for this device', 'info');
    } else {
      const ok = await enable();
      showToast(ok ? 'Notifications on for this device' : 'Could not turn notifications on', ok ? 'success' : 'error');
    }
  }, [state, enable, disable, showToast]);

  // Nothing to offer where push cannot work; say why rather than show a button
  // that would fail.
  if (state === 'insecure' || state === 'unavailable' || state === 'blocked') {
    return <span className="btn-notify unavailable" title={detail}>{state === 'blocked' ? 'Alerts blocked' : 'Alerts n/a'}</span>;
  }

  return (
    <button
      type="button"
      className={`btn-notify${state === 'on' ? ' on' : ''}`}
      onClick={onClick}
      disabled={state === 'working'}
      title={detail || 'Get a notification when a long run finishes'}
      aria-pressed={state === 'on'}
    >
      {state === 'working' ? '…' : state === 'on' ? 'Alerts on' : 'Alerts off'}
    </button>
  );
}

interface HeaderProps {
  onNewSession: () => void;
  onHistoryOpen: () => void;
  onUsageOpen: () => void;
  onLimitsOpen: () => void;
}

const fetchStats = () => api.getStats();
const fetchVersion = () => api.getVersion();

export function Header({ onNewSession, onHistoryOpen, onUsageOpen, onLimitsOpen }: HeaderProps) {
  const { connectionStatus, newVersionReady } = useWebSocket();
  // 1280px, not the 768px the CSS uses for the stats row. Centring the limits
  // gives the counts only a third of the width, and below about 1280 the stats
  // chips wrap hard enough to balloon the header — 243px at 900, 278px at 800,
  // against 165px above 1280. Narrower than that, the button is the tidier
  // answer, which is what a phone already gets.
  const wideHeader = useMediaQuery('(min-width: 1280px)');
  const { sessions, activeCount, waitingCount, idleCount } = useSessions();
  const { showToast } = useToast();

  const { data: stats } = useApi<Stats>(fetchStats, { refreshInterval: 60000 });
  const { data: version } = useApi<VersionInfo>(fetchVersion);

  const statusClass = connectionStatus === 'connected' ? 'connected'
    : connectionStatus === 'reconnecting' ? 'reconnecting'
    : 'disconnected';

  const statusTitle = connectionStatus === 'connected' ? 'Connected'
    : connectionStatus === 'reconnecting' ? 'Reconnecting...'
    : 'Disconnected';

  const handleUpdate = useCallback(async () => {
    try {
      await api.triggerUpdate();
      showToast('Update started — the server will pick it up shortly', 'success');
    } catch (err) {
      showToast(`Update failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [showToast]);

  const hasSessions = sessions.length > 0;

  const statsChips = useMemo(() => {
    if (!stats) return null;
    const chips: string[] = [];
    if (stats.totalSessions > 0) chips.push(`${stats.totalSessions} total`);
    if (stats.sessionsThisWeek > 0) chips.push(`${stats.sessionsThisWeek} this week`);
    if (stats.mostUsedTool) chips.push(`top tool: ${stats.mostUsedTool}`);
    if (stats.estimatedCostUsd > 0) chips.push(`~$${stats.estimatedCostUsd.toFixed(2)} est. API cost`);
    if (stats.totalInputTokens > 0 || stats.totalOutputTokens > 0) {
      const total = stats.totalInputTokens + stats.totalOutputTokens;
      const fmt = total >= 1_000_000 ? `${(total / 1_000_000).toFixed(1)}M` : total >= 1_000 ? `${Math.round(total / 1_000)}K` : String(total);
      chips.push(`${fmt} tokens`);
    }
    return chips;
  }, [stats]);

  return (
    <header className="header">
      <div className="header-left">
        <h1 className="header-title">
          <span className="header-title-accent">Control</span> Center
        </h1>
        <span
          className={`status-dot ${statusClass}`}
          title={statusTitle}
          role="img"
          aria-label={statusTitle}
        />
      </div>
      <div className="header-right">
        <NotificationToggle />
        {/* On a phone this stays a button: there is no room beside the title,
            and a header wrapping to four lines is worse than a tap. */}
        {!wideHeader && <LimitsMenu onOpenDetails={onLimitsOpen} />}
        <button type="button" className="btn-usage" onClick={onUsageOpen}>
          Cost
        </button>
        <button type="button" className="btn-history" onClick={onHistoryOpen}>
          History
        </button>
        <button type="button" className="btn-new-session" onClick={onNewSession}>
          + New Session
        </button>
      </div>

      {/* The counts and the plan limits share one row: the counts read down the
          left, the limits sit against the right. Stacked instead, three
          left-aligned rows crowded the left of the header and left the right
          empty. */}
      <div className="header-lower">
        <div className="header-info">
          {hasSessions && (
            <div className="header-summary">
              <span className="sum-active">{activeCount} active</span>
              <span className="sum-sep">&middot;</span>
              <span className="sum-waiting">{waitingCount} waiting</span>
              <span className="sum-sep">&middot;</span>
              <span className="sum-idle">{idleCount} idle</span>
            </div>
          )}

          {statsChips && statsChips.length > 0 && (
            <div className="header-stats">
              {/* Separator after the chip, not before it: leading it meant a
                  wrapped line began with a stray "·". */}
              {statsChips.map((chip, i) => (
                <span key={i}>
                  <span className="stat-chip">{chip}</span>
                  {i < statsChips.length - 1 && <span className="stat-sep">&middot;</span>}
                </span>
              ))}
            </div>
          )}
        </div>

        {wideHeader && <LimitsInline onOpenDetails={onLimitsOpen} />}
      </div>

      {/* The dashboard's own frontend was rebuilt under this tab. Without this,
          an open page keeps running the JavaScript it loaded and shows none of
          what was just deployed, with nothing to say so. */}
      {newVersionReady && (
        <div className="update-banner" role="status">
          <span>The dashboard was updated. Reload to see the new version.</span>
          <button className="update-btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}

      {/* Update banner */}
      {version?.updateAvailable && (
        <div className="update-banner">
          <span>
            Update available: v{version.current} &rarr; v{version.latest}
          </span>
          <button className="update-btn" onClick={handleUpdate}>
            Update Now
          </button>
        </div>
      )}

      {/* Connection banner */}
      {(connectionStatus === 'reconnecting' || connectionStatus === 'disconnected') && (
        <div className="connection-banner" role="status" aria-live="polite">
          <div className="banner-spinner" aria-hidden="true" />
          <span>Reconnecting to server...</span>
        </div>
      )}
    </header>
  );
}
