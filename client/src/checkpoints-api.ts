import type { Session } from './types';
import type { TrackedJob } from './jobs-api';

export interface DocumentReference { path: string; label: string }
export interface ProjectCheckpoint {
  project: string;
  revision: number;
  objective: string;
  completed: string;
  remaining: string;
  constraints: string;
  documents: DocumentReference[];
  updated_at: string;
}
export interface ReportedProgress {
  session_id: string;
  revision: number;
  objective: string;
  note: string;
  updated_at: string;
  milestones: Array<{ id: string; title: string; status: 'pending' | 'working' | 'done' | 'blocked'; evidence_path?: string }>;
}
export interface CheckpointSnapshot {
  checkpoint: ProjectCheckpoint | null;
  sessions: Session[];
  jobs: TrackedJob[];
  progress: ReportedProgress[];
  usage?: { baselineCapturedAt: string; delta: { tokens: number | null; costUsd: number | null; partial: boolean; reason: string | null } };
}
export type CheckpointEdit = Pick<ProjectCheckpoint, 'objective' | 'completed' | 'remaining' | 'constraints' | 'documents'> & { expectedRevision: number };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `Request failed (${response.status})`);
  }
  return response.json();
}
const base = (project: string) => `/api/projects/${encodeURIComponent(project)}`;
export const checkpointsApi = {
  get: (project: string) => request<CheckpointSnapshot>(`${base(project)}/checkpoint`),
  save: (project: string, edit: CheckpointEdit) => request<ProjectCheckpoint>(`${base(project)}/checkpoint`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit),
  }),
  handoff: (project: string) => request<{ text: string; generated_at?: string }>(`${base(project)}/handoff`),
};
