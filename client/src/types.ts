// ─── Database models (match server responses) ───

export interface Session {
  session_id: string;
  cwd: string;
  model: string;
  transcript: string | null;
  tmux_target: string | null;
  status: 'starting' | 'active' | 'waiting_permission' | 'pausing' | 'paused' | 'stopped';
  label: string | null;
  project: string | null;
  auto_approve: number;
  pending_tool: string | null;
  pending_tool_input: string | null;
  created_at: string;
  updated_at: string;
  // Joined from heartbeats
  last_tool: string | null;
  last_heartbeat: string | null;
  tool_count: number;
  // Authoritative server-side activity, separate from the DB lifecycle status.
  // Optional while the frontend may still connect to an older server build.
  activity_state?: 'running' | 'idle' | 'unknown';
  // Server-verified working descendants, including native Codex workers.
  // An explicit zero overrides legacy hook rows that may have gone stale.
  running_subagents?: number;
  // Added in later phases (optional until then)
  cli_type?: 'claude' | 'gemini' | 'antigravity' | 'codex' | 'opencode' | 'opencode-cloud';
  local_session_dir?: string | null;
  snapshot_hash?: string | null;
  pulse_enabled?: number;
  files?: FileEdit[];
  conflicts?: string[];
  // Pulse evolution additions
  parent_session_id?: string | null;
  last_idle_signal?: string | null;
  // Codex auto-compact: send /compact at this context percent (null = default, 0 = off)
  compact_threshold?: number | null;
  // Send the global continuation message when this Claude session's own usage limit resets.
  auto_continue?: number;
  // The session this one continues, set when a killed session is resumed
  resumed_from?: string | null;
  // Server's answer to "can this stopped session be picked up again?"
  resumable?: boolean;
}

export interface SessionEvent {
  id: number;
  session_id: string;
  event: string;
  tool_name: string | null;
  tool_input: string | null;
  created_at: string;
  // Enrichments from server
  auto_approved?: boolean;
  // Display helpers (joined from session)
  label?: string;
  session_cwd?: string;
  cwd?: string;
  timestamp?: string;
}

export interface FileEdit {
  file_path: string;
  tool_name: string;
  last_edited: string;
}

// A file on the server that the browser may pull down. `exists` is false when
// the agent named a path that has since been moved or deleted.
export interface FileInfo {
  path: string;
  name: string;
  exists: boolean;
  size?: number;
  modified?: string;
  reason?: 'missing' | 'denied' | 'directory' | 'not-a-file';
}

export interface TranscriptEntry {
  type: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'thinking' | 'system';
  subtype?: 'task_notification' | 'compact' | 'local_command' | 'agent_message' | 'meta';
  content: string;
  detail?: string;
  status?: string;
  tool_name?: string;
  tool_input_summary?: string;
  tool_input_full?: string;
  tool_result?: string;
  is_error?: boolean;
  timestamp?: string;
  stop_reason?: string;
  // Consecutive provider chunks belonging to one logical assistant response.
  // OpenCode uses this when a nonterminal response is continued in a new row.
  group_id?: string;
}

export interface ScheduledMessage {
  id: number;
  session_id: string;
  message: string;
  scheduled_for: string;
  kind: 'manual' | 'limit_reset';
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  attempts: number;
  last_error?: string | null;
  created_at: string;
  sent_at?: string | null;
  after_limit_reset?: number;
  triggered_at?: string | null;
}

export interface ContextUsage {
  used: number;
  output: number;
  contextWindow: number | null;
}

export interface Todo {
  id: number;
  project: string;
  title: string;
  details: string;
  status: 'pending' | 'in_progress' | 'done';
  priority: number;
  session_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PulseDocument {
  markdown: string;
  userNotes: string;
}

export interface ProjectPreset {
  name: string;
  cwd: string;
}

export interface SessionTemplate {
  id: string;
  name: string;
  label?: string;
  cwd?: string;
  project?: string;
  autoApprove?: number;
  prompt?: string;
}

export interface ServerInfo {
  serverCwd: string;
  aiSummaryEnabled: boolean;
  // New clients require this before sending guarded voice input. It is optional
  // so a newly built frontend fails closed while an older server is still live.
  voiceInputGuard?: boolean;
  // Server-wide Codex auto-compact threshold (0 = off) inherited by sessions without their own
  codexCompactAt?: number;
  // Auto-compact window applied to launched Claude sessions ('auto' = model default)
  claudeAutocompact?: number | 'auto';
  localModelEnabled?: boolean;
  // Launches require an explicit server opt-in and an available Gemini CLI.
  // Absent on older servers, so new clients keep this option disabled.
  geminiEnabled?: boolean;
  // Launches require an explicit server opt-in and an available Antigravity CLI.
  antigravityEnabled?: boolean;
  unionAlphaEnabled?: boolean;
  unionAlphaModel?: string;
}

export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
}

