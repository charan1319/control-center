import { isAbsolute } from 'node:path';

const MAX_PROJECT_LENGTH = 512;
const MAX_SESSION_ID_LENGTH = 512;
const MAX_OBJECTIVE_LENGTH = 2_000;
const MAX_FIELD_LENGTH = 8_000;
const MAX_DOCUMENTS = 20;
const MAX_PATH_LENGTH = 4_096;
const MAX_LABEL_LENGTH = 200;
const MAX_MILESTONES = 30;
const MAX_MILESTONE_ID_LENGTH = 200;
const MAX_MILESTONE_TITLE_LENGTH = 2_000;
const MAX_HANDOFF_CHARS = 24_000;
const MILESTONE_STATUSES = new Set(['pending', 'working', 'done', 'blocked']);

export class CheckpointError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'CheckpointError';
    this.statusCode = statusCode;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactObject(value, allowed, label = 'Request body') {
  if (!plainObject(value)) throw new CheckpointError(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new CheckpointError(`Unexpected field: ${key}`);
  }
  return value;
}

function boundedString(value, max, label, { nonempty = false } = {}) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    throw new CheckpointError(`${label} must be a string of at most ${max} characters`);
  }
  if (nonempty && !value.trim()) throw new CheckpointError(`${label} cannot be blank`);
  return value;
}

function identity(value, max, label) {
  return boundedString(value, max, label, { nonempty: true });
}

function expectedRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CheckpointError('expectedRevision must be a non-negative integer');
  }
  return value;
}

function normalizeDocuments(value) {
  if (!Array.isArray(value) || value.length > MAX_DOCUMENTS) {
    throw new CheckpointError(`documents must be an array of at most ${MAX_DOCUMENTS} items`);
  }
  return value.map((document, index) => {
    exactObject(document, new Set(['path', 'label']), `documents[${index}]`);
    const path = boundedString(document.path, MAX_PATH_LENGTH, `documents[${index}].path`, { nonempty: true });
    if (!isAbsolute(path)) throw new CheckpointError(`documents[${index}].path must be absolute`);
    return {
      path,
      label: boundedString(document.label, MAX_LABEL_LENGTH, `documents[${index}].label`),
    };
  });
}

function normalizeMilestones(value) {
  if (!Array.isArray(value) || value.length > MAX_MILESTONES) {
    throw new CheckpointError(`milestones must be an array of at most ${MAX_MILESTONES} items`);
  }
  const ids = new Set();
  return value.map((milestone, index) => {
    exactObject(milestone, new Set(['id', 'title', 'status', 'evidence_path']), `milestones[${index}]`);
    const id = boundedString(milestone.id, MAX_MILESTONE_ID_LENGTH, `milestones[${index}].id`, { nonempty: true });
    if (ids.has(id)) throw new CheckpointError(`Duplicate milestone id: ${id}`);
    ids.add(id);
    const title = boundedString(milestone.title, MAX_MILESTONE_TITLE_LENGTH, `milestones[${index}].title`, { nonempty: true });
    if (!MILESTONE_STATUSES.has(milestone.status)) {
      throw new CheckpointError(`milestones[${index}].status must be pending, working, done, or blocked`);
    }
    const normalized = { id, title, status: milestone.status };
    if (milestone.evidence_path !== undefined) {
      const evidencePath = boundedString(
        milestone.evidence_path,
        MAX_PATH_LENGTH,
        `milestones[${index}].evidence_path`,
        { nonempty: true },
      );
      if (!isAbsolute(evidencePath)) {
        throw new CheckpointError(`milestones[${index}].evidence_path must be absolute`);
      }
      normalized.evidence_path = evidencePath;
    }
    return normalized;
  });
}

