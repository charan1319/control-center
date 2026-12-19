export type MilestoneStatus = 'pending' | 'working' | 'done' | 'blocked';

export interface ReportedMilestone {
  id: string;
  title: string;
  status: MilestoneStatus;
  evidence_path?: string;
}

export interface SessionProgress {
  session_id: string;
  revision: number;
  objective: string;
  note: string;
  milestones: ReportedMilestone[];
  updated_at: string;
}

export interface ProgressResponse {
  progress: SessionProgress | null;
}

export class ProgressApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ProgressApiError';
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ProgressApiError(body?.error || `Request failed (${response.status})`, response.status);
  }
  return response.json();
}

const endpoint = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/progress`;

export const progressApi = {
  get: (sessionId: string, signal?: AbortSignal) =>
    request<ProgressResponse>(endpoint(sessionId), { signal }),

  put: (sessionId: string, data: {
    expectedRevision: number;
    objective: string;
    note: string;
    milestones: ReportedMilestone[];
  }, signal?: AbortSignal) => request<SessionProgress>(endpoint(sessionId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  }).then(progress => ({ progress })),
};
