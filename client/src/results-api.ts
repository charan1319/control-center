import type { FileInfo } from './types';

export type ResultSource = 'offered' | 'pinned' | 'job';

export interface SessionResult {
  sessionId: string;
  path: string;
  name: string;
  sources: ResultSource[];
  pinned: boolean;
  offeredAt: string | null;
  pinnedAt: string | null;
  jobId: string | null;
  label: string | null;
  discoveredAt: string;
}

export interface ResultsResponse {
  results: SessionResult[];
  indexing: boolean;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (typeof body?.error === 'string') message = body.error;
    } catch { /* keep the HTTP status */ }
    throw new Error(message);
  }
  return response.json();
}

export const resultsApi = {
  list: (sessionId: string, signal?: AbortSignal) =>
    fetchJson<ResultsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/results`, { signal }),

  pin: (sessionId: string, path: string) =>
    fetchJson<{ result: SessionResult }>(`/api/sessions/${encodeURIComponent(sessionId)}/results/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    }),

  unpin: (sessionId: string, path: string) =>
    fetchJson<{ ok: true; result: SessionResult | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/results/pins`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    }),

  fileInfo: (sessionId: string, path: string, signal?: AbortSignal) =>
    fetchJson<FileInfo>(`/api/sessions/${encodeURIComponent(sessionId)}/file-info?path=${encodeURIComponent(path)}`, { signal }),

  downloadUrl: (sessionId: string, path: string) =>
    `/api/sessions/${encodeURIComponent(sessionId)}/download?path=${encodeURIComponent(path)}`,
};