function normalizeProjectInput(input) {
  exactObject(input, new Set([
    'project', 'expectedRevision', 'objective', 'completed', 'remaining', 'constraints',
    'documents', 'usage_baseline',
  ]), 'Checkpoint input');
  return {
    project: identity(input.project, MAX_PROJECT_LENGTH, 'project'),
    expectedRevision: expectedRevision(input.expectedRevision),
    objective: boundedString(input.objective, MAX_OBJECTIVE_LENGTH, 'objective'),
    completed: boundedString(input.completed, MAX_FIELD_LENGTH, 'completed'),
    remaining: boundedString(input.remaining, MAX_FIELD_LENGTH, 'remaining'),
    constraints: boundedString(input.constraints, MAX_FIELD_LENGTH, 'constraints'),
    documents: normalizeDocuments(input.documents),
    usage_baseline: Array.isArray(input.usage_baseline) ? input.usage_baseline : [],
  };
}

function normalizeProgressInput(input) {
  exactObject(input, new Set([
    'session_id', 'expectedRevision', 'objective', 'note', 'milestones',
  ]), 'Progress input');
  return {
    session_id: identity(input.session_id, MAX_SESSION_ID_LENGTH, 'session_id'),
    expectedRevision: expectedRevision(input.expectedRevision),
    objective: boundedString(input.objective, MAX_OBJECTIVE_LENGTH, 'objective'),
    note: boundedString(input.note, MAX_FIELD_LENGTH, 'note'),
    milestones: normalizeMilestones(input.milestones),
  };
}

