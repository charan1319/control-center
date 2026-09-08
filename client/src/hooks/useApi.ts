import { useState, useEffect, useCallback, useRef } from 'react';

interface UseApiResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  // true once the first request for the current fetcher has completed
  // (successfully or not) — the difference between "loading" and "empty"
  settled: boolean;
  refresh: () => void;
}

export function useApi<T>(
  fetcher: (() => Promise<T>) | null,
  options?: {
    refreshInterval?: number;
    enabled?: boolean;
  }
): UseApiResult<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState(false);
  const mounted = useRef(true);
  const enabled = options?.enabled ?? true;
  // Only the latest request may commit: a response from a previous fetcher or
  // enabled-state must not overwrite newer data or mark the new one settled.
  const seq = useRef(0);

  const doFetch = useCallback(async () => {
    if (!fetcher || !enabled) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      const result = await fetcher();
      if (!mounted.current || id !== seq.current) return;
      setData(result);
      setError(null);
    } catch (err) {
      if (!mounted.current || id !== seq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current && id === seq.current) {
        setLoading(false);
        setSettled(true);
      }
    }
  }, [fetcher, enabled]);

  useEffect(() => {
    seq.current++; // invalidate anything still in flight for the previous fetcher
    setSettled(false);
    doFetch();

    const interval = options?.refreshInterval;
    if (!interval || !enabled) return;

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        doFetch();
      }
    }, interval);

    return () => clearInterval(timer);
  }, [doFetch, options?.refreshInterval, enabled]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  return { data, loading, error, settled, refresh: doFetch };
}