export interface Stats {
  totalSessions: number;
  sessionsThisWeek: number;
  totalEvents: number;
  mostUsedTool: string | null;
  avgDurationMinutes: number | null; // null until a session has finished
  aiSummaryCalls: number;
  aiCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
}

// ─── Cost / token usage ───
export interface UsageTokenBuckets {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
}

export interface SessionUsage {
  session_id: string;
  model: string | null;
  cli_type: string;
  priced: boolean;
  costUsd: number;
  tokens: UsageTokenBuckets;
}

export interface UsageSummary {
  days: number;
  pricing: { source: string; fetchedAt: string | null; modelCount: number; overrides?: number };
  totals: { costUsd: number; tokens: UsageTokenBuckets; unpricedSessions: number };
  byDay: Array<{ day: string; sessions: number; costUsd: number; tokens: number; unpriced: number }>;
  byModel: Array<{ model: string; cli_type: string; sessions: number; costUsd: number; tokens: number; priced: boolean }>;
  topSessions: Array<{ session_id: string; label: string | null; project: string | null; cli_type: string; model: string | null; status: string; created_at: string; costUsd: number; priced: number; tokens: number }>;
}

// ─── Pulse types ───

export interface Pulse {
  id: string;
  project: string;
  name: string;
  description: string;
  is_main: number;
  entry_count: number;
  created_at: string;
  updated_at: string;
}

export interface PulseEntry {
  id: number;
  pulse_id: string;
  session_id: string | null;
  session_label?: string;
  entry_type: 'briefing' | 'file_change' | 'status' | 'user_note' | 'compaction';
  content: string;
  created_at: string;
}

export interface PulseMembership {
  session_id: string;
  pulse_id: string;
  pulse_name: string;
  is_main: number;
}

// ─── Team types ───

export interface TeamRole {
  name: string;
  description: string;
  agent_type: string;
  auto_approve: 'full' | 'readonly' | 'none';
}

