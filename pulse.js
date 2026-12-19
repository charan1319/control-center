import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import crypto from 'node:crypto';
import * as db from './db.js';
import config from './config.js';
import { buildProjectCheckpointContext, readStoredProjectCheckpoint } from './project-checkpoints.js';

// Next to the database, so an isolated CC_DB_PATH never reads another instance's notes.
const PULSE_DIR = join(dirname(config.dbPath), 'pulse');

function sanitizeProject(project) {
  return project.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function mainPulseId(project) {
  return `main-${sanitizeProject(project)}`;
}

// ──────────────────────────────────────────────
// Lazy creation — ensures a main pulse exists for a project
// ──────────────────────────────────────────────

export function getOrCreateMainPulse(project) {
  if (!project) return null;
  const id = mainPulseId(project);
  db.insertPulseIgnore({ id, project, name: 'Main', description: '', is_main: 1 });
  return db.getPulse(id);
}

// ─────────���────────────────────────────────────
// Migration — run once on startup to migrate from data/pulse/*.json
// ──────────────────────────────────────────────

export function migrateFromFiles() {
  // Discover existing projects from two sources
  const projectsFromSessions = new Set();
  try {
    const rows = db.default.prepare('SELECT DISTINCT project FROM sessions WHERE project IS NOT NULL').all();
    for (const r of rows) projectsFromSessions.add(r.project);
  } catch { /* empty db */ }

  const projectsFromFiles = new Set();
  try {
    const files = readdirSync(PULSE_DIR).filter(f => f.endsWith('.json'));
    for (const f of files) projectsFromFiles.add(f.replace('.json', ''));
  } catch { /* no pulse dir */ }

  const allProjects = new Set([...projectsFromSessions, ...projectsFromFiles]);

  for (const project of allProjects) {
    const pulse = getOrCreateMainPulse(project);
    if (!pulse) continue;

    // Migrate user notes from JSON file
    const safe = sanitizeProject(project);
    const filePath = join(PULSE_DIR, `${safe}.json`);
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      if (data.userNotes && data.userNotes.trim()) {
        // Only migrate if no user_note entries exist yet for this pulse
        const existingCount = db.getPulseEntryCount(pulse.id);
        if (existingCount === 0) {
          db.insertPulseEntry({
            pulse_id: pulse.id,
            session_id: null,
            entry_type: 'user_note',
            content: data.userNotes,
          });
        }
      }
    } catch { /* file doesn't exist or invalid */ }

    // Auto-subscribe active sessions with pulse_enabled=1
    try {
      const sessions = db.default.prepare(
        'SELECT session_id FROM sessions WHERE project = ? AND pulse_enabled = 1 AND status != ?'
      ).all(project, 'stopped');
      for (const s of sessions) {
        db.addPulseMember(pulse.id, s.session_id);
      }
    } catch { /* ignore */ }
  }
}

// ─���───────────────────────���────────────────────
// Assemble pulse content from entries
// ──────────────────────────────────────────────

