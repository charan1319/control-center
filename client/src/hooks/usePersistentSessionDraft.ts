import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearSessionDraft,
  clearSessionDraftIfUnchanged,
  loadSessionDraft,
  subscribeSessionDraft,
  updateSessionDraft,
} from '../persistence.js';
import type { PersistentDraft } from '../persistence.js';

type DraftUpdate = (current: PersistentDraft) => Pick<PersistentDraft, 'text' | 'attachments' | 'voiceBinding'>;

export function usePersistentSessionDraft(sessionId: string) {
  const [draft, setDraft] = useState<PersistentDraft>(() => loadSessionDraft(sessionId));
  const draftRef = useRef(draft);
  const sessionIdRef = useRef(sessionId);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    const refresh = () => {
      const restored = loadSessionDraft(sessionId);
      draftRef.current = restored;
      setDraft(restored);
    };
    const unsubscribe = subscribeSessionDraft(sessionId, refresh);
    refresh();
    return unsubscribe;
  }, [sessionId]);

  const updateDraft = useCallback((updater: DraftUpdate) => {
    // Bind each async caller to the session that created it. In particular, a
    // file upload may finish after its panel has switched or unmounted.
    const next = updateSessionDraft(sessionId, updater);
    if (sessionIdRef.current === sessionId) {
      draftRef.current = next;
      setDraft(next);
    }
    return next;
  }, [sessionId]);

  const clearIfUnchanged = useCallback((changeId: string | null) => {
    if (!changeId || !clearSessionDraftIfUnchanged(sessionId, changeId)) return false;
    const cleared = loadSessionDraft(sessionId);
    if (sessionIdRef.current === sessionId) {
      draftRef.current = cleared;
      setDraft(cleared);
    }
    return true;
  }, [sessionId]);

  const clearDraft = useCallback(() => {
    clearSessionDraft(sessionId);
    const cleared = loadSessionDraft(sessionId);
    if (sessionIdRef.current === sessionId) {
      draftRef.current = cleared;
      setDraft(cleared);
    }
  }, [sessionId]);

  return { draft, draftRef, updateDraft, clearIfUnchanged, clearDraft };
}
