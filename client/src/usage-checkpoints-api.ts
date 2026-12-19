export type UsageAccountingSource = 'ledger' | 'computed' | string | null;

export interface UsageTokenBuckets {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
}

export interface CheckpointSessionUsage {
  session_id: string;
  model: string | null;
  cli_type: string;
  source: UsageAccountingSource;
  priced: boolean;
  costUsd: number;
  pricing_key?: string | null;
  tokens: UsageTokenBuckets;
}

export interface UsageDeltaRow {
  session_id: string;
  model: string | null;
  source: UsageAccountingSource;
  tokens: number | null;
  costUsd: number | null;
  partial: boolean;
  reason: string | null;
}

export interface UsageDelta {
  tokens: number | null;
  costUsd: number | null;
  partial: boolean;
  reason: string | null;
  rows: UsageDeltaRow[];
}

export interface UsageCheckpoint {
  captured_at: string;
  usage: CheckpointSessionUsage;
}

export interface UsageCheckpointResponse {
  checkpoint: UsageCheckpoint | null;
  current: CheckpointSessionUsage | null;
  delta: UsageDelta | null;
}

export class UsageCheckpointRequestError extends Error {
  status: number;
  response: (UsageCheckpointResponse & { error?: string }) | null;

  constructor(status: number, message: string, response: (UsageCheckpointResponse & { error?: string }) | null) {
    super(message);
    this.name = 'UsageCheckpointRequestError';
    this.status = status;
    this.response = response;
  }
}

async function request(url: string, init?: RequestInit): Promise<UsageCheckpointResponse> {
  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal = init?.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  const response = await fetch(url, {
    ...init,
    signal,
  });
  let body: (UsageCheckpointResponse & { error?: string }) | null = null;
  try { body = await response.json(); } catch { /* an upstream error may not be JSON */ }
  if (!response.ok) {
    throw new UsageCheckpointRequestError(
      response.status,
      body?.error || `${response.status} ${response.statusText}`,
      body,
    );
  }
  return body as UsageCheckpointResponse;
}

export function getUsageCheckpoint(
  sessionId: string,
  signal?: AbortSignal,
): Promise<UsageCheckpointResponse> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/usage-checkpoint`, { signal });
}

export function saveUsageCheckpoint(
  sessionId: string,
  expectedCapturedAt: string | null,
  signal?: AbortSignal,
): Promise<UsageCheckpointResponse> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/usage-checkpoint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedCapturedAt }),
    signal,
  });
}
