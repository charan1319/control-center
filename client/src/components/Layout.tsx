import { useState, useCallback, useMemo, useRef } from 'react';
import { useApi } from '../hooks/useApi';
import { useWebSocket } from '../hooks/useWebSocket';
import { useEscape } from '../hooks/useEscape';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { api } from '../api';
import { Header } from './Header';
import { SessionList } from './SessionList';
import { EventLog } from './EventLog';
import { HistoryView } from './HistoryView';
import { UsagePanel } from './UsagePanel';
import { LimitsView } from './LimitsView';
import { NewSessionModal } from './modals/NewSessionModal';
import { SessionDetail } from './SessionDetail';
import type { ServerInfo } from '../types';
import './Layout.css';

interface LayoutProps {
  selectedLeft: string | null;
  selectedRight: string | null;
  onSelectSession: (id: string) => void;
  onSelectRight: (id: string) => void;
  onCloseLeft: () => void;
  onCloseRight: () => void;
}

const fetchInfo = () => api.getInfo();

export function Layout({ selectedLeft, selectedRight, onSelectSession, onSelectRight, onCloseLeft, onCloseRight }: LayoutProps) {
  const { sessions, recentEvents } = useWebSocket();
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [limitsOpen, setLimitsOpen] = useState(false);

  const { data: serverInfo } = useApi<ServerInfo>(fetchInfo);

  const resolvedServerInfo = useMemo<ServerInfo>(
    () => serverInfo || { serverCwd: '', aiSummaryEnabled: false },
    [serverInfo]
  );

  const selectedSessionLeft = useMemo(
    () => selectedLeft ? sessions.find(s => s.session_id === selectedLeft) ?? null : null,
    [sessions, selectedLeft]
  );

  const selectedSessionRight = useMemo(
    () => selectedRight ? sessions.find(s => s.session_id === selectedRight) ?? null : null,
    [sessions, selectedRight]
  );

  // Same breakpoint as Layout.css, and it follows window resizes
  const isDesktop = useMediaQuery('(min-width: 1200px)');
  // A selection counts only when it resolves to a session: a deep link to an
  // unknown id must not raise the phone/tablet overlay over an empty panel.
  const hasAnySelection = !!(selectedSessionLeft || selectedSessionRight);
  const hasSplit = !!(selectedSessionLeft && selectedSessionRight && isDesktop);

  // The full-panel views (history, cost, limits) are opened from header buttons; give
  // focus back to that button when the view closes, as the dialogs do.
  const openerRef = useRef<HTMLElement | null>(null);
  const rememberOpener = () => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const restoreOpener = () => {
    const el = openerRef.current;
    openerRef.current = null;
    if (el?.isConnected) el.focus();
  };
  const closeHistory = useCallback(() => { setHistoryOpen(false); restoreOpener(); }, []);
  const closeUsage = useCallback(() => { setUsageOpen(false); restoreOpener(); }, []);
  const closeLimits = useCallback(() => { setLimitsOpen(false); restoreOpener(); }, []);

  // Escape closes right panel first, then left, then an open full-panel view.
  // Registered unconditionally so it is always the bottom layer: a session
  // selected while a modal is open (push-notification deep link) must not push
  // this handler above the modal.
  const closeTopPanel = useCallback(() => {
    if (selectedRight) onCloseRight();
    else if (selectedLeft) onCloseLeft();
    else if (historyOpen) closeHistory();
    else if (usageOpen) closeUsage();
    else if (limitsOpen) closeLimits();
    else return false; // nothing open: leave the key to the browser
    return true;
  }, [selectedLeft, selectedRight, onCloseLeft, onCloseRight, historyOpen, usageOpen, limitsOpen, closeHistory, closeUsage, closeLimits]);
  useEscape(closeTopPanel);

  const handleNewSession = useCallback(() => {
    setNewSessionOpen(true);
  }, []);

  const handleHistoryOpen = useCallback(() => {
    rememberOpener();
    setUsageOpen(false);
    setLimitsOpen(false);
    setHistoryOpen(true);
  }, []);

  const handleUsageOpen = useCallback(() => {
    rememberOpener();
    setHistoryOpen(false);
    setLimitsOpen(false);
    setUsageOpen(true);
  }, []);

  const handleLimitsOpen = useCallback(() => {
    rememberOpener();
    setHistoryOpen(false);
    setUsageOpen(false);
    setLimitsOpen(true);
  }, []);

  // Picking a session hands focus to the detail panel, not back to the button.
  const handleHistorySelect = useCallback((id: string) => {
    openerRef.current = null;
    setHistoryOpen(false);
    onSelectSession(id);
  }, [onSelectSession]);

  const handleUsageSelect = useCallback((id: string) => {
    openerRef.current = null;
    setUsageOpen(false);
    onSelectSession(id);
  }, [onSelectSession]);

  return (
    <div className="layout">
      <Header onNewSession={handleNewSession} onHistoryOpen={handleHistoryOpen} onUsageOpen={handleUsageOpen} onLimitsOpen={handleLimitsOpen} />

      <main className="layout-main">
        <div className={`layout-left${hasAnySelection ? ' has-selection' : ''}${hasSplit ? ' has-split' : ''}`}>
          {historyOpen ? (
            <HistoryView
              onClose={closeHistory}
              onSelectSession={handleHistorySelect}
            />
          ) : usageOpen ? (
            <UsagePanel
              onClose={closeUsage}
              onSelectSession={handleUsageSelect}
            />
          ) : limitsOpen ? (
            <LimitsView onClose={closeLimits} />
          ) : (
            <>
              <SessionList
                selectedSessionId={selectedLeft}
                selectedRightId={selectedRight}
                onSelectSession={onSelectSession}
                onSelectRight={onSelectRight}
                serverInfo={resolvedServerInfo}
              />
              <EventLog
                recentEvents={recentEvents}
                onSelectSession={onSelectSession}
              />
            </>
          )}
        </div>

        {selectedSessionLeft && (
          <div className={`layout-right${hasSplit ? ' split' : ''}`}>
            <div className="detail-panel">
              <SessionDetail
                key={selectedSessionLeft.session_id}
                session={selectedSessionLeft}
                onClose={onCloseLeft}
                codexCompactAt={serverInfo?.codexCompactAt}
              />
            </div>
          </div>
        )}

        {isDesktop && selectedSessionRight && (
          <div className="layout-right split">
            <div className="detail-panel">
              <SessionDetail
                key={selectedSessionRight.session_id}
                session={selectedSessionRight}
                onClose={onCloseRight}
                codexCompactAt={serverInfo?.codexCompactAt}
              />
            </div>
          </div>
        )}
      </main>

      {/* Mobile overlay backdrop — only for single panel */}
      {hasAnySelection && !isDesktop && (
        <div className="layout-overlay" onClick={selectedRight ? onCloseRight : onCloseLeft} />
      )}

      <NewSessionModal
        isOpen={newSessionOpen}
        onClose={() => setNewSessionOpen(false)}
        claudeAutocompact={serverInfo?.claudeAutocompact}
        geminiEnabled={serverInfo?.geminiEnabled}
        antigravityEnabled={serverInfo?.antigravityEnabled}
        unionAlphaEnabled={serverInfo?.unionAlphaEnabled}
        unionAlphaModel={serverInfo?.unionAlphaModel}
      />
    </div>
  );
}