export function assemblePulseContent(pulseId, { charBudget = 6000 } = {}) {
  const pulse = db.getPulse(pulseId);
  if (!pulse) return '';

  const budget = Number.isFinite(charBudget) ? Math.max(0, Math.floor(charBudget)) : 6000;
  if (budget === 0) return '';
  // Bound the read and start at the newest entry. Reading every historical row
  // before slicing from the oldest end made recent context disappear.
  const entries = db.default.prepare(
    `SELECT pe.*, s.label AS session_label
       FROM pulse_entries pe
       LEFT JOIN sessions s ON pe.session_id = s.session_id
      WHERE pe.pulse_id = ?
      ORDER BY pe.created_at DESC, pe.id DESC
      LIMIT 200`
  ).all(pulseId);
  const latestNote = db.default.prepare(
    `SELECT pe.*, s.label AS session_label
       FROM pulse_entries pe
       LEFT JOIN sessions s ON pe.session_id = s.session_id
      WHERE pe.pulse_id = ? AND pe.entry_type = 'user_note'
      ORDER BY pe.created_at DESC, pe.id DESC
      LIMIT 1`
  ).get(pulseId);
  if (latestNote && !entries.some(entry => entry.id === latestNote.id)) entries.push(latestNote);
  entries.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || b.id - a.id);
  if (entries.length === 0) return '';

  const render = e => {
    const sourceLabel = e.session_label
      || (e.session_id ? e.session_id.slice(0, 8) : (e.entry_type === 'user_note' ? 'User' : 'System'));
    const label = String(sourceLabel).replace(/[\r\n]+/g, ' ').slice(0, 200);
    const rawDate = typeof e.created_at === 'string' ? e.created_at : 'unknown date';
    const date = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(rawDate)
      ? `${rawDate.replace(' ', 'T')}Z`
      : rawDate;
    const content = String(e.content ?? '').replace(/\r?\n/g, '\n  ');
    const header = `[${date}] [${e.entry_type}] [source: ${label}] `;
    return { entry: e, header, content, text: `${header}${content}\n` };
  };
  const truncate = (rendered, available) => {
    if (available <= 0) return '';
    const marker = '\n[truncated: newest pulse entry exceeded the context budget]\n';
    const compact = `${rendered.header}[truncated]\n`;
    if (rendered.header.length + marker.length > available) {
      return compact.length <= available ? compact : '[truncated]'.slice(0, available);
    }
    const room = available - rendered.header.length - marker.length;
    return `${rendered.header}${rendered.content.slice(0, room)}${marker}`;
  };
  const selectNewest = (sourceEntries, available) => {
    if (sourceEntries.length === 0 || available <= 0) return [];
    const rendered = sourceEntries.map(render);
    if (rendered[0].text.length > available) {
      return [{ entry: rendered[0].entry, text: truncate(rendered[0], available) }];
    }
    const selected = [];
    let used = 0;
    for (const item of rendered) {
      if (used + item.text.length > available) break;
      selected.push({ entry: item.entry, text: item.text });
      used += item.text.length;
    }
    return selected;
  };

  let selected;
  if (!latestNote || entries[0].id === latestNote.id) {
    selected = selectNewest(entries, budget);
  } else {
    // Preserve a bounded share for the latest actual user note even after more
    // than 200 noisy file/status rows. The remaining share still selects the
    // newest contiguous agent entries.
    const note = render(latestNote);
    const noteBudget = Math.min(budget, 1_500, Math.max(120, Math.floor(budget / 3)));
    const noteText = note.text.length <= noteBudget ? note.text : truncate(note, noteBudget);
    selected = [
      { entry: latestNote, text: noteText },
      ...selectNewest(entries.filter(entry => entry.id !== latestNote.id), budget - noteText.length),
    ];
  }
  selected.sort((a, b) => String(a.entry.created_at || '').localeCompare(String(b.entry.created_at || '')) || a.entry.id - b.entry.id);
  return selected.map(item => item.text).join('');
}

function boundedContextBlock(value, budget, marker = '[context block truncated to fit]') {
  const text = String(value || '').trim();
  if (text.length <= budget) return text;
  const suffix = `\n${marker}`;
  if (suffix.length >= budget) return suffix.slice(0, budget);
  return text.slice(0, budget - suffix.length) + suffix;
}

function joinContextBlocks(blocks, budget = 12_000) {
  let result = '';
  for (const raw of blocks) {
    const block = String(raw || '').trim();
    if (!block) continue;
    const separator = result ? '\n\n' : '';
    if (result.length + separator.length + block.length <= budget) {
      result += separator + block;
      continue;
    }
    const marker = `${separator}[additional context omitted to preserve the ${budget}-character bound]`;
    if (result.length + marker.length <= budget) result += marker;
    break;
  }
  return result;
}

function checkpointContext(project) {
  if (!project) return '';
  const checkpoint = readStoredProjectCheckpoint(db.default, project);
  return buildProjectCheckpointContext(checkpoint, { charBudget: 3_000 });
}

/**
 * Assemble pulse context for a project (used at launch time).
 * Includes main pulse + live status headers.
 */
export function assembleProjectPulseContext(project) {
  if (!project) return '';

  const mainPulse = getOrCreateMainPulse(project);
  if (!mainPulse) return '';

  // Live status header: active agents + file conflicts
  const activeSessions = db.getSessionsByProject(project).filter(s => s.status !== 'stopped');
  const conflicts = db.getActiveFileConflicts(project);

  let header = '';
  if (activeSessions.length > 0) {
    header += 'Active agents:\n';
    for (const s of activeSessions) {
      const label = s.label || s.session_id.slice(0, 8);
      header += `- ${label}${s.last_tool ? ` (last: ${s.last_tool})` : ''}\n`;
    }
    header += '\n';
  }
  if (conflicts.length > 0) {
    header += 'File conflicts:\n';
    for (const c of conflicts) {
      header += `- ${c.file_path} edited by: ${c.session_ids}\n`;
    }
    header += '\n';
  }
  header = boundedContextBlock(header, 1_800, '[live project state truncated to fit]');

  // Main pulse entries
  const mainContent = assemblePulseContent(mainPulse.id, { charBudget: 6000 });

  // Topic pulses for the project
  const allPulses = db.getPulsesByProject(project);
  const topicPulses = allPulses.filter(p => !p.is_main);
  const topicContent = [];
  for (const tp of topicPulses) {
    const content = assemblePulseContent(tp.id, { charBudget: 3000 });
    if (content.trim()) {
      topicContent.push(`--- ${tp.name} ---\n${content}`);
    }
  }

  return joinContextBlocks([
    checkpointContext(project),
    header,
    mainContent,
    ...topicContent,
  ]);
}

