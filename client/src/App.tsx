import { useState, useCallback, useEffect, useRef } from 'react';
import { WebSocketProvider, useWebSocket } from './hooks/useWebSocket';
import { ToastProvider } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Layout } from './components/Layout';
import {
  loadPanelSelection,
  resolvePanelSelection,
  savePanelSelection,
} from './persistence.js';
import type { PanelSelection } from './persistence.js';
import type { Session } from './types';

function followContinuations(selection: PanelSelection, sessions: Session[]): PanelSelection {
  const continuations = new Map(sessions.filter(session => !session.parent_session_id && session.resumed_from)
    .map(session => [session.resumed_from!, session.session_id]));
  const follow = (id: string | null) => {
    const seen = new Set<string>();
    while (id && continuations.has(id) && !seen.has(id) && seen.size < 32) {
      seen.add(id);
      id = continuations.get(id)!;
    }
    return id;
  };
  return { left: follow(selection.left), right: follow(selection.right) };
}

function requestedSessionFromLocation(): string | undefined {
  const id = new URLSearchParams(location.search).get('session');
  return id || undefined;
}

function Dashboard() {
  const { sessions, initialized } = useWebSocket();
  const initialRequestedSession = useRef<string | undefined>(requestedSessionFromLocation());
  const pendingRequestedSession = useRef<string | undefined>(initialRequestedSession.current);
  const initialSelection: PanelSelection = initialRequestedSession.current
    ? { left: initialRequestedSession.current, right: null }
    : { left: null, right: null };
  const [selection, setSelection] = useState<PanelSelection>(initialSelection);
  const selectionRef = useRef(selection);
  const sessionsRef = useRef(sessions);
  const panelsInitialized = useRef(false);
  sessionsRef.current = sessions;

  const commitSelection = useCallback((next: PanelSelection, persist = panelsInitialized.current) => {
    const deduped = next.left && next.left === next.right ? { left: next.left, right: null } : next;
    selectionRef.current = deduped;
    setSelection(deduped);
    if (persist) savePanelSelection(deduped);
  }, []);

  // Wait for the first authoritative session snapshot before accepting or
  // pruning saved ids. The URL/service-worker request wins the left panel;
  // the saved right panel is retained only when it is valid and distinct.
  useEffect(() => {
    if (!initialized || panelsInitialized.current) return;
    const restored = resolvePanelSelection(
      followContinuations(loadPanelSelection(), sessions),
      sessions.filter(session => !session.parent_session_id).map(session => session.session_id),
      pendingRequestedSession.current,
    );
    panelsInitialized.current = true;
    pendingRequestedSession.current = undefined;
    commitSelection(restored, true);
  }, [initialized, sessions, commitSelection]);

  // A later complete snapshot can remove a session. Reconcile only after the
  // initial snapshot so the provider's intentionally empty startup state can
  // never erase a saved choice.
  useEffect(() => {
    if (!initialized || !panelsInitialized.current) return;
    const current = selectionRef.current;
    const reconciled = resolvePanelSelection(current, sessions.map(session => session.session_id));
    if (reconciled.left !== current.left || reconciled.right !== current.right) {
      commitSelection(reconciled, true);
    }
  }, [initialized, sessions, commitSelection]);

  // Deep links: a push notification opens "/?session=<id>" (new window) or,
  // when the app is already open, the service worker posts the id to it.
  useEffect(() => {
    if (initialRequestedSession.current) {
      const cleanUrl = `${location.pathname}${location.hash}`;
      history.replaceState(null, '', cleanUrl);
    }
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'open-session' || typeof e.data.id !== 'string' || !e.data.id) return;
      const id = e.data.id;
      pendingRequestedSession.current = id;
      if (!panelsInitialized.current) {
        const current = selectionRef.current;
        commitSelection({ left: id, right: current.right === id ? null : current.right }, false);
        return;
      }
      const next = resolvePanelSelection(
        selectionRef.current,
        sessionsRef.current.map(session => session.session_id),
        id,
      );
      pendingRequestedSession.current = undefined;
      commitSelection(next, true);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, [commitSelection]);

  const handleSelectSession = useCallback((id: string) => {
    // A session shown on the right moves to the left rather than appearing twice
    // (two views of one session would split its live update stream).
    const current = selectionRef.current;
    commitSelection({ left: id, right: current.right === id ? null : current.right });
  }, [commitSelection]);

  const handleSelectRight = useCallback((id: string) => {
    // If already showing in left panel, move to right instead
    const current = selectionRef.current;
    commitSelection({ left: current.left === id ? null : current.left, right: id });
  }, [commitSelection]);

  return (
    <Layout
      selectedLeft={selection.left}
      selectedRight={selection.right}
      onSelectSession={handleSelectSession}
      onSelectRight={handleSelectRight}
      onCloseLeft={() => commitSelection({ ...selectionRef.current, left: null })}
      onCloseRight={() => commitSelection({ ...selectionRef.current, right: null })}
    />
  );
}

export default function App() {
  return (
    <WebSocketProvider>
      <ToastProvider>
        <ErrorBoundary>
          <Dashboard />
        </ErrorBoundary>
      </ToastProvider>
    </WebSocketProvider>
  );
}
