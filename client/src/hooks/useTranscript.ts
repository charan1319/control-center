import { useState, useEffect, useCallback, useRef } from 'react';
import { useWebSocket } from './useWebSocket';
import { api } from '../api';
import type { TranscriptEntry, ContextUsage } from '../types';

// Append live entries to a freshly fetched tail, keeping only what the fetch
// does not already contain: entries newer than the last fetched timestamp, and
// entries sharing that timestamp that are not in the fetch (several entries can
// carry the same timestamp, so ">" alone would drop real ones).
function mergeNewer(fetched: TranscriptEntry[], live: TranscriptEntry[]): TranscriptEntry[] {
  if (live.length === 0) return fetched;
  if (fetched.length === 0) return live;
  let lastTs: string | undefined;
  for (let i = fetched.length - 1; i >= 0 && !lastTs; i--) lastTs = fetched[i].timestamp;
  if (!lastTs) return [...fetched, ...live];
  const key = (e: TranscriptEntry) => `${e.type}\n${e.timestamp}\n${e.content}`;
  const atLast = new Set(fetched.filter(e => e.timestamp === lastTs).map(key));
  const newer = live.filter(e => e.timestamp && (e.timestamp > lastTs! || (e.timestamp === lastTs && !atLast.has(key(e)))));
  return newer.length > 0 ? [...fetched, ...newer] : fetched;
}

// Codex writes a user prompt twice (event_msg and response_item), in separate
// file writes that reach the client as separate chunks. A repeat of the same
// prompt within a few seconds of the previous copy is that duplicate; the same
// text sent again later is a real new message and must stay.
function isCodexDuplicate(entry: TranscriptEntry, prev: TranscriptEntry[]): boolean {
  if (entry.type !== 'user') return false;
  const needle = typeof entry.content === 'string' ? entry.content.trim().slice(0, 200) : '';
  if (!needle) return false;
  const newTs = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
  for (let i = prev.length - 1; i >= Math.max(0, prev.length - 3); i--) {
    const p = prev[i];
    if (p.type !== 'user') continue;
    const existing = typeof p.content === 'string' ? p.content.trim().slice(0, 200) : '';
    if (existing !== needle) continue;
    const prevTs = p.timestamp ? Date.parse(p.timestamp) : NaN;
    if (Number.isNaN(newTs) || Number.isNaN(prevTs) || Math.abs(newTs - prevTs) < 5000) return true;
  }
  return false;
}

export function useTranscript(sessionId: string | null, mutableTranscript = false) {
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
  // An authoritative refetch can supersede the initial request. Only the most
  // recently started snapshot may commit, or a slower stale GET can win.
  const fetchGeneration = useRef(0);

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
    // Seed from the current monotonic refetch sequence. Any ready event after
    // this fetch starts must be observed, even if it arrives in the same ms.
    lastRefetchMark.current = getTranscriptRefetchMark(sessionId);

    let cancelled = false;
    const generation = ++fetchGeneration.current;

    api.getTranscript(sessionId, 100)
      .then(data => {
        if (cancelled || generation !== fetchGeneration.current) return;
        // Live chunks that arrived while the fetch was in flight were already
        // appended to the (cleared) entries by the update effect; keep the ones
        // the response does not contain.
        const queued = getTranscriptUpdates(sessionId).flat();
        setEntries(prev => mergeNewer(data.entries, [...prev, ...queued]));
        setHasMore(data.hasMore);
        // Server computes this from the full file tail, not the entries window
        if (data.turnComplete !== undefined) setTurnComplete(data.turnComplete);
        if (data.contextUsage) setContextUsage(data.contextUsage);
      })
      .catch(err => {
        if (cancelled || generation !== fetchGeneration.current) return;
        setError(err.message);
      })
      .finally(() => {
        if (!cancelled && generation === fetchGeneration.current) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [sessionId, getTranscriptRefetchMark, getTranscriptUpdates, mutableTranscript]);

  // Refetch when the server says the transcript became available after we
  // subscribed, or after a reconnect. The API response is authoritative, so
  // it replaces the entries; only live entries newer than its tail survive.
  useEffect(() => {
    if (!sessionId) return;
    const mark = getTranscriptRefetchMark(sessionId);
    if (mark <= lastRefetchMark.current) return;
    lastRefetchMark.current = mark;
    let cancelled = false;
    const generation = ++fetchGeneration.current;
    api.getTranscript(sessionId, 100)
      .then(data => {
        if (cancelled || generation !== fetchGeneration.current) return;
        const queued = getTranscriptUpdates(sessionId).flat();
        // Keep pages older than the fetched tail. OpenCode updates its latest
        // rows in place, so its overlapping tail must be replaced rather than
        // content-deduped against stale versions.
        let keptOlder = 0;
        setEntries(prev => {
          const head = data.entries.find(e => e.timestamp)?.timestamp;
          const older = head ? prev.filter(e => e.timestamp && e.timestamp < head) : [];
          keptOlder = older.length;
          if (mutableTranscript) return [...older, ...data.entries];
          return mergeNewer([...older, ...data.entries], [...prev, ...queued]);
        });
        if (keptOlder === 0) setHasMore(data.hasMore); // else hasMore still describes the oldest kept page
        setError(null);
        if (data.turnComplete !== undefined) setTurnComplete(data.turnComplete);
        if (data.contextUsage) setContextUsage(data.contextUsage);
      })
      .catch(() => { /* the next update or refetch will catch up */ })
      .finally(() => {
        if (!cancelled && generation === fetchGeneration.current) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [sessionId, transcriptRefetchVersion, getTranscriptRefetchMark, getTranscriptUpdates, mutableTranscript]);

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
        const deduped = newEntries.filter(ne => !isCodexDuplicate(ne, prev));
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
    // Cursor: the oldest visible timestamp, plus how many visible entries share
    // it (timestamps are not unique). Without any timestamp there is no cursor.
    const oldest = currentEntries.find(e => e.timestamp);
    if (!oldest) { setHasMore(false); return 0; }
    const skip = currentEntries.filter(e => e.timestamp === oldest.timestamp).length;
    // A failed page load rejects to the caller (which reports it and releases
    // its guards); it must not replace the transcript already on screen with an
    // error view, and hasMore stays so the next scroll-up retries.
    const older = await api.getTranscript(sessionId, 100, oldest.timestamp, skip);
    if (older.entries.length) {
      setEntries(prev => [...older.entries, ...prev]);
      setPrependVersion(v => v + 1);
    }
    setHasMore(older.hasMore);
    return older.entries.length;
  }, [sessionId]);

  return { entries, loading, error, loadOlder, hasMore, turnComplete, contextUsage, prependVersion };
}