function parseArray(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function presentCheckpoint(row) {
  if (!row) return null;
  return {
    project: row.project,
    revision: row.revision,
    objective: row.objective,
    completed: row.completed,
    remaining: row.remaining,
    constraints: row.constraints,
    documents: parseArray(row.documents_json),
    updated_at: row.updated_at,
    usage_baseline: parseArray(row.usage_baseline_json),
  };
}

/** Read an existing checkpoint without creating tables or importing the application database. */
export function readStoredProjectCheckpoint(database, project) {
  if (!database?.prepare || typeof project !== 'string' || !project) return null;
  try {
    return presentCheckpoint(database.prepare('SELECT * FROM project_checkpoints WHERE project=?').get(project));
  } catch {
    // Pulse context can be requested before the additive checkpoint table has
    // been initialized. Missing schema is equivalent to no saved checkpoint.
    return null;
  }
}

function presentProgress(row) {
  if (!row) return null;
  return {
    session_id: row.session_id,
    revision: row.revision,
    objective: row.objective,
    note: row.note,
    milestones: parseArray(row.milestones_json),
    updated_at: row.updated_at,
  };
}

export class CheckpointStore {
  constructor(database, { now = () => new Date().toISOString() } = {}) {
    if (!database?.prepare || !database?.exec || typeof database.transaction !== 'function') {
      throw new TypeError('CheckpointStore requires a better-sqlite3 database');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.database = database;
    this.now = now;
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS project_checkpoints (
        project             TEXT PRIMARY KEY,
        revision            INTEGER NOT NULL CHECK(revision >= 1),
        objective           TEXT NOT NULL,
        completed           TEXT NOT NULL,
        remaining           TEXT NOT NULL,
        constraints         TEXT NOT NULL,
        documents_json      TEXT NOT NULL,
        usage_baseline_json TEXT NOT NULL,
        updated_at          TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_progress (
        session_id      TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        revision        INTEGER NOT NULL CHECK(revision >= 1),
        objective       TEXT NOT NULL,
        note            TEXT NOT NULL,
        milestones_json TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
    `);
    this.selectProject = this.database.prepare('SELECT * FROM project_checkpoints WHERE project=?');
    this.insertProject = this.database.prepare(`
      INSERT INTO project_checkpoints
        (project, revision, objective, completed, remaining, constraints, documents_json, usage_baseline_json, updated_at)
      VALUES
        (@project, @revision, @objective, @completed, @remaining, @constraints, @documents_json, @usage_baseline_json, @updated_at)
    `);
    this.updateProject = this.database.prepare(`
      UPDATE project_checkpoints SET revision=@revision, objective=@objective, completed=@completed,
        remaining=@remaining, constraints=@constraints, documents_json=@documents_json,
        usage_baseline_json=@usage_baseline_json, updated_at=@updated_at
      WHERE project=@project
    `);
    this.selectProgress = this.database.prepare('SELECT * FROM session_progress WHERE session_id=?');
    this.insertProgress = this.database.prepare(`
      INSERT INTO session_progress
        (session_id, revision, objective, note, milestones_json, updated_at)
      VALUES (@session_id, @revision, @objective, @note, @milestones_json, @updated_at)
    `);
    this.updateProgress = this.database.prepare(`
      UPDATE session_progress SET revision=@revision, objective=@objective, note=@note,
        milestones_json=@milestones_json, updated_at=@updated_at
      WHERE session_id=@session_id
    `);

    this.writeProject = this.database.transaction(input => {
      const current = this.selectProject.get(input.project);
      const actual = current?.revision ?? 0;
      if (input.expectedRevision !== actual) {
        throw new CheckpointError(`Checkpoint revision conflict: expected ${input.expectedRevision}, current ${actual}`, 409);
      }
      const row = {
        ...input,
        revision: actual + 1,
        documents_json: JSON.stringify(input.documents),
        usage_baseline_json: JSON.stringify(input.usage_baseline),
        updated_at: this.timestamp(),
      };
      if (current) this.updateProject.run(row);
      else this.insertProject.run(row);
      return this.selectProject.get(input.project);
    });

    this.writeProgress = this.database.transaction(input => {
      const current = this.selectProgress.get(input.session_id);
      const actual = current?.revision ?? 0;
      if (input.expectedRevision !== actual) {
        throw new CheckpointError(`Progress revision conflict: expected ${input.expectedRevision}, current ${actual}`, 409);
      }
      const row = {
        ...input,
        revision: actual + 1,
        milestones_json: JSON.stringify(input.milestones),
        updated_at: this.timestamp(),
      };
      if (current) this.updateProgress.run(row);
      else this.insertProgress.run(row);
      return this.selectProgress.get(input.session_id);
    });
  }

  timestamp() {
    const value = this.now();
    if (typeof value === 'string' && value && Number.isFinite(Date.parse(value))) return value;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
    throw new CheckpointError('Checkpoint timestamp source returned an invalid timestamp', 500);
  }

  getProjectCheckpoint(project) {
    identity(project, MAX_PROJECT_LENGTH, 'project');
    return presentCheckpoint(this.selectProject.get(project));
  }

  saveProjectCheckpoint(input) {
    return presentCheckpoint(this.writeProject(normalizeProjectInput(input)));
  }

  getSessionProgress(sessionId) {
    identity(sessionId, MAX_SESSION_ID_LENGTH, 'session id');
    return presentProgress(this.selectProgress.get(sessionId));
  }

  saveSessionProgress(input) {
    return presentProgress(this.writeProgress(normalizeProgressInput(input)));
  }
}

function normalizeUsage(value, session) {
  if (!plainObject(value) || typeof value.session_id !== 'string' || value.session_id !== session.session_id) return null;
  if (!plainObject(value.tokens)) return null;
  const tokenKeys = ['uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'total'];
  if (tokenKeys.some(key => !Number.isFinite(value.tokens[key]) || value.tokens[key] < 0)) return null;
  if (typeof value.priced !== 'boolean' || !Number.isFinite(value.costUsd) || value.costUsd < 0) return null;
  const usage = {
    session_id: value.session_id,
    model: typeof value.model === 'string' ? value.model : null,
    cli_type: typeof value.cli_type === 'string' ? value.cli_type : null,
    priced: value.priced,
    costUsd: value.costUsd,
    source: typeof value.source === 'string' ? value.source : null,
    tokens: Object.fromEntries(tokenKeys.map(key => [key, value.tokens[key]])),
  };
  if (typeof value.pricing_key === 'string' && value.pricing_key.length <= 512 && !value.pricing_key.includes('\0')) {
    usage.pricing_key = value.pricing_key;
  }
  return usage;
}

function unavailableUsage(session) {
  return {
    session_id: session.session_id,
    model: typeof session.model === 'string' ? session.model : null,
    cli_type: typeof session.cli_type === 'string' ? session.cli_type : null,
    priced: false,
    costUsd: null,
    source: null,
    tokens: {
      uncachedInput: null,
      cacheRead: null,
      cacheWrite: null,
      output: null,
      total: null,
    },
  };
}

async function collectUsage(rootSessions, getUsage) {
  if (typeof getUsage !== 'function') return rootSessions.map(unavailableUsage);
  const settled = await Promise.allSettled(rootSessions.map(session => Promise.resolve(getUsage(session))));
  const rows = [];
  for (let index = 0; index < settled.length; index += 1) {
    const normalized = settled[index].status === 'fulfilled'
      ? normalizeUsage(settled[index].value, rootSessions[index])
      : null;
    rows.push(normalized || unavailableUsage(rootSessions[index]));
  }
  return rows;
}

function truncateContextValue(value, limit) {
  const text = String(value || '');
  if (text.length <= limit) return text;
  const marker = '\n[truncated within reported checkpoint context]';
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}

/** Render a saved checkpoint as bounded, explicitly reported project context. */
export function buildProjectCheckpointContext(checkpoint, { charBudget = 3_000 } = {}) {
  if (!checkpoint) return '';
  const budget = Number.isFinite(charBudget) ? Math.max(0, Math.floor(charBudget)) : 3_000;
  if (budget === 0) return '';
  const parts = [
    '--- Reported project checkpoint ---\n',
    `[${checkpoint.updated_at}] [checkpoint] [source: manual or agent report]\n`,
    'Reported completion and status are context only; verify referenced evidence before treating them as approval or scientific support.\n',
    `Objective:\n${truncateContextValue(checkpoint.objective, 600)}\n`,
    `Completed (reported):\n${truncateContextValue(checkpoint.completed, 600)}\n`,
    `Remaining (reported):\n${truncateContextValue(checkpoint.remaining, 600)}\n`,
    `Constraints (reported):\n${truncateContextValue(checkpoint.constraints, 600)}\n`,
  ];
  if (checkpoint.documents?.length) {
    parts.push('References (reported):\n');
    for (const document of checkpoint.documents) {
      parts.push(`- ${truncateContextValue(document.label || 'Reference', 120)}: ${truncateContextValue(document.path, 500)}\n`);
    }
  }
  const text = parts.join('');
  if (text.length <= budget) return text;
  const marker = '\n[reported checkpoint context truncated to fit]\n';
  return text.slice(0, Math.max(0, budget - marker.length)) + marker.slice(0, budget);
}

function routeError(reply, error) {
  const status = error instanceof CheckpointError ? error.statusCode : 500;
  return reply.status(status).send({ error: status === 500 ? 'Checkpoint operation failed' : error.message });
}

function boundedHandoffSection(text, budget, label) {
  if (text.length <= budget) return text;
  const marker = `\n[${label} truncated within its handoff section budget]\n`;
  if (marker.length >= budget) return marker.slice(0, budget);
  return text.slice(0, budget - marker.length) + marker;
}

function boundedHandoffValue(value, budget, label) {
  const text = String(value || '(none reported)');
  if (text.length <= budget) return text;
  const marker = `\n[${label} truncated]`;
  return text.slice(0, Math.max(0, budget - marker.length)) + marker;
}

/** Build bounded, source-linked context. It does not send, launch, approve, or validate reported work. */
export function buildProjectHandoff({ checkpoint, sessions = [], jobs = [], progress = [] } = {}) {
  const intro = [
    '# Project handoff\n',
    'Preserve completed and in-flight work. Check the referenced evidence before repeating work.\n',
    'Checkpoint and milestone states below are manually or agent reported context; they do not grant approval or establish scientific validity.\n\n',
  ].join('');

  let sessionSection = '## Live session observations\n';
  if (!sessions.length) sessionSection += 'No live root sessions.\n';
  for (const session of sessions) {
    const label = session.label || session.session_id;
    const workers = Number.isInteger(session.running_subagents) ? session.running_subagents : 'unknown';
    const line = `- ${label} (${session.session_id}): lifecycle=${session.status || 'unknown'}; activity=${session.activity_state || 'unknown'}; workers=${workers}; CLI=${session.cli_type || 'unknown'}; model=${session.model || 'unknown'}; cwd=${session.cwd || 'unknown'}\n`;
    sessionSection += boundedHandoffValue(line, 1_200, `session ${session.session_id}`);
  }
  sessionSection = boundedHandoffSection(sessionSection, 2_800, 'live sessions');

  let jobSection = '## Recorded process jobs\nProcess exit and test labels describe runner records only; they are not scientific conclusions.\n';
  if (!jobs.length) jobSection += 'No registered project jobs.\n';
  for (const job of jobs) {
    const outputs = Array.isArray(job.outputs) && job.outputs.length ? job.outputs.join(', ') : 'none';
    const line = `- ${job.title || job.id || 'job'}: id=${job.id || 'unknown'}; status=${job.status || 'unknown'}; session=${job.session_id || 'unknown'}; PID=${job.pid ?? 'none'}; log=${job.log_path || 'none'}; outputs=${outputs}\n`;
    jobSection += boundedHandoffValue(line, 1_500, `job ${job.id || 'unknown'}`);
  }
  jobSection = boundedHandoffSection(jobSection, 3_800, 'recorded jobs');

  let checkpointSection = '## Reported project checkpoint\n';
  if (!checkpoint) {
    checkpointSection += 'No checkpoint has been saved.\n';
  } else {
    checkpointSection += `Updated: ${checkpoint.updated_at}\nRevision: ${checkpoint.revision}\n`;
    checkpointSection += `Objective:\n${boundedHandoffValue(checkpoint.objective, 2_100, 'objective')}\n\n`;
    checkpointSection += `Constraints (reported):\n${boundedHandoffValue(checkpoint.constraints, 2_600, 'constraints')}\n\n`;
    if (checkpoint.documents?.length) {
      let references = 'References (reported):\n';
      for (const document of checkpoint.documents) {
        references += `- ${document.label || 'Reference'}: ${document.path}\n`;
      }
      checkpointSection += boundedHandoffSection(references, 2_800, 'checkpoint references') + '\n';
    }
    checkpointSection += `Completed (reported):\n${boundedHandoffValue(checkpoint.completed, 1_700, 'completed report')}\n\n`;
    checkpointSection += `Remaining (reported):\n${boundedHandoffValue(checkpoint.remaining, 1_700, 'remaining report')}\n`;
  }
  checkpointSection = boundedHandoffSection(checkpointSection, 11_200, 'reported checkpoint');

  let progressSection = '## Reported session progress\n';
  if (!progress.length) progressSection += 'No session progress has been reported.\n';
  for (const row of progress) {
    let report = `### ${row.session_id}\nUpdated: ${row.updated_at || 'unknown'}\nObjective: ${row.objective || '(none reported)'}\nNote: ${row.note || '(none reported)'}\n`;
    for (const milestone of row.milestones || []) {
      const evidence = milestone.evidence_path ? `; evidence reference: ${milestone.evidence_path}` : '';
      report += `- [reported ${milestone.status}] ${milestone.title} (${milestone.id})${evidence}\n`;
    }
    progressSection += boundedHandoffValue(report, 2_200, `progress for ${row.session_id}`) + '\n';
  }
  progressSection = boundedHandoffSection(progressSection, 5_400, 'reported progress');

  const result = [intro, sessionSection, jobSection, checkpointSection, progressSection].join('\n');
  return boundedHandoffSection(result, MAX_HANDOFF_CHARS, 'handoff');
}

/** Register read/write checkpoint routes. All external state is supplied through callbacks. */
export function registerCheckpointRoutes(fastify, {
  store,
  getSession,
  getProjectSessions,
  getJobs,
  getUsage,
  getUsageDelta,
} = {}) {
  if (!fastify || typeof fastify.get !== 'function' || typeof fastify.put !== 'function') {
    throw new TypeError('A Fastify instance is required');
  }
  if (!(store instanceof CheckpointStore)) throw new TypeError('A CheckpointStore is required');
  if (typeof getSession !== 'function' || typeof getProjectSessions !== 'function' || typeof getJobs !== 'function') {
    throw new TypeError('getSession, getProjectSessions, and getJobs callbacks are required');
  }
  if (getUsage !== undefined && typeof getUsage !== 'function') throw new TypeError('getUsage must be a function');
  if (getUsageDelta !== undefined && typeof getUsageDelta !== 'function') throw new TypeError('getUsageDelta must be a function');

  const projectRows = async project => {
    identity(project, MAX_PROJECT_LENGTH, 'project');
    const allSessions = await Promise.resolve(getProjectSessions(project));
    const rows = Array.isArray(allSessions) ? allSessions : [];
    const roots = rows.filter(session => session && !session.parent_session_id);
    if (roots.length === 0) throw new CheckpointError('Project not found', 404);
    return { rows, roots };
  };

  const projectState = async project => {
    const { rows, roots } = await projectRows(project);
    const sessions = roots.filter(session => session.status !== 'stopped');
    const jobGroups = await Promise.all(rows.map(session => Promise.resolve(getJobs(session.session_id))));
    const jobs = jobGroups.flatMap(group => Array.isArray(group) ? group : []);
    const progress = roots.map(session => store.getSessionProgress(session.session_id)).filter(Boolean);
    return { rows, roots, sessions, jobs, progress };
  };

  fastify.get('/api/projects/:project/checkpoint', async (request, reply) => {
    try {
      const state = await projectState(request.params.project);
      const checkpoint = store.getProjectCheckpoint(request.params.project);
      const response = { checkpoint, sessions: state.sessions, jobs: state.jobs, progress: state.progress };
      if (checkpoint && getUsageDelta) {
        const currentUsage = await collectUsage(state.roots, getUsage);
        response.usage = {
          baselineCapturedAt: checkpoint.updated_at,
          delta: await Promise.resolve(getUsageDelta(checkpoint.usage_baseline, currentUsage)),
        };
      }
      return response;
    } catch (error) {
      request.log?.error?.({ err: error }, 'project checkpoint read failed');
      return routeError(reply, error);
    }
  });

  fastify.put('/api/projects/:project/checkpoint', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    try {
      const state = await projectRows(request.params.project);
      const body = exactObject(request.body, new Set([
        'expectedRevision', 'objective', 'completed', 'remaining', 'constraints', 'documents',
      ]));
      const usage_baseline = await collectUsage(state.roots, getUsage);
      const checkpoint = store.saveProjectCheckpoint({
        project: request.params.project,
        expectedRevision: body.expectedRevision,
        objective: body.objective,
        completed: body.completed,
        remaining: body.remaining,
        constraints: body.constraints,
        documents: body.documents,
        usage_baseline,
      });
      return checkpoint;
    } catch (error) {
      request.log?.error?.({ err: error }, 'project checkpoint write failed');
      return routeError(reply, error);
    }
  });

  fastify.get('/api/projects/:project/handoff', async (request, reply) => {
    try {
      const state = await projectState(request.params.project);
      const checkpoint = store.getProjectCheckpoint(request.params.project);
      return {
        text: buildProjectHandoff({ checkpoint, ...state }),
        generated_at: store.timestamp(),
      };
    } catch (error) {
      request.log?.error?.({ err: error }, 'project handoff build failed');
      return routeError(reply, error);
    }
  });

  const requireRootSession = async id => {
    identity(id, MAX_SESSION_ID_LENGTH, 'session id');
    const session = await Promise.resolve(getSession(id));
    if (!session) throw new CheckpointError('Session not found', 404);
    if (session.parent_session_id) throw new CheckpointError('Progress can only be reported for root sessions');
    return session;
  };

  fastify.get('/api/sessions/:id/progress', async (request, reply) => {
    try {
      await requireRootSession(request.params.id);
      return { progress: store.getSessionProgress(request.params.id) };
    } catch (error) {
      return routeError(reply, error);
    }
  });

  fastify.put('/api/sessions/:id/progress', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    try {
      await requireRootSession(request.params.id);
      const body = exactObject(request.body, new Set(['expectedRevision', 'objective', 'note', 'milestones']));
      return store.saveSessionProgress({
        session_id: request.params.id,
        expectedRevision: body.expectedRevision,
        objective: body.objective,
        note: body.note,
        milestones: body.milestones,
      });
    } catch (error) {
      return routeError(reply, error);
    }
  });
}
