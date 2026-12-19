export interface TrackedJob {
  id: string;
  session_id: string;
  title: string;
  source: 'wrapped' | 'attached';
  status: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
  pid: number | null;
  started_at: string | null;
  finished_at: string | null;
  runtime_seconds: number;
  exit_code: number | null;
  signal: string | null;
  log_path: string | null;
  log_updated_at: string | null;
  outputs: string[];
  progress: {
    completed: number;
    total: number;
    unit: string | null;
    message: string | null;
    reported_at: string;
  } | null;
}

export interface JobLog {
  text: string;
  truncated: boolean;
  total_bytes: number;
}

export interface ResourceSample {
  sampled_at: string;
  cpu: { percent: number; observed_interval_ms: number } | null;
  memory: {
    total_bytes: number;
    used_bytes: number;
    available_bytes: number;
    percent: number;
  } | null;
  disk: {
    path: string;
    total_bytes: number;
    used_bytes: number;
    available_bytes: number;
    percent: number;
  } | null;
  gpus: Array<{
    name: string;
    memory_total_bytes: number | null;
    memory_used_bytes: number | null;
    utilization_percent: number | null;
  }> | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Request failed (${response.status})`);
  }
  return response.json();
}

const base = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/jobs`;

export const jobsApi = {
  list: (sessionId: string) => request<{ jobs: TrackedJob[] }>(base(sessionId)),
  log: (sessionId: string, id: string) => request<JobLog>(`${base(sessionId)}/${encodeURIComponent(id)}/log`),
  attach: (sessionId: string, data: { pid: number; title: string; logPath?: string; outputs?: string[] }) =>
    request<TrackedJob>(`${base(sessionId)}/attach`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }),
  remove: (sessionId: string, id: string) => request<{ ok: boolean }>(`${base(sessionId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  resources: (signal?: AbortSignal) => request<ResourceSample>('/api/resources', { signal }),
};
