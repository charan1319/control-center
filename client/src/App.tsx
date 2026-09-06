import { useState, useCallback, useEffect } from 'react';
import { WebSocketProvider } from './hooks/useWebSocket';
import { ToastProvider } from './components/Toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Layout } from './components/Layout';

export default function App() {
  const [selectedLeft, setSelectedLeft] = useState<string | null>(null);
  const [selectedRight, setSelectedRight] = useState<string | null>(null);

  // Deep links: a push notification opens "/?session=<id>" (new window) or,
  // when the app is already open, the service worker posts the id to it.
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('session');
    if (id) {
      setSelectedLeft(id);
      history.replaceState(null, '', location.pathname);
    }
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'open-session' && typeof e.data.id === 'string') setSelectedLeft(e.data.id);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);

  const handleSelectSession = useCallback((id: string) => {
    // A session shown on the right moves to the left rather than appearing twice
    // (two views of one session would split its live update stream).
    if (id === selectedRight) setSelectedRight(null);
    setSelectedLeft(id);
  }, [selectedRight]);

  const handleSelectRight = useCallback((id: string) => {
    // If already showing in left panel, move to right instead
    if (id === selectedLeft) {
      setSelectedLeft(null);
    }
    setSelectedRight(id);
  }, [selectedLeft]);

  return (
    <WebSocketProvider>
      <ToastProvider>
        <ErrorBoundary>
          <Layout
            selectedLeft={selectedLeft}
            selectedRight={selectedRight}
            onSelectSession={handleSelectSession}
            onSelectRight={handleSelectRight}
            onCloseLeft={() => setSelectedLeft(null)}
            onCloseRight={() => setSelectedRight(null)}
          />
        </ErrorBoundary>
      </ToastProvider>
    </WebSocketProvider>
  );
}