/**
 * Assemble pulse context for a specific session's subscribed pulses.
 * Used for mid-session refresh (sync-pulse).
 */
export function assembleSessionPulseContext(sessionId) {
  const pulses = db.getSessionPulses(sessionId);
  let session = db.getSession(sessionId);
  if (session?.parent_session_id) session = db.getSession(session.parent_session_id) || session;
  const blocks = [checkpointContext(session?.project)];

  for (const p of pulses) {
    const budget = p.is_main ? 6000 : 3000;
    const content = assemblePulseContent(p.id, { charBudget: budget });
    if (content.trim()) {
      blocks.push(`--- ${p.name} ---\n${content}`);
    }
  }
  return joinContextBlocks(blocks);
}

// ──────────────────────────────────────────────
// Backward compatibility wrappers
// ───────────────────���──────────────────────────

export function getUserNotes(project) {
  const mainPulse = getOrCreateMainPulse(project);
  if (!mainPulse) return '';
  // Query the entry type itself: a newer status/file entry must not hide the
  // latest user-authored note.
  const note = db.default.prepare(
    `SELECT content FROM pulse_entries
      WHERE pulse_id = ? AND entry_type = 'user_note'
      ORDER BY created_at DESC, id DESC LIMIT 1`
  ).get(mainPulse.id);
  return note?.content || '';
}

export function setUserNotes(project, notes) {
  const mainPulse = getOrCreateMainPulse(project);
  if (!mainPulse) return;
  db.deleteUserNotesByPulse(mainPulse.id);
  if (notes && notes.trim()) {
    db.insertPulseEntry({
      pulse_id: mainPulse.id,
      session_id: null,
      entry_type: 'user_note',
      content: notes,
    });
  }
}

export function generatePulse(project) {
  const activeSessions = db.getSessionsByProject(project).filter(s => s.status !== 'stopped');
  const recentFiles = db.getRecentFileEditsByProject(project, 30);
  const conflicts = db.getActiveFileConflicts(project);
  const userNotes = getUserNotes(project);

  let md = `# Project Pulse: ${project}\nUpdated: ${new Date().toISOString()}\n\n`;

  md += `## Active Agents\n`;
  if (activeSessions.length === 0) {
    md += `No active sessions.\n\n`;
  } else {
    for (const s of activeSessions) {
      const label = s.label || s.session_id.slice(0, 8);
      const lastTool = s.last_tool ? `Last: ${s.last_tool}` : '';
      md += `- **${label}**: ${lastTool}\n`;
    }
    md += '\n';
  }

  // Show recent pulse entries instead of raw file edits
  const mainPulse = getOrCreateMainPulse(project);
  if (mainPulse) {
    const recentEntries = db.getPulseEntries(mainPulse.id, { limit: 10 });
    if (recentEntries.length > 0) {
      md += `## Recent Knowledge\n`;
      for (const e of recentEntries.reverse()) {
        const label = e.session_label || 'System';
        md += `- [${e.entry_type}] ${label}: ${e.content.slice(0, 120)}\n`;
      }
      md += '\n';
    }
  }

  if (recentFiles.length > 0) {
    md += `## Recent File Changes\n`;
    for (const f of recentFiles.slice(0, 15)) {
      const sessionLabel = activeSessions.find(s => s.session_id === f.session_id)?.label || f.session_id.slice(0, 8);
      md += `- ${f.file_path} — ${sessionLabel}\n`;
    }
    md += '\n';
  }

  if (conflicts.length > 0) {
    md += `## Conflicts\n`;
    for (const c of conflicts) {
      md += `- ${c.file_path} is being edited by: ${c.session_ids}\n`;
    }
    md += '\n';
  }

  md += `## Notes\n${userNotes || '(No notes yet — add big-picture context, priorities, or warnings here.)'}\n`;

  return { markdown: md, userNotes };
}

export function getPulseForPrompt(project) {
  return assembleProjectPulseContext(project).slice(0, 3000);
}
