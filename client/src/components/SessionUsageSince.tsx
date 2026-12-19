import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getUsageCheckpoint,
  saveUsageCheckpoint,
  UsageCheckpointRequestError,
  type UsageCheckpointResponse,
} from '../usage-checkpoints-api';
import './SessionUsageSince.css';

const POLL_MS = 10_000;

function formatTokens(value: number | null): string {
  return value === null ? 'Unavailable' : `+${Math.round(value).toLocaleString()}`;
}

function formatCost(value: number | null): string {
  if (value === null) return 'Unavailable';
  if (value === 0) return '+$0.00';
  return value < 0.01 ? `+$${value.toFixed(4)}` : `+$${value.toFixed(2)}`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

export function SessionUsageSince({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<UsageCheckpointResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const sessionRef = useRef(sessionId);
  const generationRef = useRef(0);
  const refreshControllerRef = useRef<AbortController | null>(null);
  const saveControllerRef = useRef<AbortController | null>(null);
  const savingRef = useRef(false);
  // Update during render so an old session's response is rejected before the
  // effect cleanup runs after a sessionId change.
  sessionRef.current = sessionId;

  const refresh = useCallback(async (quiet = false) => {
    if (document.visibilityState !== 'visible' || savingRef.current || refreshControllerRef.current) return;
    const controller = new AbortController();
    const generation = generationRef.current;
    refreshControllerRef.current = controller;
    if (!quiet) setLoading(true);
    try {
      const next = await getUsageCheckpoint(sessionId, controller.signal);
      if (controller.signal.aborted
          || refreshControllerRef.current !== controller
          || generationRef.current !== generation
          || sessionRef.current !== sessionId
          || savingRef.current) return;
      setData(next);
      setMessage(null);
    } catch (error) {
      if (!controller.signal.aborted
          && refreshControllerRef.current === controller
          && generationRef.current === generation
          && sessionRef.current === sessionId
          && !quiet) {
        setMessage(error instanceof Error ? error.message : 'Could not load usage');
      }
    } finally {
      if (refreshControllerRef.current === controller) refreshControllerRef.current = null;
      if (!quiet && generationRef.current === generation && sessionRef.current === sessionId) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    sessionRef.current = sessionId;
    generationRef.current += 1;
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    saveControllerRef.current?.abort();
    saveControllerRef.current = null;
    savingRef.current = false;
    setData(null);
    setLoading(true);
    setSaving(false);
    setMessage(null);

    const poll = async (quiet = false) => {
      await refresh(quiet);
    };
    void poll(false);
    const timer = window.setInterval(() => { void poll(true); }, POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void poll(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      generationRef.current += 1;
      refreshControllerRef.current?.abort();
      refreshControllerRef.current = null;
      saveControllerRef.current?.abort();
      saveControllerRef.current = null;
      savingRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);

  const dataSessionId = data?.current?.session_id ?? data?.checkpoint?.usage.session_id ?? null;
  const visibleData = dataSessionId === sessionId ? data : null;

  const save = async () => {
    if (savingRef.current || !visibleData?.current) return;
    savingRef.current = true;
    setSaving(true);
    setMessage(null);
    // A GET that began with the old checkpoint must never land after this save.
    generationRef.current += 1;
    const generation = generationRef.current;
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    const controller = new AbortController();
    saveControllerRef.current = controller;
    // Keep the last known baseline and delta visible while the optimistic
    // compare is in flight. A blank/loading state would hide the exact
    // checkpoint timestamp being compared.
    try {
      const next = await saveUsageCheckpoint(
        sessionId,
        visibleData.checkpoint?.captured_at ?? null,
        controller.signal,
      );
      if (controller.signal.aborted
          || saveControllerRef.current !== controller
          || generationRef.current !== generation
          || sessionRef.current !== sessionId) return;
      setData(next);
      setLoading(false);
      setMessage('Usage checkpoint saved.');
    } catch (error) {
      if (controller.signal.aborted
          || saveControllerRef.current !== controller
          || generationRef.current !== generation
          || sessionRef.current !== sessionId) return;
      if (error instanceof UsageCheckpointRequestError && error.status === 409 && error.response) {
        setData(error.response);
        setLoading(false);
        setMessage('The checkpoint changed elsewhere. Loaded the latest saved checkpoint.');
      } else {
        setMessage(error instanceof Error ? error.message : 'Could not save usage checkpoint');
      }
    } finally {
      if (saveControllerRef.current === controller) {
        saveControllerRef.current = null;
        savingRef.current = false;
        if (generationRef.current === generation && sessionRef.current === sessionId) setSaving(false);
      }
    }
  };

  const delta = visibleData?.delta ?? null;
  const detail = delta?.reason || undefined;

  return (
    <section className="session-usage-since" aria-label="Usage since saved checkpoint">
      <div className="session-usage-since-head">
        <div>
          <h3>Usage since checkpoint</h3>
          <p className="session-usage-since-time">
            {visibleData?.checkpoint
              ? `Saved ${formatTimestamp(visibleData.checkpoint.captured_at)}`
              : loading
                ? 'Loading checkpoint…'
                : 'No checkpoint saved'}
          </p>
        </div>
        <button
          type="button"
          className="session-usage-since-save"
          disabled={saving || !visibleData?.current}
          onClick={() => { void save(); }}
        >
          {saving ? 'Saving…' : 'Save usage checkpoint'}
        </button>
      </div>

      {visibleData?.checkpoint && (
        <div className="session-usage-since-values" title={detail}>
          <div>
            <span className="session-usage-since-label">Tokens</span>
            <strong>{formatTokens(delta?.tokens ?? null)}</strong>
          </div>
          <div>
            <span className="session-usage-since-label">Estimated API cost</span>
            <strong>{formatCost(delta?.costUsd ?? null)}</strong>
          </div>
          {delta?.partial && <span className="session-usage-since-partial">Partial</span>}
        </div>
      )}

      {visibleData?.checkpoint && delta?.partial && detail && (
        <small className="session-usage-since-reason">{detail}</small>
      )}

      {!loading && !visibleData?.current && (
        <p className="session-usage-since-unavailable">Current usage counters are unavailable.</p>
      )}
      <p className="session-usage-since-note">Cost is an estimated API equivalent. It does not measure subscription billing or quota.</p>
      {message && <p className="session-usage-since-message" role="status">{message}</p>}
    </section>
  );
}
