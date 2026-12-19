import { useEffect, useState } from 'react';
import type { FileInfo } from '../types';
import { resultsApi } from '../results-api';
import type { SessionResult } from '../results-api';
import './ResultsView.css';

interface ResultsViewProps {
  sessionId: string;
}

interface FileState {
  info?: FileInfo;
  error?: string;
}

interface CachedFileState {
  state: FileState;
  checkedAt: number;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatModified(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function unavailableText(info?: FileInfo, error?: string): string {
  if (error) return error;
  if (!info || info.exists) return '';
  if (info.reason === 'denied') return 'The server cannot read this file.';
  if (info.reason === 'directory') return 'This path is a folder.';
  if (info.reason === 'not-a-file') return 'This path is not a regular file.';
  return 'This file is no longer at the offered path.';
}

function ResultRow({
  sessionId,
  result,
  fileState,
  busy,
  onUnpin,
}: {
  sessionId: string;
  result: SessionResult;
  fileState?: FileState;
  busy: boolean;
  onUnpin: (result: SessionResult) => void;
}) {
  const info = fileState?.info;
  const available = info?.exists === true;
  const name = info?.name || result.name || result.path.split('/').pop() || result.path;
  const unavailable = unavailableText(info, fileState?.error);

  return (
    <li className={`results-row${unavailable ? ' unavailable' : ''}`}>
      <div className="results-row-main">
        <div className="results-row-heading">
          <span className="results-file-name" title={result.path}>{name}</span>
          <span className="results-sources" aria-label={`Sources: ${result.sources.join(', ')}`}>
            {result.sources.map(source => <span key={source} className={`results-source source-${source}`}>{source}</span>)}
          </span>
        </div>
        {result.label && <div className="results-job-label">{result.label}</div>}
        <div className="results-path" title={result.path}>{result.path}</div>
        {available ? (
          <div className="results-file-meta">
            <span>{formatBytes(info.size ?? 0)} current bytes</span>
            {info.modified && <span>Modified <time dateTime={info.modified}>{formatModified(info.modified)}</time></span>}
          </div>
        ) : unavailable ? (
          <div className="results-file-problem" role="status">{unavailable}</div>
        ) : (
          <div className="results-file-meta" role="status">Checking the live file…</div>
        )}
      </div>
      <div className="results-row-actions">
        {available ? (
          <a
            className="results-download"
            href={resultsApi.downloadUrl(sessionId, result.path)}
            download={name}
            aria-label={`Download ${name}`}
          >
            Download
          </a>
        ) : (
          <span className="results-download disabled" aria-disabled="true">Unavailable</span>
        )}
        {result.pinned && (
          <button type="button" className="results-unpin" onClick={() => onUnpin(result)} disabled={busy}>
            Unpin
          </button>
        )}
      </div>
    </li>
  );
}

export function ResultsView({ sessionId }: ResultsViewProps) {
  const [results, setResults] = useState<SessionResult[]>([]);
  const [files, setFiles] = useState<Record<string, FileState>>({});
  const [loading, setLoading] = useState(true);
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let cancelled = false;
    const fileCache = new Map<string, CachedFileState>();

    const schedule = (delay: number) => {
      if (!cancelled) timer = window.setTimeout(() => { void load(false); }, delay);
    };

    const load = async (showLoading: boolean) => {
      if (showLoading) setLoading(true);
      try {
        const response = await resultsApi.list(sessionId, controller.signal);
        if (cancelled) return;
        setResults(response.results);
        setIndexing(response.indexing);
        setError(null);

        const checkedAt = Date.now();
        const needsCheck = response.results.filter(result => {
          const cached = fileCache.get(result.path);
          return !cached || checkedAt - cached.checkedAt >= 4_500;
        });
        const checks = await mapWithConcurrency(needsCheck, 6, async result => {
          try {
            const info = await resultsApi.fileInfo(sessionId, result.path, controller.signal);
            return [result.path, { info }] as const;
          } catch (fileError) {
            if (controller.signal.aborted) throw fileError;
            return [result.path, { error: fileError instanceof Error ? fileError.message : 'Could not check this file.' }] as const;
          }
        });
        if (cancelled) return;
        for (const [resultPath, state] of checks) fileCache.set(resultPath, { state, checkedAt });
        setFiles(Object.fromEntries(response.results.flatMap(result => {
          const cached = fileCache.get(result.path);
          return cached ? [[result.path, cached.state]] : [];
        })));
        schedule(response.indexing ? 750 : 5_000);
      } catch (loadError) {
        if (controller.signal.aborted) return;
        setError(loadError instanceof Error ? loadError.message : 'Could not load results.');
        schedule(5_000);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load(true);
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [sessionId, reload]);

  const refresh = () => setReload(value => value + 1);

  const handlePin = async (event: React.FormEvent) => {
    event.preventDefault();
    const requested = path.trim();
    if (!requested || busyPath !== null) return;
    setBusyPath(requested);
    setPinError(null);
    try {
      await resultsApi.pin(sessionId, requested);
      setPath('');
      refresh();
    } catch (pinFailure) {
      setPinError(pinFailure instanceof Error ? pinFailure.message : 'Could not pin this file.');
    } finally {
      setBusyPath(null);
    }
  };

  const handleUnpin = async (result: SessionResult) => {
    if (busyPath !== null) return;
    setBusyPath(result.path);
    setPinError(null);
    try {
      await resultsApi.unpin(sessionId, result.path);
      refresh();
    } catch (unpinFailure) {
      setPinError(unpinFailure instanceof Error ? unpinFailure.message : 'Could not unpin this file.');
    } finally {
      setBusyPath(null);
    }
  };

  return (
    <section className="results-view" aria-label="Session results">
      <div className="results-toolbar">
        <div>
          <h3>Results</h3>
          <p>Live files · sizes and modified times reflect the current server copy.</p>
        </div>
        <button type="button" className="results-refresh" onClick={refresh} disabled={loading || busyPath !== null} aria-label="Refresh results">
          Refresh
        </button>
      </div>

      <form className="results-pin-form" onSubmit={handlePin}>
        <label htmlFor={`result-path-${sessionId}`}>Pin a file path</label>
        <div className="results-pin-controls">
          <input
            id={`result-path-${sessionId}`}
            type="text"
            value={path}
            maxLength={8192}
            onChange={event => { setPath(event.target.value); setPinError(null); }}
            placeholder="Relative to this session, or an absolute path"
            autoComplete="off"
          />
          <button type="submit" disabled={!path.trim() || busyPath !== null}>Pin</button>
        </div>
      </form>

      {pinError && <div className="results-error" role="alert">{pinError}</div>}
      {indexing && <div className="results-indexing" role="status">Finding earlier offered files…</div>}

      {error ? (
        <div className="results-load-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={refresh}>Retry</button>
        </div>
      ) : loading && results.length === 0 ? (
        <div className="results-empty" role="status">Loading results…</div>
      ) : results.length === 0 ? (
        <div className="results-empty">
          Files offered with <code>Download: path</code>, pinned here, or declared by a job appear on this shelf.
        </div>
      ) : (
        <ul className="results-list">
          {results.map(result => (
            <ResultRow
              key={result.path}
              sessionId={sessionId}
              result={result}
              fileState={files[result.path]}
              busy={busyPath !== null}
              onUnpin={handleUnpin}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
