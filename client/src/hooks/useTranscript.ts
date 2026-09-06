import { useState, useEffect, useCallback, useRef } from 'react';
import { useWebSocket } from './useWebSocket';
import { api } from '../api';
import type { TranscriptEntry, ContextUsage } from '../types';

export function useTranscript(sessionId: string | null) {
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [turnComplete, setTurnComplete] = useState(true);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [prependVersion, setPrependVersion] = useState(0);
  const {
    sendMessage, connectionStatus, transcriptVersion, getTranscriptUpdates, getLatestContextUsage,
    getServerTurnComplete, refreshSession, transcriptRefetchVersion, getTranscriptRefetchMark,
  } = useWebSocket();

  // Ref for entries so loadOlder doesn't depend on the full entries array
  const entriesRef = useRef<TranscriptEntry[]>(entries);
  entriesRef.current = entries;
  // Refetch requests older than the initial fetch are already covered by it
  const lastRefetchMark = useRef(0);

  // Fetch transcript via HTTP — independent of WebSocket status
  useEffect(() => {
    if (!sessionId) {
      setEntries([]);
      setError(null);
      setTurnComplete(true);
      return;
    }

    // Clear stale state from previous session
    setEntries([]);
    setError(null);
    setLoading(true);
    setTurnComplete(true);
    setContextUsage(null);
    lastRefetchMark.current = Date.now();

    let cancelled = false;

    api.getTranscript(sessionId, 100)
      .then(data => {
        if (cancelled) return;
        setEntries(data.entries);
        setHasMore(data.hasMore);
        // Server computes this from the full file tail, not the entries window
        if (data.turnComplete !== undefined) setTurnComplete(data.turnComplete);
        if (data.contextUsage) setContextUsage(data.contextUsage);
      })
      .catch(err => {
        if (cancelled) return;
        setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [sessionId]);

  // Refetch when the server says the transcript became available after we
  // subscribed, or after a reconnect. The API response is authoritative, so
  // it replaces the entries; queued live chunks from before it are dropped
  // because the response already contains them.
  useEffect(() => {
    if (!sessionId) return;
    const mark = getTranscriptRefetchMark(sessionId);
    if (mark <= lastRefetchMark.current) return;
    lastRefetchMark.current = mark;
    let cancelled = false;
    api.getTranscript(sessionId, 100)
      .then(data => {
        if (cancelled) return;
        getTranscriptUpdates(sessionId);
        setEntries(data.entries);
        setHasMore(data.hasMore);
        if (data.turnComplete !== undefined) setTurnComplete(data.turnComplete);
        if (data.contextUsage) setContextUsage(data.contextUsage);
      })
      .catch(() => { /* the next update or refetch will catch up */ });
    return () => { cancelled = true; };
  }, [sessionId, transcriptRefetchVersion, getTranscriptRefetchMark, getTranscriptUpdates]);

  // Subscribe to live transcript updates via WebSocket (separate from fetch)
  useEffect(() => {
    if (!sessionId || connectionStatus !== 'connected') return;

    sendMessage({ type: 'subscribe_transcript', session_id: sessionId });

    return () => {
      sendMessage({ type: 'unsubscribe_transcript', session_id: sessionId });
    };
  }, [sessionId, connectionStatus, sendMessage]);

  // Listen for transcript_update messages
  useEffect(() => {
    if (!sessionId) return;
    const updates = getTranscriptUpdates(sessionId);
    if (updates.length > 0) {
      const newEntries = updates.flat();
      setEntries(prev => {
        // Deduplicate user entries: Codex writes user_message via event_msg AND
        // response_item in separate file writes, so the watcher parses them in
        // different chunks with separate dedup Sets. Filter out new user entries
        // that match a recent existing user entry.
        const deduped = newEntries.filter(ne => {
          if (ne.type !== 'user') return true;
          const needle = typeof ne.content === 'string' ? ne.content.trim().slice(0, 200) : '';
          if (!needle) return true;
          for (let i = prev.length - 1; i >= Math.max(0, prev.length - 10); i--) {
            if (prev[i].type === 'user') {
              const existing = typeof prev[i].content === 'string' ? prev[i].content.trim().slice(0, 200) : '';
              if (existing === needle) return false;
            }
          }
          return true;
        });
        return deduped.length > 0 ? [...prev, ...deduped] : prev;
      });
    }

    // Server sends authoritative turnComplete with each transcript_update
    const serverTC = getServerTurnComplete(sessionId);
    if (serverTC !== null) setTurnComplete(serverTC);

    // Check for context usage updates (stored separately per session)
    const latestUsage = getLatestContextUsage(sessionId);
    if (latestUsage) setContextUsage(latestUsage);
  }, [sessionId, transcriptVersion, getTranscriptUpdates, getLatestContextUsage, getServerTurnComplete]);

  // Safety net: when the indicator is showing (turnComplete=false), periodically
  // re-check from the API. This catches missed WS updates (e.g. from reconnections
  // where the end_turn entry was written while the socket was down).
  // Also refreshes session status to catch missed permission request broadcasts.
  useEffect(() => {
    if (!sessionId || turnComplete || loading) return;
    const interval = setInterval(() => {
      api.getTranscript(sessionId, 1).then(data => {
        if (data.turnComplete) setTurnComplete(true);
      }).catch(() => {});
      // Also poll session status — catches permission requests that were missed
      // (e.g. hook curl failed but later succeeded on retry, or WS broadcast lost)
      refreshSession(sessionId);
    }, 5000);
    return () => clearInterval(interval);
  }, [sessionId, turnComplete, loading, refreshSession]);

  // Returns the number of entries prepended (0 if none)
  const loadOlder = useCallback(async (): Promise<number> => {
    const currentEntries = entriesRef.current;
    if (!sessionId || !currentEntries.length) return 0;
    const oldest = currentEntries[0];
    try {
      const older = await api.getTranscript(sessionId, 100, oldest.timestamp);
      if (older.entries.length) {
        setEntries(prev => [...older.entries, ...prev]);
        setPrependVersion(v => v + 1);
      }
      setHasMore(older.hasMore);
      return older.entries.length;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return 0;
    }
  }, [sessionId]);

  return { entries, loading, error, loadOlder, hasMore, turnComplete, contextUsage, prependVersion };
}