export interface TeamTemplate {
  id: string;
  name: string;
  description: string;
  roles: TeamRole[] | string; // JSON string from DB or parsed array
  coordinator_prompt: string;
  project?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamInstance {
  id: string;
  template_id: string;
  project: string;
  lead_session_id: string | null;
  status: 'active' | 'completed' | 'failed';
  objective: string;
  summary?: string | null;
  created_at: string;
  completed_at?: string | null;
}

// ─── WebSocket messages ───

// One plan-usage window: how much of it is consumed and when it resets.
export interface PlanLimitWindow {
  kind: string;
  group: string | null;
  label: string;
  percent: number;
  severity: string;
  resetsAt: string | null;
  scope: string | null;
}

// Usage for one CLI. `limits` is empty when no percentage is actually known —
// Claude publishes none locally — in which case `local` may carry the fact that
// a limit was hit, and `error` says why there is no gauge.
export interface PlanLimits {
  // 'kept': this reader had no percentages, so the server filled in the
  // reading its scheduled checks hold; measuredAt says when that was taken.
  source: 'api' | 'rollout' | 'local' | 'kept' | null;
  limits: PlanLimitWindow[];
  plan?: string | null;
  measuredAt?: string | null;
  local?: { kind: string; label: string; hit: boolean; resetsAt: string } | null;
  error: string | null;
}

// ─── Plan limits, as kept by the server (limits-collector.js) ───

// Where a reading came from. All but 'usage-endpoint' are the CLIs' own
// reports; that one is what the header's on-demand reader fetched.
export type LimitSource = 'statusline' | 'headless' | 'app-server' | 'rollout' | 'usage-endpoint' | 'agy-usage';

// Gemini is the Google account's quota as Antigravity CLI reports it.
export type LimitProvider = 'claude' | 'codex' | 'gemini';

export interface LimitWindowReading {
  key: string;
  label: string;
  percent: number;
  severity: 'normal' | 'warning' | 'exhausted';
  resetsAt: string | null;
  windowMinutes: number | null;
  scope: string | null;
  source: LimitSource;
  measuredAt: string;
  // The window has reset since this was read; nothing newer is known.
  expired: boolean;
  // Where the window ends at the rate so far; null early in a window.
  pace: { elapsedPercent: number; projectedPercent: number } | null;
}

export interface LimitProviderSnapshot {
  windows: LimitWindowReading[];
  measuredAt: string | null;
  staleAfterMinutes: number;
  stale: boolean;
  plan: string | null;
  resetCredits: { available: number; nextExpiresAt: string | null } | null;
  credits: { unlimited: boolean; balance: string | null } | null;
  statusline: { seenAt: string | null; reporting: boolean; version: string | null } | null;
  check: {
    enabled: boolean;
    lastAttemptAt: string | null;
    lastOkAt: string | null;
    error: string | null;
    via: string | null;
    // Why no check is due right now, when one is not.
    waiting: string | null;
  };
}

export interface LimitSnapshot {
  generatedAt: string;
  providers: Record<LimitProvider, LimitProviderSnapshot>;
  settings: {
    checkMinutes: number;
    claudeProbe: boolean;
    claudeStaleMinutes: number;
    codexAppServer: boolean;
    // Whether the server reads Gemini quota at all (Antigravity CLI set up).
    geminiUsage: boolean;
  };
}

export interface LimitHistoryPoint { t: string; percent: number; resetsAt: string | null }

export interface LimitHistory {
  hours: number;
  providers: Record<LimitProvider, Record<string, LimitHistoryPoint[]>>;
}

export interface LimitCheckResult {
  results: Partial<Record<LimitProvider, { ok: boolean; skipped?: string; error?: string }>>;
  snapshot: LimitSnapshot;
}

// A subagent running inside a session. It has no card of its own, so this is
// the only place the parent's chat can show that work is happening beneath it.
export interface RunningSubagent {
  session_id: string;
  model: string | null;
  started_at: string | null;
  running_seconds: number | null;
  task: string;
  activity: { tool: string; detail: string } | null;
}

// A launch that created its tmux pane but whose CLI has not reported in yet —
// usually stopped on a trust dialog waiting for an answer. It has no session
// row, so it is addressed by the pane the launcher made.
export interface PendingLaunch {
  tmux_target: string;
  label: string;
  project: string | null;
  cwd: string | null;
  waiting_since: string;
  waiting_seconds: number;
  pane_tail: string;
}

export type WSIncoming =
  | { type: 'init'; sessions: Session[]; recentEvents: SessionEvent[]; pulseMemberships?: PulseMembership[]; pendingLaunches?: PendingLaunch[]; buildId?: string }
  | { type: 'pending_launches'; launches: PendingLaunch[] }
  | { type: 'session_update'; session: Session }
  | { type: 'event'; event: string; session_id: string; tool_name?: string; tool_input?: string; timestamp?: string; auto_approved?: boolean }
  | { type: 'transcript_update'; session_id: string; entries: TranscriptEntry[]; turnComplete?: boolean; contextUsage?: ContextUsage }
  | { type: 'transcript_ready'; session_id: string }
  | { type: 'todo_session_stopped'; todo_id: number; session_id: string }
  // Pulse events
  | { type: 'pulse_entry'; pulse_id: string; entry: PulseEntry }
  | { type: 'pulse_update'; pulse: Pulse }
  | { type: 'pulse_deleted'; pulse_id: string }
  | { type: 'pulse_member_added'; pulse_id: string; session_id: string }
  | { type: 'pulse_member_removed'; pulse_id: string; session_id: string }
  // Subagent events
  | { type: 'subagent_started'; parent_session_id: string; session: Session }
  | { type: 'subagent_stopped'; parent_session_id: string; session_id: string }
  // Task events
  | { type: 'task_created'; session_id: string; task_subject: string }
  | { type: 'task_completed'; session_id: string; task_subject: string }
  // Team events
  | { type: 'team_launched'; team: TeamInstance }
  | { type: 'team_completed'; team_id: string; summary: string };

export type WSOutgoing =
  | { type: 'subscribe_transcript'; session_id: string }
  | { type: 'unsubscribe_transcript'; session_id?: string };

// ─── Derived UI types ───

export type StatusClass = 'starting' | 'active' | 'idle' | 'unknown' | 'waiting' | 'pausing' | 'paused' | 'stopped';
