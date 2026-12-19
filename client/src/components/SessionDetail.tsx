import { useState, useCallback, useRef, useEffect } from 'react';
import { getStatusClass } from '../utils';
import { api } from '../api';
import type { SendInputOptions } from '../api';
import { useToast } from './Toast';
import { useWebSocket } from '../hooks/useWebSocket';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { TranscriptView } from './TranscriptView';
import type { QueuedMessage } from './TranscriptView';
import { TerminalView } from './TerminalView';
import { InputBar } from './InputBar';
import { JobsView } from './JobsView';
import { ResultsView } from './ResultsView';
import type { Session, ContextUsage } from '../types';
import './SessionDetail.css';
import { ProgressView } from './ProgressView';
import { SessionUsageSince } from './SessionUsageSince';

interface SessionDetailProps {
  session: Session;
  onClose: () => void;
  // Server-wide Codex threshold a session with no threshold of its own inherits
  codexCompactAt?: number;
}

type TabId = 'transcript' | 'terminal' | 'progress' | 'jobs' | 'results';

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

export function SessionDetail({ session, onClose, codexCompactAt }: SessionDetailProps) {
  const { showToast } = useToast();
  const { transcriptVersion, getLatestContextUsage } = useWebSocket();
  const hasTmux = !!session.tmux_target;
  const [activeTab, setActiveTab] = useState<TabId>('transcript');
  const tabs: TabId[] = hasTmux ? ['transcript', 'terminal', 'progress', 'jobs', 'results'] : ['transcript', 'progress', 'jobs', 'results'];
  const tablistRef = useRef<HTMLDivElement>(null);
  const keyboardTabFocus = useRef<TabId | null>(null);
  useEffect(() => {
    if (keyboardTabFocus.current !== activeTab) return;
    keyboardTabFocus.current = null;
    // The newly mounted composer/terminal focuses itself in its effect. Apply
    // keyboard tab focus after those effects so arrow/Home/End navigation
    // keeps focus on the selected tab.
    const frame = window.requestAnimationFrame(() => {
      tablistRef.current?.querySelector<HTMLElement>(`[data-tab="${activeTab}"]`)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab]);
  // Tabs keyboard pattern: arrows/Home/End move and activate; only the active
  // tab is in the Tab order.
  const handleTabKey = useCallback((e: React.KeyboardEvent) => {
    const i = tabs.indexOf(activeTab);
    let next: TabId | undefined;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = tabs[(i + 1) % tabs.length];
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = tabs[(i - 1 + tabs.length) % tabs.length];
    else if (e.key === 'Home') next = tabs[0];
    else if (e.key === 'End') next = tabs[tabs.length - 1];
    if (!next) return;
    e.preventDefault();
    keyboardTabFocus.current = next === activeTab ? null : next;
    setActiveTab(next);
    tablistRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  }, [tabs, activeTab]);
  // The threshold the poller actually applies: the session's own, else the server default.
  const effectiveCompactAt = session.compact_threshold ?? codexCompactAt ?? 0;
  // Codex compacts itself around 87% of its window, so only a lower threshold
  // changes what happens; the range is weighted below that.
  const COMPACT_LEVELS = [0, 30, 40, 50, 60, 70, 80];
  const compactOptions = COMPACT_LEVELS.includes(effectiveCompactAt)
    ? COMPACT_LEVELS
    : [...COMPACT_LEVELS, effectiveCompactAt].sort((a, b) => a - b);
  const terminalWsRef = useRef<WebSocket | null>(null);
  const [, forceUpdate] = useState(0);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const nextQueueId = useRef(0);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const isLocal = session.cli_type === 'opencode';
  const isOpenCode = isLocal || session.cli_type === 'opencode-cloud';
  const isPaused = session.status === 'paused';
  const isLocalTransitioning = session.status === 'starting' || session.status === 'pausing';

  useEffect(() => {
    setActiveTab('transcript');
  }, [session.session_id]);

  // Fetch initial context usage
  useEffect(() => {
    setContextUsage(null);
    api.getTranscript(session.session_id, 1).then(data => {
      if (data.contextUsage) setContextUsage(data.contextUsage);
    }).catch(() => {});
  }, [session.session_id]);

  // Update from WS
  useEffect(() => {
    const latest = getLatestContextUsage(session.session_id);
    if (latest) setContextUsage(latest);
  }, [session.session_id, transcriptVersion, getLatestContextUsage]);

  const handleSendMessage = useCallback(async (text: string, options?: SendInputOptions): Promise<void> => {
    const id = nextQueueId.current++;
    setQueuedMessages(prev => [...prev, { id, text, sent: false }]);
    // Cleanup timer: 10 min. Codex writes transcript entries in bulk at the end of a
    // turn, so the queued message must stay visible until the transcript catches up.
    // The visibleQueued filter in TranscriptView hides it as soon as a match appears.
    setTimeout(() => setQueuedMessages(prev => prev.filter(m => m.id !== id)), 600_000);
    try {
      await api.sendInput(session.session_id, text, options);
      setQueuedMessages(prev => prev.map(m => m.id === id ? { ...m, sent: true } : m));
    } catch (err) {
      // Remove on failure — message was never delivered
      setQueuedMessages(prev => prev.filter(m => m.id !== id));
      throw err;
    }
  }, [session.session_id]);

  const statusClass = getStatusClass(session);
  const label = session.label || session.session_id.slice(0, 12);

  const handleLocalLifecycle = useCallback(async () => {
    setLocalBusy(true);
    try {
      if (isPaused) {
        await api.resumeLocalModel(session.session_id);
        showToast('Starting local model and restoring OpenCode…', 'success');
      } else {
        await api.pauseLocalModel(session.session_id);
        showToast('GPU released', 'success');
      }
    } catch (err) {
      showToast(`Failed to ${isPaused ? 'resume' : 'pause'} GPU: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setLocalBusy(false);
    }
  }, [isPaused, session.session_id, showToast]);

  const handleAutoApproveChange = useCallback(async (value: number) => {
    try {
      await api.patchSession(session.session_id, { auto_approve: value });
    } catch {
      showToast('Failed to update auto-approve', 'error');
    }
  }, [session.session_id, showToast]);

  const handleCompactThresholdChange = useCallback(async (value: number) => {
    try {
      await api.patchSession(session.session_id, { compact_threshold: value });
    } catch {
      showToast('Failed to update auto-compact', 'error');
    }
  }, [session.session_id, showToast]);

  const handleAutoContinueChange = useCallback(async (enabled: boolean) => {
    try {
      await api.patchSession(session.session_id, { auto_continue: enabled ? 1 : 0 });
      showToast(enabled ? 'Automatic continuation enabled' : 'Automatic continuation disabled', 'success');
    } catch (err) {
      showToast(`Failed to update automatic continuation: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [session.session_id, showToast]);

  const handleWsReady = useCallback((ws: WebSocket | null) => {
    terminalWsRef.current = ws;
    forceUpdate(n => n + 1);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if ((activeTab === 'transcript' || activeTab === 'terminal') && !isPaused && !isLocalTransitioning && e.dataTransfer.types.includes('application/x-todo')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  }, [activeTab, isPaused, isLocalTransitioning]);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    if (isPaused || isLocalTransitioning || (activeTab !== 'transcript' && activeTab !== 'terminal')) return;
    const raw = e.dataTransfer.getData('application/x-todo');
    if (!raw) return;
    e.preventDefault();
    try {
      const todo = JSON.parse(raw);
      const text = `## Task: ${todo.title}${todo.details ? '\n' + todo.details : ''}`;
      await api.sendInput(session.session_id, text);
      showToast(`Sent "${todo.title}"`, 'success');
    } catch {
      showToast('Failed to send todo', 'error');
    }
  }, [session.session_id, showToast, activeTab, isPaused, isLocalTransitioning]);

  // On desktop, hide InputBar for terminal tab (xterm captures keyboard).
  // On mobile, show it always. Same breakpoint as the CSS, follows rotation.
  const isMobile = useMediaQuery('(max-width: 767px)');
  const showInputBar = !isPaused && !isLocalTransitioning && (activeTab === 'transcript' || (activeTab === 'terminal' && isMobile));

  return (
    <section className="session-detail" aria-label={`Session ${label}`} onDragOver={handleDragOver} onDrop={handleDrop}>
      {/* Header */}
      <div className="sd-header">
        <h2 className="sd-label" title={session.session_id}>{label}</h2>
        <span className={`sd-status-badge ${statusClass}`}>{statusClass}</span>
        {isLocal && session.status !== 'stopped' && (
          <button className="sd-local-control" onClick={handleLocalLifecycle} disabled={localBusy || isLocalTransitioning}>
            {localBusy || isLocalTransitioning ? (isPaused ? 'Starting…' : 'Pausing…') : (isPaused ? 'Resume GPU' : 'Pause GPU')}
          </button>
        )}
        <button type="button" className="sd-close" onClick={onClose} aria-label="Close session panel">&times;</button>
      </div>

      {/* Tab bar */}
      <div className="sd-tabs">
        {/* Only the tabs live inside the tablist: a tablist may not contain other controls */}
        <div className="sd-tablist" role="tablist" aria-label="Session view" ref={tablistRef} onKeyDown={handleTabKey}>
          <button
            type="button"
            role="tab"
            data-tab="transcript"
            aria-selected={activeTab === 'transcript'}
            tabIndex={activeTab === 'transcript' ? 0 : -1}
            className={`sd-tab${activeTab === 'transcript' ? ' active' : ''}`}
            onClick={() => setActiveTab('transcript')}
          >
            Chat
          </button>
          {hasTmux && (
            <button
              type="button"
              role="tab"
              data-tab="terminal"
              aria-selected={activeTab === 'terminal'}
              tabIndex={activeTab === 'terminal' ? 0 : -1}
              className={`sd-tab${activeTab === 'terminal' ? ' active' : ''}`}
              onClick={() => setActiveTab('terminal')}
            >
              Terminal
            </button>
          )}
          {(['progress', 'jobs', 'results'] as const).map(tab => (
            <button
              key={tab}
              type="button"
              role="tab"
              data-tab={tab}
              aria-selected={activeTab === tab}
              tabIndex={activeTab === tab ? 0 : -1}
              className={`sd-tab${activeTab === tab ? ' active' : ''}`}
              onClick={() => setActiveTab(tab)}
            >
              {tab === 'progress' ? 'Progress' : tab === 'jobs' ? 'Jobs' : 'Results'}
            </button>
          ))}
        </div>
        {session.status !== 'stopped' && !isOpenCode && !isPaused && !isLocalTransitioning && (
          <select
            className="sd-auto-approve"
            value={session.auto_approve}
            onChange={e => handleAutoApproveChange(Number(e.target.value))}
            title="Permission auto-approve level"
            aria-label="Permission auto-approve level"
          >
            <option value={0}>Manual</option>
            <option value={2}>Read-only</option>
            <option value={1}>Full auto</option>
          </select>
        )}
        {session.cli_type === 'codex' && session.status !== 'stopped' && (
          <select
            className="sd-auto-approve"
            value={effectiveCompactAt}
            onChange={e => handleCompactThresholdChange(Number(e.target.value))}
            title="Send /compact when context reaches this level. Codex compacts itself around 87%, so lower values are what act first."
            aria-label="Auto-compact threshold"
          >
            {compactOptions.map(v => (
              <option key={v} value={v}>
                {v === 0 ? 'No auto-compact' : `Compact at ${v}%`}
                {session.compact_threshold == null && v === effectiveCompactAt && v !== 0 ? ' (server default)' : ''}
              </option>
            ))}
          </select>
        )}
        {contextUsage && (
          <ContextMeter usage={contextUsage} />
        )}
      </div>

      {/* Content — TranscriptView stays mounted (hidden when terminal active)
           to preserve entries, scroll position, and WS subscription across tab switches */}
      <div className="sd-content" role="tabpanel">
        <TranscriptView
          sessionId={session.session_id}
          session={session}
          queuedMessages={queuedMessages}
          hidden={activeTab !== 'transcript'}
        />
        {activeTab === 'terminal' && hasTmux && (
          <TerminalView
            sessionId={session.session_id}
            tmuxTarget={session.tmux_target!}
            onWsReady={handleWsReady}
          />
        )}
        {activeTab === 'jobs' && <JobsView key={session.session_id} sessionId={session.session_id} />}
        {activeTab === 'progress' && <div className="sd-progress" key={session.session_id}><ProgressView sessionId={session.session_id} /><SessionUsageSince sessionId={session.session_id} /></div>}
        {activeTab === 'results' && <ResultsView key={session.session_id} sessionId={session.session_id} />}
      </div>

      {/* Input bar */}
      {showInputBar && (
        <InputBar
          sessionId={session.session_id}
          mode={activeTab === 'terminal' ? 'terminal' : 'transcript'}
          terminalWs={terminalWsRef.current}
          tmuxTarget={session.tmux_target}
          onSendMessage={handleSendMessage}
          cliType={session.cli_type}
          autoContinue={session.auto_continue}
          onAutoContinueChange={handleAutoContinueChange}
        />
      )}
    </section>
  );
}

function ContextMeter({ usage }: { usage: ContextUsage }) {
  const { used, contextWindow } = usage;
  if (!contextWindow) {
    // No known window (e.g. unknown model) — just show used tokens
    return (
      <div className="sd-context-meter" title={`${used.toLocaleString()} input tokens used`}>
        <span className="sd-context-text">{formatTokenCount(used)}</span>
      </div>
    );
  }

  const pct = Math.min((used / contextWindow) * 100, 100);
  const barColor = pct > 80 ? 'var(--color-warning)' : pct > 50 ? 'var(--ctp-yellow)' : 'var(--color-success)';

  return (
    <div
      className="sd-context-meter"
      title={`${used.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)`}
    >
      <span className="sd-context-text">
        {formatTokenCount(used)}<span className="sd-context-sep">/</span>{formatTokenCount(contextWindow)}
      </span>
      <div className="sd-context-bar">
        <div className="sd-context-fill" style={{ width: `${pct}%`, background: barColor }} />
      </div>
    </div>
  );
}
