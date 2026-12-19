import Database from 'better-sqlite3';
import config from './config.js';

const db = new Database(config.dbPath);

// Performance pragmas
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// ──────────────────────────────────────────────
// Schema — runs on every startup (IF NOT EXISTS)
// ──────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    session_id    TEXT PRIMARY KEY,
    cwd           TEXT,
    model         TEXT,
    transcript    TEXT,
    tmux_target   TEXT,
    status        TEXT DEFAULT 'active',
    label         TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  );`);

// Safe migration — ALTER TABLE is ignored if the column already exists
try { db.exec(`ALTER TABLE sessions ADD COLUMN project TEXT`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE sessions ADD COLUMN auto_approve INTEGER DEFAULT 1`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE sessions ADD COLUMN pending_tool TEXT`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE sessions ADD COLUMN pending_tool_input TEXT`); } catch { /* already exists */ }
try { db.exec(`ALTER TABLE sessions ADD COLUMN snapshot_hash TEXT`); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN pulse_enabled INTEGER DEFAULT 1"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cli_type TEXT DEFAULT 'claude'"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT DEFAULT NULL"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN last_idle_signal TEXT DEFAULT NULL"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN total_input_tokens INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN total_output_tokens INTEGER DEFAULT 0"); } catch { /* already exists */ }
// Cost accounting: disjoint token buckets + priced dollar cost per session.
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_uncached_input INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_cache_read INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_cache_write INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_output INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_usd REAL DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_priced INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_model TEXT"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_updated_at TEXT"); } catch { /* already exists */ }
// Incremental accounting: how many transcript bytes are already summed into the
// buckets above, and the file size at that point (append-only, so unchanged
// size means nothing new to read).
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_src_offset INTEGER DEFAULT 0"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_src_size INTEGER DEFAULT 0"); } catch { /* already exists */ }
// The Claude message.id counted last, so a response whose content-block lines
// straddle two incremental reads is still counted once.
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_src_last_id TEXT"); } catch { /* already exists */ }
// Token buckets per model, as JSON: a session that switches models must be
// billed per model, and the by-model view aggregates these.
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_by_model TEXT"); } catch { /* already exists */ }
// 1-hour-TTL cache writes, billed at 2x base input (5-minute writes at 1.25x).
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_cache_write_1h INTEGER DEFAULT 0"); } catch { /* already exists */ }
// 'ledger' when the figure is Claude Code's own cost-state line, else 'computed'.
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_source TEXT"); } catch { /* already exists */ }
// Per-file read state for the session's subagent transcripts (JSON), and their
// combined size, so growth in a subagent file is noticed like the parent's.
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_sub_state TEXT"); } catch { /* already exists */ }
try { db.exec("ALTER TABLE sessions ADD COLUMN cost_sub_size INTEGER DEFAULT 0"); } catch { /* already exists */ }
// Codex auto-compact: send /compact when context reaches this percent (NULL = use the global default, 0 = off).
try { db.exec("ALTER TABLE sessions ADD COLUMN compact_threshold INTEGER DEFAULT NULL"); } catch { /* already exists */ }
// The session this row continues. A resumed CLI reports SessionStart as a new
// session, so without this the dead session and its continuation are two
// unrelated cards on the dashboard.
try { db.exec("ALTER TABLE sessions ADD COLUMN resumed_from TEXT DEFAULT NULL"); } catch { /* already exists */ }
// Per-session opt-in: continue automatically when this Claude session's own
// transcript records that its usage window was exhausted.
try { db.exec("ALTER TABLE sessions ADD COLUMN auto_continue INTEGER DEFAULT 0"); } catch { /* already exists */ }
// OpenCode's conversation lives in an isolated on-disk XDG state directory.
// This path lets a paused or host-interrupted local/cloud session resume its
// own history without guessing among other OpenCode sessions.
try { db.exec("ALTER TABLE sessions ADD COLUMN local_session_dir TEXT DEFAULT NULL"); } catch { /* already exists */ }

db.exec(`

  CREATE TABLE IF NOT EXISTS events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL,
    event         TEXT NOT NULL,
    tool_name     TEXT,
    tool_input    TEXT,
    raw           TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(session_id)
  );

  CREATE TABLE IF NOT EXISTS heartbeats (
    session_id    TEXT PRIMARY KEY,
    tool_name     TEXT,
    last_seen     TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(session_id)
  );

  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
  CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  -- The local llama.cpp service has one slot. Persisting its single owner
  -- makes simultaneous launch/resume requests safe even across server workers.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_one_managed_local_gpu_owner
    ON sessions(cli_type)
    WHERE cli_type='opencode' AND parent_session_id IS NULL
      AND status IN ('starting', 'active', 'pausing');

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint    TEXT PRIMARY KEY,
    p256dh      TEXT NOT NULL,
    auth        TEXT NOT NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS stats (
    key   TEXT PRIMARY KEY,
    value REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS file_edits (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    file_path  TEXT NOT NULL,
    tool_name  TEXT,
    edited_at  TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_file_edits_session ON file_edits(session_id);
  CREATE INDEX IF NOT EXISTS idx_file_edits_path ON file_edits(file_path);
`);

// Durable delayed delivery. A server restart must not lose a message that was
// waiting for a usage window to reset.
db.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_messages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    message       TEXT NOT NULL,
    scheduled_for TEXT NOT NULL,
    kind          TEXT NOT NULL DEFAULT 'manual' CHECK(kind IN ('manual','limit_reset')),
    dedupe_key    TEXT UNIQUE,
    triggered_at  TEXT,
    after_limit_reset INTEGER DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','cancelled')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    sent_at       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages(status, scheduled_for);

  CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  );
  INSERT OR IGNORE INTO app_settings (key, value)
    VALUES ('default_continuation_message', 'Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.');
`);
try { db.exec("ALTER TABLE scheduled_messages ADD COLUMN triggered_at TEXT"); } catch { /* already exists */ }
// One-shot user-authored messages can wait for Claude to report the next
// usage-limit reset before their concrete delivery time is known.
try { db.exec("ALTER TABLE scheduled_messages ADD COLUMN after_limit_reset INTEGER DEFAULT 0"); } catch { /* already exists */ }
// A crash between tmux delivery and the final DB update is ambiguous. Do not
// replay and risk sending the same instruction twice; surface it as failed.
db.prepare(`UPDATE scheduled_messages SET status='failed',
  last_error='Server stopped during delivery; not retried to avoid a duplicate.'
  WHERE status='sending'`).run();

// ── Todos table ─────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS todos (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project     TEXT NOT NULL,
    title       TEXT NOT NULL,
    details     TEXT DEFAULT '',
    status      TEXT DEFAULT 'pending',
    priority    INTEGER DEFAULT 0,
    session_id  TEXT,
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_todos_project ON todos(project);
`);

// ── Pulse tables (shared working memory) ─────────
db.exec(`
  CREATE TABLE IF NOT EXISTS pulses (
    id          TEXT PRIMARY KEY,
    project     TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_main     INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pulses_main ON pulses(project) WHERE is_main = 1;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pulses_name ON pulses(project, name);

  CREATE TABLE IF NOT EXISTS pulse_members (
    pulse_id    TEXT NOT NULL REFERENCES pulses(id) ON DELETE CASCADE,
    session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    PRIMARY KEY (pulse_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pulse_members_session ON pulse_members(session_id);

  CREATE TABLE IF NOT EXISTS pulse_entries (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    pulse_id    TEXT NOT NULL REFERENCES pulses(id) ON DELETE CASCADE,
    session_id  TEXT,
    entry_type  TEXT DEFAULT 'user_note' CHECK(entry_type IN ('briefing','file_change','status','user_note','compaction')),
    content     TEXT NOT NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_pulse_entries_pulse ON pulse_entries(pulse_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_pulse_entries_session ON pulse_entries(session_id);
`);

// ── Team tables (agent team orchestration) ───────
db.exec(`
  CREATE TABLE IF NOT EXISTS team_templates (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    description         TEXT DEFAULT '',
    roles               TEXT NOT NULL,
    coordinator_prompt  TEXT NOT NULL,
    project             TEXT,
    created_at          TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS team_instances (
    id              TEXT PRIMARY KEY,
    template_id     TEXT NOT NULL REFERENCES team_templates(id),
    project         TEXT NOT NULL,
    lead_session_id TEXT REFERENCES sessions(session_id),
    objective       TEXT NOT NULL,
    status          TEXT DEFAULT 'active' CHECK(status IN ('active','completed','failed')),
    summary         TEXT,
    created_at      TEXT DEFAULT (datetime('now')),
    completed_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_team_instances_project ON team_instances(project);
  CREATE INDEX IF NOT EXISTS idx_team_instances_lead ON team_instances(lead_session_id);
`);

// ── FTS5 full-text search on events ─────────────
db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  tool_name,
  tool_input,
  content='events',
  content_rowid='id'
)`);
try { db.exec(`CREATE TRIGGER IF NOT EXISTS events_fts_insert AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid, tool_name, tool_input) VALUES (new.id, new.tool_name, new.tool_input); END`); } catch { /* trigger may already exist */ }
try { db.exec(`CREATE TRIGGER IF NOT EXISTS events_fts_delete AFTER DELETE ON events BEGIN INSERT INTO events_fts(events_fts, rowid, tool_name, tool_input) VALUES ('delete', old.id, old.tool_name, old.tool_input); END`); } catch { /* trigger may already exist */ }

// Backfill FTS index from existing events (only if empty)
const ftsCount = db.prepare('SELECT COUNT(*) as n FROM events_fts').get().n;
if (ftsCount === 0) {
  db.exec(`INSERT INTO events_fts(rowid, tool_name, tool_input)
           SELECT id, tool_name, tool_input FROM events WHERE tool_input IS NOT NULL`);
}

// ──────────────────────────────────────────────
// Prepared statements
// ──────────────────────────────────────────────

const stmts = {
  getLastHookTurnBoundary: db.prepare(`
    SELECT event FROM events
    WHERE session_id = ? AND event IN ('SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd')
    ORDER BY id DESC LIMIT 1
  `),
  upsertSession: db.prepare(`
    INSERT INTO sessions (session_id, cwd, model, transcript, cli_type, status, updated_at)
    VALUES (@session_id, @cwd, @model, @transcript, COALESCE(@cli_type, 'claude'), 'active', datetime('now'))
    ON CONFLICT(session_id) DO UPDATE SET
      cwd = COALESCE(@cwd, cwd),
      model = COALESCE(@model, model),
      transcript = COALESCE(@transcript, transcript),
      cli_type = COALESCE(@cli_type, cli_type),
      status = 'active',
      updated_at = datetime('now')
  `),

  insertEvent: db.prepare(`
    INSERT INTO events (session_id, event, tool_name, tool_input, raw)
    VALUES (@session_id, @event, @tool_name, @tool_input, @raw)
  `),

  upsertHeartbeat: db.prepare(`
    INSERT INTO heartbeats (session_id, tool_name, last_seen)
    VALUES (@session_id, @tool_name, datetime('now'))
    ON CONFLICT(session_id) DO UPDATE SET
      tool_name = @tool_name,
      last_seen = datetime('now')
  `),

  updateStatus: db.prepare(`
    UPDATE sessions SET status = @status, updated_at = datetime('now')
    WHERE session_id = @session_id
  `),

  updateSession: db.prepare(`
    UPDATE sessions SET
      label = COALESCE(@label, label),
      model = COALESCE(@model, model),
      transcript = COALESCE(@transcript, transcript),
      tmux_target = COALESCE(@tmux_target, tmux_target),
      project = COALESCE(@project, project),
      auto_approve = COALESCE(@auto_approve, auto_approve),
      pulse_enabled = COALESCE(@pulse_enabled, pulse_enabled),
      compact_threshold = COALESCE(@compact_threshold, compact_threshold),
      auto_continue = COALESCE(@auto_continue, auto_continue),
      resumed_from = COALESCE(@resumed_from, resumed_from),
      updated_at = datetime('now')
    WHERE session_id = @session_id
  `),

  updateSessionTokens: db.prepare(`
    UPDATE sessions SET total_input_tokens = @input, total_output_tokens = @output WHERE session_id = @session_id
  `),

  updateSessionCost: db.prepare(`
    UPDATE sessions SET
      cost_uncached_input = @uncachedInput,
      cost_cache_read = @cacheRead,
      cost_cache_write = @cacheWrite,
      cost_cache_write_1h = @cacheWrite1h,
      cost_output = @output,
      cost_usd = @costUsd,
      cost_priced = @priced,
      cost_model = @model,
      cost_by_model = @byModel,
      cost_source = @source,
      cost_src_offset = @srcOffset,
      cost_src_size = @srcSize,
      cost_src_last_id = @srcLastId,
      cost_sub_state = @subState,
      cost_sub_size = @subSize,
      cost_updated_at = datetime('now')
    WHERE session_id = @session_id
  `),

  getSession: db.prepare(`
    SELECT s.*, h.tool_name AS last_tool, h.last_seen AS last_heartbeat,
      (SELECT COUNT(*) FROM events WHERE events.session_id = s.session_id) AS tool_count
    FROM sessions s
    LEFT JOIN heartbeats h ON s.session_id = h.session_id
    WHERE s.session_id = @session_id
  `),

  getAllSessions: db.prepare(`
    SELECT s.*, h.tool_name AS last_tool, h.last_seen AS last_heartbeat,
      (SELECT COUNT(*) FROM events WHERE events.session_id = s.session_id) AS tool_count
    FROM sessions s
    LEFT JOIN heartbeats h ON s.session_id = h.session_id
    ORDER BY s.updated_at DESC
  `),

  getSessionEvents: db.prepare(`
    SELECT * FROM events
    WHERE session_id = @session_id
    ORDER BY created_at DESC, id DESC
    LIMIT @limit OFFSET @offset
  `),

  getRecentEvents: db.prepare(`
    SELECT e.*, s.label, s.cwd AS session_cwd
    FROM events e
    LEFT JOIN sessions s ON e.session_id = s.session_id
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT @limit
  `),

  // Insert session only if it doesn't already exist. If it does exist, only
  // set 'active' if the session isn't 'stopped' or 'waiting_permission'.
  // A heartbeat means a tool completed, but it may be a previous tool's heartbeat
  // arriving after a PermissionRequest for the next tool — don't clobber that.
  ensureSession: db.prepare(`
    INSERT INTO sessions (session_id, status, updated_at)
    VALUES (@session_id, 'active', datetime('now'))
    ON CONFLICT(session_id) DO UPDATE SET
      status = CASE
        WHEN sessions.status IN ('stopped', 'waiting_permission') THEN sessions.status
        ELSE 'active'
      END,
      updated_at = datetime('now')
  `),

  // FIXED: added heartbeat join (was missing in original)
  getActiveSessions: db.prepare(`
    SELECT s.*, h.tool_name AS last_tool, h.last_seen AS last_heartbeat
    FROM sessions s
    LEFT JOIN heartbeats h ON s.session_id = h.session_id
    WHERE s.status IN ('active', 'waiting_permission')
  `),

  getActiveLocalSession: db.prepare(`
    SELECT * FROM sessions
    WHERE cli_type='opencode' AND status='active' AND parent_session_id IS NULL
    ORDER BY updated_at DESC LIMIT 1
  `),

  getManagedLocalOwner: db.prepare(`
    SELECT * FROM sessions
    WHERE cli_type='opencode' AND parent_session_id IS NULL
      AND status IN ('starting', 'active', 'pausing')
    ORDER BY updated_at DESC LIMIT 1
  `),

  getManagedLocalOwners: db.prepare(`
    SELECT * FROM sessions
    WHERE cli_type='opencode' AND parent_session_id IS NULL
      AND status IN ('starting', 'active', 'pausing')
    ORDER BY updated_at DESC
  `),

  claimLocalSession: db.prepare(`
    INSERT INTO sessions (
      session_id, cwd, model, transcript, tmux_target, status, label, project,
      auto_approve, cli_type, local_session_dir
    ) VALUES (
      @session_id, @cwd, 'local', NULL, NULL, 'starting', @label, @project,
      0, 'opencode', @local_session_dir
    )
  `),

  claimLocalSessionResume: db.prepare(`
    UPDATE sessions SET status='starting', updated_at=datetime('now')
    WHERE session_id=@session_id AND cli_type='opencode'
      AND status IN ('paused', 'stopped')
  `),

  setLocalSessionDir: db.prepare(`
    UPDATE sessions SET local_session_dir=@local_session_dir, updated_at=datetime('now')
    WHERE session_id=@session_id AND cli_type IN ('opencode', 'opencode-cloud')
  `),

  // A paused local session has no TUI attached: killing it before stopping
  // llama.cpp prevents a stale client from later sending a prompt into a GPU
  // workload the dashboard calls paused. Clear its target in the same durable
  // write so it no longer reserves a future tmux session name.
  pauseLocalSession: db.prepare(`
    UPDATE sessions SET status='paused', tmux_target=NULL, updated_at=datetime('now')
    WHERE session_id=@session_id AND cli_type='opencode' AND status IN ('starting', 'active', 'pausing')
  `),

  beginLocalPause: db.prepare(`
    UPDATE sessions SET status='pausing', updated_at=datetime('now')
    WHERE session_id=@session_id AND cli_type='opencode' AND status='active'
  `),

  // tmux names still claimed by non-stopped sessions — a new session must not
  // reuse one, or the old session's dashboard card would attach to the new
  // session's terminal (and Kill on the old card would kill the new session).
  getReservedTmuxTargets: db.prepare(`
    SELECT DISTINCT tmux_target FROM sessions
    WHERE status != 'stopped' AND tmux_target IS NOT NULL AND tmux_target != ''
  `),

  getLastEventTime: db.prepare(
    `SELECT created_at FROM events WHERE session_id = @session_id AND event = @event ORDER BY id DESC LIMIT 1`
  ),

  insertFileEdit: db.prepare(
    `INSERT INTO file_edits (session_id, file_path, tool_name) VALUES (@session_id, @file_path, @tool_name)`
  ),
  getFilesBySession: db.prepare(
    `SELECT file_path, tool_name, MAX(edited_at) as last_edited
     FROM file_edits WHERE session_id = @session_id
     GROUP BY file_path ORDER BY last_edited DESC LIMIT 20`
  ),
  getActiveFileConflicts: db.prepare(
    `SELECT fe.file_path, GROUP_CONCAT(DISTINCT fe.session_id) as session_ids
     FROM file_edits fe
     JOIN sessions s ON s.session_id = fe.session_id
     WHERE s.status IN ('active', 'waiting_permission')
       AND s.project = @project
       AND fe.edited_at > datetime('now', '-30 minutes')
     GROUP BY fe.file_path
     HAVING COUNT(DISTINCT fe.session_id) > 1`
  ),

  getSessionsByProject: db.prepare(
    `SELECT s.*, h.tool_name as last_tool, h.last_seen as last_heartbeat
     FROM sessions s
     LEFT JOIN heartbeats h ON h.session_id = s.session_id
     WHERE s.project = @project
     ORDER BY s.updated_at DESC`
  ),
  getRecentFileEditsByProject: db.prepare(
    `SELECT fe.file_path, fe.session_id, fe.tool_name, fe.edited_at
     FROM file_edits fe
     JOIN sessions s ON s.session_id = fe.session_id
     WHERE s.project = @project
       AND fe.edited_at > datetime('now', '-' || @minutes || ' minutes')
     ORDER BY fe.edited_at DESC
     LIMIT 30`
  ),

  updateSnapshotHash: db.prepare(
    'UPDATE sessions SET snapshot_hash = @hash WHERE session_id = @session_id'
  ),

  searchSessions: db.prepare(
    `SELECT DISTINCT s.session_id, s.label, s.project, s.cwd, s.status,
         s.created_at, s.updated_at, s.parent_session_id, s.last_idle_signal,
         h.last_seen as last_heartbeat,
         (SELECT COUNT(*) FROM events WHERE session_id = s.session_id) as tool_count
    FROM sessions s
    LEFT JOIN heartbeats h ON h.session_id = s.session_id
    WHERE (@project IS NULL OR s.project = @project)
      AND (@from_date IS NULL OR s.created_at >= @from_date)
      AND (@to_date IS NULL OR s.created_at <= @to_date)
      AND (
        @q IS NULL
        OR s.label LIKE '%' || @q || '%'
        OR s.session_id IN (
          SELECT DISTINCT e.session_id FROM events e
          JOIN events_fts ef ON ef.rowid = e.id
          WHERE events_fts MATCH @q
        )
      )
    ORDER BY s.updated_at DESC
    LIMIT @limit OFFSET @offset`
  ),

  countSearchSessions: db.prepare(
    `SELECT COUNT(DISTINCT s.session_id) as total
    FROM sessions s
    WHERE (@project IS NULL OR s.project = @project)
      AND (@from_date IS NULL OR s.created_at >= @from_date)
      AND (@to_date IS NULL OR s.created_at <= @to_date)
      AND (
        @q IS NULL
        OR s.label LIKE '%' || @q || '%'
        OR s.session_id IN (
          SELECT DISTINCT e.session_id FROM events e
          JOIN events_fts ef ON ef.rowid = e.id
          WHERE events_fts MATCH @q
        )
      )`
  ),

  // ── Todos ──────────────────────────────────────
  getTodosByProject: db.prepare(
    `SELECT * FROM todos WHERE project = @project ORDER BY
     CASE status WHEN 'in_progress' THEN 0 WHEN 'pending' THEN 1 WHEN 'done' THEN 2 END,
     priority ASC, created_at DESC`
  ),
  insertTodo: db.prepare(
    `INSERT INTO todos (project, title, details, priority) VALUES (@project, @title, @details, @priority)`
  ),
  updateTodo: db.prepare(
    `UPDATE todos SET title=COALESCE(@title,title), details=COALESCE(@details,details),
     status=COALESCE(@status,status), priority=COALESCE(@priority,priority),
     updated_at=datetime('now') WHERE id=@id`
  ),
  deleteTodo: db.prepare(`DELETE FROM todos WHERE id = @id`),
  linkTodoSession: db.prepare(
    `UPDATE todos SET session_id=@session_id, status='in_progress', updated_at=datetime('now') WHERE id=@id`
  ),
  getTodoBySessionId: db.prepare(`SELECT * FROM todos WHERE session_id = @session_id`),
  getTodoById: db.prepare(`SELECT * FROM todos WHERE id = @id`),

  // ── Pulses ──────────────────────────────────────
  getPulse: db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM pulse_entries WHERE pulse_id = p.id) AS entry_count FROM pulses p WHERE p.id = @id`),
  getPulsesByProject: db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM pulse_entries WHERE pulse_id = p.id) AS entry_count FROM pulses p WHERE p.project = @project ORDER BY p.is_main DESC, p.name ASC`),
  getMainPulse: db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM pulse_entries WHERE pulse_id = p.id) AS entry_count FROM pulses p WHERE p.project = @project AND p.is_main = 1`),
  insertPulse: db.prepare(`INSERT INTO pulses (id, project, name, description, is_main) VALUES (@id, @project, @name, @description, @is_main)`),
  insertPulseIgnore: db.prepare(`INSERT OR IGNORE INTO pulses (id, project, name, description, is_main) VALUES (@id, @project, @name, @description, @is_main)`),
  updatePulse: db.prepare(`UPDATE pulses SET name = COALESCE(@name, name), description = COALESCE(@description, description), updated_at = datetime('now') WHERE id = @id`),
  deletePulse: db.prepare(`DELETE FROM pulses WHERE id = @id AND is_main = 0`),

  // ── Pulse entries ───────────────────────────────
  getPulseEntries: db.prepare(
    `SELECT pe.*, s.label AS session_label FROM pulse_entries pe LEFT JOIN sessions s ON pe.session_id = s.session_id
     WHERE pe.pulse_id = @pulse_id AND (@before IS NULL OR pe.created_at < @before)
     ORDER BY pe.created_at DESC LIMIT @limit`
  ),
  getPulseEntriesAsc: db.prepare(
    `SELECT pe.*, s.label AS session_label FROM pulse_entries pe LEFT JOIN sessions s ON pe.session_id = s.session_id
     WHERE pe.pulse_id = @pulse_id ORDER BY pe.created_at ASC`
  ),
  insertPulseEntry: db.prepare(
    `INSERT INTO pulse_entries (pulse_id, session_id, entry_type, content) VALUES (@pulse_id, @session_id, @entry_type, @content)`
  ),
  deletePulseEntry: db.prepare(`DELETE FROM pulse_entries WHERE id = @id`),
  deletePulseEntriesByIds: db.prepare(`DELETE FROM pulse_entries WHERE id IN (SELECT value FROM json_each(@ids))`),
  deleteUserNotesByPulse: db.prepare(`DELETE FROM pulse_entries WHERE pulse_id = @pulse_id AND entry_type = 'user_note'`),
  getPulseEntryCount: db.prepare(`SELECT COUNT(*) AS n FROM pulse_entries WHERE pulse_id = @pulse_id`),
  getOldestUncompactedEntry: db.prepare(
    `SELECT MIN(created_at) AS oldest FROM pulse_entries WHERE pulse_id = @pulse_id AND entry_type != 'compaction'`
  ),

  // ── Pulse members ──────────────────────────────
  getPulseMembers: db.prepare(
    `SELECT pm.session_id, s.label, s.status FROM pulse_members pm LEFT JOIN sessions s ON pm.session_id = s.session_id WHERE pm.pulse_id = @pulse_id`
  ),
  getSessionPulses: db.prepare(
    `SELECT p.*, (SELECT COUNT(*) FROM pulse_entries WHERE pulse_id = p.id) AS entry_count
     FROM pulses p JOIN pulse_members pm ON p.id = pm.pulse_id WHERE pm.session_id = @session_id`
  ),
  getAllPulseMemberships: db.prepare(
    `SELECT pm.session_id, pm.pulse_id, p.name AS pulse_name, p.is_main FROM pulse_members pm JOIN pulses p ON pm.pulse_id = p.id`
  ),
  addPulseMember: db.prepare(`INSERT OR IGNORE INTO pulse_members (pulse_id, session_id) VALUES (@pulse_id, @session_id)`),
  removePulseMember: db.prepare(`DELETE FROM pulse_members WHERE pulse_id = @pulse_id AND session_id = @session_id`),
  removePulseMembersBySession: db.prepare(`DELETE FROM pulse_members WHERE session_id = @session_id`),

  // ── Session columns for subagent/idle ──────────
  setParentSession: db.prepare(`UPDATE sessions SET parent_session_id = @parent_id, updated_at = datetime('now') WHERE session_id = @id`),
  // Subagents of one session, oldest first — the order they were spawned in.
  getSubagentsBySession: db.prepare(
    `SELECT session_id, parent_session_id, status, model, created_at, updated_at
     FROM sessions WHERE parent_session_id = @parent_id ORDER BY created_at ASC`
  ),
  setLastIdleSignal: db.prepare(`UPDATE sessions SET last_idle_signal = @ts, updated_at = datetime('now') WHERE session_id = @id`),

  // ── Team templates ─────────────────────────────
  getTeamTemplates: db.prepare(`SELECT * FROM team_templates ORDER BY name ASC`),
  getTeamTemplate: db.prepare(`SELECT * FROM team_templates WHERE id = @id`),
  insertTeamTemplate: db.prepare(
    `INSERT INTO team_templates (id, name, description, roles, coordinator_prompt, project) VALUES (@id, @name, @description, @roles, @coordinator_prompt, @project)`
  ),
  insertTeamTemplateIgnore: db.prepare(
    `INSERT OR IGNORE INTO team_templates (id, name, description, roles, coordinator_prompt, project) VALUES (@id, @name, @description, @roles, @coordinator_prompt, @project)`
  ),
  updateTeamTemplate: db.prepare(
    `UPDATE team_templates SET name=COALESCE(@name,name), description=COALESCE(@description,description),
     roles=COALESCE(@roles,roles), coordinator_prompt=COALESCE(@coordinator_prompt,coordinator_prompt),
     project=COALESCE(@project,project), updated_at=datetime('now') WHERE id=@id`
  ),
  deleteTeamTemplate: db.prepare(`DELETE FROM team_templates WHERE id = @id`),
  getTeamInstancesByTemplate: db.prepare(`SELECT COUNT(*) AS n FROM team_instances WHERE template_id = @template_id`),

  // ── Team instances ─────────────────────────────
  getTeamInstances: db.prepare(
    `SELECT * FROM team_instances WHERE (@project IS NULL OR project = @project) ORDER BY created_at DESC`
  ),
  getTeamInstance: db.prepare(`SELECT * FROM team_instances WHERE id = @id`),
  getTeamInstanceByLead: db.prepare(`SELECT * FROM team_instances WHERE lead_session_id = @lead_session_id AND status = 'active'`),
  insertTeamInstance: db.prepare(
    `INSERT INTO team_instances (id, template_id, project, lead_session_id, objective) VALUES (@id, @template_id, @project, @lead_session_id, @objective)`
  ),
  updateTeamInstance: db.prepare(
    `UPDATE team_instances SET lead_session_id=COALESCE(@lead_session_id, lead_session_id),
     status=COALESCE(@status, status), summary=COALESCE(@summary, summary),
     completed_at=COALESCE(@completed_at, completed_at) WHERE id=@id`
  ),
  clearTeamLeadRef: db.prepare(
    `UPDATE team_instances SET lead_session_id = NULL WHERE lead_session_id IN (SELECT session_id FROM sessions WHERE status = 'stopped' AND updated_at < datetime('now', @offset))`
  ),
};

// ──────────────────────────────────────────────
// Public API
// ──────────────────────────────────────────────

export function upsertSession({ session_id, cwd, model, transcript, cli_type }) {
  return stmts.upsertSession.run({
    session_id,
    cwd: cwd || null,
    model: model || null,
    transcript: transcript || null,
    cli_type: cli_type || null,
  });
}

export function insertEvent({ session_id, event, tool_name, tool_input, raw }) {
  return stmts.insertEvent.run({
    session_id,
    event,
    tool_name: tool_name || null,
    tool_input: tool_input ? (typeof tool_input === 'string' ? tool_input : JSON.stringify(tool_input)) : null,
    raw: raw || null,
  });
}

export function upsertHeartbeat({ session_id, tool_name }) {
  return stmts.upsertHeartbeat.run({ session_id, tool_name: tool_name || null });
}

export function updateStatus(session_id, status) {
  return stmts.updateStatus.run({ session_id, status });
}

export function updateSessionTokens(session_id, inputTokens, outputTokens) {
  return stmts.updateSessionTokens.run({ session_id, input: inputTokens, output: outputTokens });
}

export function updateSessionCost(session_id, { uncachedInput, cacheRead, cacheWrite, cacheWrite1h, output, costUsd, priced, model, byModel, source, srcOffset, srcSize, srcLastId, subState, subSize }) {
  return stmts.updateSessionCost.run({
    session_id,
    uncachedInput: Math.round(uncachedInput || 0),
    cacheRead: Math.round(cacheRead || 0),
    cacheWrite: Math.round(cacheWrite || 0),
    cacheWrite1h: Math.round(cacheWrite1h || 0),
    output: Math.round(output || 0),
    costUsd: costUsd || 0,
    priced: priced ? 1 : 0,
    model: model || null,
    byModel: byModel ? JSON.stringify(byModel) : null,
    source: source || null,
    srcOffset: Math.round(srcOffset || 0),
    srcSize: Math.round(srcSize || 0),
    srcLastId: srcLastId || null,
    subState: subState ? JSON.stringify(subState) : null,
    subSize: Math.round(subSize || 0),
  });
}

// Sessions that could have usage to (re)compute: an own transcript path (not a
// subagent, whose tokens are part of the parent transcript).
export function getSessionsWithTranscript() {
  return db.prepare(`SELECT session_id, transcript, cli_type, model, status, cost_updated_at, cost_src_size, updated_at
                     FROM sessions WHERE transcript IS NOT NULL AND transcript != '' AND parent_session_id IS NULL`).all();
}

// Sessions with a transcript whose cost has never been computed — used to
// price newcomers on demand so the aggregate view is correct immediately.
export function getUnpricedSessionsWithTranscript() {
  return db.prepare(`SELECT session_id, transcript, cli_type, model, status
                     FROM sessions WHERE transcript IS NOT NULL AND transcript != '' AND parent_session_id IS NULL AND cost_updated_at IS NULL`).all();
}

// Cost/token aggregates for the usage view. `sinceIso` bounds by created_at
// (a session's tokens are attributed to the day it started). parent_session_id
// rows (subagents) are excluded — their tokens are part of the parent transcript.
export function getUsageByDay(sinceIso) {
  return db.prepare(`
    SELECT date(created_at) AS day,
           COUNT(*) AS sessions,
           COALESCE(SUM(cost_usd),0) AS costUsd,
           COALESCE(SUM(cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output),0) AS tokens,
           SUM(CASE WHEN cost_priced = 0 AND (cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output) > 0 THEN 1 ELSE 0 END) AS unpriced
    FROM sessions
    WHERE parent_session_id IS NULL AND created_at >= @since
    GROUP BY day ORDER BY day DESC
  `).all({ since: sinceIso });
}

// Force every session to be costed again on the next read. Reconstructed rows
// pick up new rates; ledger rows are re-read too, which is cheap (a tail read)
// and lets a change in how they are interpreted reach rows already stored.
export function clearCostTimestamps() {
  return db.prepare("UPDATE sessions SET cost_updated_at = NULL").run();
}

// Rows carrying the per-model breakdown, for the by-model view. Aggregating in
// JS rather than SQL because one session can hold several models (cost_by_model
// is JSON), so a GROUP BY on a single cost_model column would misattribute it.
export function getUsageRowsForModels(sinceIso) {
  return db.prepare(`
    SELECT cli_type, cost_model, model, cost_usd AS costUsd, cost_priced AS priced, cost_by_model AS byModel,
           cost_uncached_input AS uncachedInput, cost_cache_read AS cacheRead,
           cost_cache_write AS cacheWrite, cost_cache_write_1h AS cacheWrite1h, cost_output AS output
    FROM sessions
    WHERE parent_session_id IS NULL AND created_at >= @since
      AND (cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output) > 0
  `).all({ since: sinceIso });
}

export function getUsageTotals(sinceIso) {
  return db.prepare(`
    SELECT COALESCE(SUM(cost_usd),0) AS costUsd,
           COALESCE(SUM(cost_uncached_input),0) AS uncachedInput,
           COALESCE(SUM(cost_cache_read),0) AS cacheRead,
           COALESCE(SUM(cost_cache_write),0) AS cacheWrite,
           COALESCE(SUM(cost_cache_write_1h),0) AS cacheWrite1h,
           COALESCE(SUM(cost_output),0) AS output,
           SUM(CASE WHEN cost_priced = 0 AND (cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output) > 0 THEN 1 ELSE 0 END) AS unpricedSessions
    FROM sessions
    WHERE parent_session_id IS NULL AND created_at >= @since
  `).get({ since: sinceIso });
}

export function getTopSessionsByCost(sinceIso, limit = 15) {
  return db.prepare(`
    SELECT session_id, label, project, cli_type, cost_model AS model, status, created_at,
           cost_usd AS costUsd, cost_priced AS priced,
           (cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output) AS tokens
    FROM sessions
    WHERE parent_session_id IS NULL AND created_at >= @since
      AND (cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output) > 0
    ORDER BY cost_usd DESC, tokens DESC LIMIT @limit
  `).all({ since: sinceIso, limit });
}

export function updateSession(session_id, { label, model, transcript, tmux_target, project, auto_approve, pulse_enabled, compact_threshold, auto_continue, resumed_from }) {
  return stmts.updateSession.run({
    session_id,
    label: label ?? null,
    model: model ?? null,
    transcript: transcript ?? null,
    tmux_target: tmux_target ?? null,
    project: project ?? null,
    auto_approve: auto_approve ?? null,
    pulse_enabled: pulse_enabled ?? null,
    compact_threshold: compact_threshold ?? null,
    auto_continue: auto_continue ?? null,
    resumed_from: resumed_from ?? null,
  });
}
export function setLocalSessionDir(session_id, local_session_dir) {
  return stmts.setLocalSessionDir.run({ session_id, local_session_dir });
}
export function getActiveLocalSession() { return stmts.getActiveLocalSession.get(); }
export function getManagedLocalOwner() { return stmts.getManagedLocalOwner.get(); }
export function getManagedLocalOwners() { return stmts.getManagedLocalOwners.all(); }
export function claimLocalSession(session) { return stmts.claimLocalSession.run(session); }
export function claimLocalSessionResume(session_id) { return stmts.claimLocalSessionResume.run({ session_id }); }
export function pauseLocalSession(session_id) { return stmts.pauseLocalSession.run({ session_id }); }
export function beginLocalPause(session_id) { return stmts.beginLocalPause.run({ session_id }); }

// ── Scheduled messages and app preferences ──────

const scheduledStmts = {
  insert: db.prepare(`
    INSERT INTO scheduled_messages (session_id, message, scheduled_for, kind, dedupe_key, triggered_at, after_limit_reset)
    VALUES (@session_id, @message, @scheduled_for, @kind, @dedupe_key, @triggered_at, @after_limit_reset)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      message=excluded.message, scheduled_for=excluded.scheduled_for,
      triggered_at=excluded.triggered_at
    WHERE scheduled_messages.status='pending' AND excluded.kind='limit_reset'
  `),
  get: db.prepare(`SELECT * FROM scheduled_messages WHERE id=@id`),
  list: db.prepare(`
    SELECT * FROM scheduled_messages WHERE session_id=@session_id
    ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'sending' THEN 1 ELSE 2 END,
             scheduled_for ASC, id DESC LIMIT 50
  `),
  due: db.prepare(`
    SELECT * FROM scheduled_messages
    WHERE status='pending' AND datetime(scheduled_for) <= datetime(@now)
    ORDER BY scheduled_for ASC, id ASC LIMIT @limit
  `),
  awaitingLimitReset: db.prepare(`
    SELECT sm.* FROM scheduled_messages sm
    JOIN sessions s ON s.session_id=sm.session_id
    WHERE sm.status='pending' AND sm.after_limit_reset=1 AND sm.triggered_at IS NULL
      AND s.cli_type='claude' AND s.status!='stopped'
      AND s.transcript IS NOT NULL AND s.transcript!=''
    ORDER BY sm.id ASC
  `),
  bindLimitReset: db.prepare(`
    UPDATE scheduled_messages
    SET scheduled_for=@scheduled_for, triggered_at=@triggered_at
    WHERE id=@id AND status='pending' AND after_limit_reset=1 AND triggered_at IS NULL
  `),
  claim: db.prepare(`
    UPDATE scheduled_messages SET status='sending', attempts=attempts+1
    WHERE id=@id AND status='pending'
  `),
  sent: db.prepare(`
    UPDATE scheduled_messages SET status='sent', sent_at=datetime('now'), last_error=NULL
    WHERE id=@id AND status='sending'
  `),
  failed: db.prepare(`
    UPDATE scheduled_messages SET status='failed', last_error=@error
    WHERE id=@id AND status='sending'
  `),
  cancel: db.prepare(`
    UPDATE scheduled_messages SET status='cancelled'
    WHERE id=@id AND session_id=@session_id AND status='pending'
  `),
  cancelAuto: db.prepare(`
    UPDATE scheduled_messages SET status='cancelled'
    WHERE session_id=@session_id AND kind='limit_reset' AND status='pending'
  `),
  cancelOtherAuto: db.prepare(`
    UPDATE scheduled_messages SET status='cancelled'
    WHERE session_id=@session_id AND kind='limit_reset' AND status='pending' AND id!=@keep_id
  `),
  autoSessions: db.prepare(`
    SELECT * FROM sessions
    WHERE auto_continue=1 AND cli_type='claude' AND status!='stopped'
      AND transcript IS NOT NULL AND transcript!=''
  `),
  updatePendingAutoText: db.prepare(`
    UPDATE scheduled_messages SET message=@message
    WHERE kind='limit_reset' AND status='pending'
  `),
  refreshPendingAuto: db.prepare(`
    UPDATE scheduled_messages
    SET message=@message, scheduled_for=@scheduled_for, triggered_at=@triggered_at
    WHERE dedupe_key=@dedupe_key AND kind='limit_reset' AND status='pending'
  `),
  releaseCancelledAutoDedupeKeys: db.prepare(`
    UPDATE scheduled_messages SET dedupe_key=NULL
    WHERE session_id=@session_id AND kind='limit_reset' AND status='cancelled'
      AND dedupe_key IS NOT NULL
  `),
};

export function createScheduledMessage({ session_id, message, scheduled_for, kind = 'manual', dedupe_key = null, triggered_at = null, after_limit_reset = 0 }) {
  const result = scheduledStmts.insert.run({ session_id, message, scheduled_for, kind, dedupe_key, triggered_at, after_limit_reset });
  if (dedupe_key) return db.prepare('SELECT * FROM scheduled_messages WHERE dedupe_key=?').get(dedupe_key);
  return result.changes ? scheduledStmts.get.get({ id: Number(result.lastInsertRowid) }) : null;
}
export function getScheduledMessage(id) { return scheduledStmts.get.get({ id }); }
export function getScheduledMessages(session_id) { return scheduledStmts.list.all({ session_id }); }
export function getDueScheduledMessages(now, limit = 20) { return scheduledStmts.due.all({ now, limit }); }
export function getAwaitingLimitResetMessages() { return scheduledStmts.awaitingLimitReset.all(); }
export function bindScheduledMessageToLimitReset(id, scheduled_for, triggered_at) {
  return scheduledStmts.bindLimitReset.run({ id, scheduled_for, triggered_at });
}
export function claimScheduledMessage(id) { return scheduledStmts.claim.run({ id }).changes === 1; }
export function markScheduledMessageSent(id) { return scheduledStmts.sent.run({ id }); }
export function markScheduledMessageFailed(id, error) { return scheduledStmts.failed.run({ id, error: String(error || 'delivery failed').slice(0, 500) }); }
export function cancelScheduledMessage(session_id, id) { return scheduledStmts.cancel.run({ session_id, id }); }
export function cancelAutoScheduledMessages(session_id) { return scheduledStmts.cancelAuto.run({ session_id }); }
export function cancelOtherAutoScheduledMessages(session_id, keep_id) { return scheduledStmts.cancelOtherAuto.run({ session_id, keep_id }); }
export function getAutoContinueSessions() { return scheduledStmts.autoSessions.all(); }
export function updatePendingAutoMessageText(message) { return scheduledStmts.updatePendingAutoText.run({ message }); }
export function refreshPendingAutoScheduledMessage({ dedupe_key, message, scheduled_for, triggered_at }) {
  return scheduledStmts.refreshPendingAuto.run({ dedupe_key, message, scheduled_for, triggered_at });
}
export function releaseCancelledAutoDedupeKeys(session_id) {
  return scheduledStmts.releaseCancelledAutoDedupeKeys.run({ session_id });
}

const settingsStmts = {
  get: db.prepare('SELECT value FROM app_settings WHERE key=@key'),
  set: db.prepare(`
    INSERT INTO app_settings (key, value) VALUES (@key, @value)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')
  `),
};
export function getSetting(key) { return settingsStmts.get.get({ key })?.value ?? null; }
export function setSetting(key, value) { return settingsStmts.set.run({ key, value }); }

export function getSession(session_id) {
  return stmts.getSession.get({ session_id });
}

export function getAllSessions() {
  return stmts.getAllSessions.all();
}

export function getSubagentsBySession(parentId) {
  return stmts.getSubagentsBySession.all({ parent_id: parentId });
}

// When this session last reached the given event, as an ISO-ish UTC string, or
// null. Used to measure how long the turn that just ended had been running.
export function getLastEventTime(session_id, event) {
  const row = stmts.getLastEventTime.get({ session_id, event });
  return row ? row.created_at : null;
}

export function getLastHookTurnBoundary(sessionId) {
  return stmts.getLastHookTurnBoundary.get(sessionId)?.event;
}

export function getSessionEvents(session_id, limit = 50, offset = 0) {
  return stmts.getSessionEvents.all({ session_id, limit, offset });
}

export function getRecentEvents(limit = 100) {
  return stmts.getRecentEvents.all({ limit });
}

export function getActiveSessions() {
  return stmts.getActiveSessions.all();
}

export function getReservedTmuxTargets() {
  return stmts.getReservedTmuxTargets.all().map(r => r.tmux_target);
}

export function ensureSession(session_id) {
  return stmts.ensureSession.run({ session_id });
}

export function insertFileEdit(session_id, file_path, tool_name) {
  return stmts.insertFileEdit.run({ session_id, file_path, tool_name });
}
export function getFilesBySession(session_id) {
  return stmts.getFilesBySession.all({ session_id });
}
export function getActiveFileConflicts(project) {
  return stmts.getActiveFileConflicts.all({ project });
}

export function getSessionsByProject(project) {
  return stmts.getSessionsByProject.all({ project });
}
export function getRecentFileEditsByProject(project, minutes) {
  return stmts.getRecentFileEditsByProject.all({ project, minutes: String(minutes) });
}

export function updateSnapshotHash(session_id, hash) {
  return stmts.updateSnapshotHash.run({ session_id, hash });
}

export function searchSessions({ project, q, from_date, to_date, limit, offset }) {
  const params = {
    project: project || null,
    q: q || null,
    from_date: from_date || null,
    to_date: to_date || null,
    limit: limit || 50,
    offset: offset || 0,
  };
  if (q) params.q = '"' + q.replace(/"/g, '') + '"';
  const sessions = stmts.searchSessions.all(params);
  const { total } = stmts.countSearchSessions.get(params);
  return { sessions, total };
}

// ── Todos ──────────────────────────────────────
export function getTodosByProject(project) {
  return stmts.getTodosByProject.all({ project });
}
export function insertTodo(project, title, details, priority) {
  const result = stmts.insertTodo.run({ project, title, details: details || '', priority: priority || 0 });
  return stmts.getTodoById.get({ id: result.lastInsertRowid });
}
export function updateTodo(id, { title, details, status, priority }) {
  return stmts.updateTodo.run({ id, title: title ?? null, details: details ?? null, status: status ?? null, priority: priority ?? null });
}
export function deleteTodo(id) {
  return stmts.deleteTodo.run({ id });
}
export function linkTodoSession(todoId, session_id) {
  return stmts.linkTodoSession.run({ id: todoId, session_id });
}
export function getTodoBySessionId(session_id) {
  return stmts.getTodoBySessionId.get({ session_id });
}
export function getTodoById(id) {
  return stmts.getTodoById.get({ id });
}

const setPendingStmt = db.prepare(`
  UPDATE sessions SET pending_tool = @tool, pending_tool_input = @input, updated_at = datetime('now')
  WHERE session_id = @session_id
`);
export function setPendingPermission(session_id, tool, input) {
  setPendingStmt.run({ session_id, tool: tool || null, input: input ? (typeof input === 'string' ? input : JSON.stringify(input)) : null });
}

const clearPendingStmt = db.prepare(`
  UPDATE sessions SET pending_tool = NULL, pending_tool_input = NULL, updated_at = datetime('now')
  WHERE session_id = @session_id
`);
export function clearPendingPermission(session_id) {
  clearPendingStmt.run({ session_id });
}

const cleanupStmt = db.prepare(`
  DELETE FROM sessions WHERE status = 'stopped' AND updated_at < datetime('now', @offset)
`);
export function deleteStoppedSessionsOlderThan(days) {
  return cleanupStmt.run({ offset: `-${days} days` });
}

// ── Push subscriptions ──────────────────────────
const pushStmts = {
  upsert: db.prepare(`
    INSERT INTO push_subscriptions (endpoint, p256dh, auth)
    VALUES (@endpoint, @p256dh, @auth)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = @p256dh, auth = @auth
  `),
  getAll: db.prepare(`SELECT endpoint, p256dh, auth FROM push_subscriptions`),
  delete: db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = @endpoint`),
};

export function upsertPushSubscription({ endpoint, p256dh, auth }) {
  return pushStmts.upsert.run({ endpoint, p256dh, auth });
}
export function getAllPushSubscriptions() {
  return pushStmts.getAll.all();
}
export function deletePushSubscription(endpoint) {
  return pushStmts.delete.run({ endpoint });
}

// ── Usage stats ──────────────────────────────────
// DeepSeek pricing (deepseek-chat, as of 2025): $0.27/M input, $1.10/M output
const DEEPSEEK_COST_INPUT_PER_M = 0.27;
const DEEPSEEK_COST_OUTPUT_PER_M = 1.10;

const statsStmts = {
  increment: db.prepare(`
    INSERT INTO stats (key, value) VALUES (@key, @delta)
    ON CONFLICT(key) DO UPDATE SET value = value + @delta
  `),
  set: db.prepare(`
    INSERT INTO stats (key, value) VALUES (@key, @value)
    ON CONFLICT(key) DO UPDATE SET value = @value
  `),
  getAll: db.prepare(`SELECT key, value FROM stats`),
  totalSessions: db.prepare(`SELECT COUNT(*) as n FROM sessions`),
  sessionsThisWeek: db.prepare(`SELECT COUNT(*) as n FROM sessions WHERE created_at > datetime('now', '-7 days')`),
  totalEvents: db.prepare(`SELECT COUNT(*) as n FROM events`),
  mostUsedTool: db.prepare(`
    SELECT tool_name, COUNT(*) as n FROM events
    WHERE tool_name IS NOT NULL AND tool_name != ''
    GROUP BY tool_name ORDER BY n DESC LIMIT 1
  `),
  avgDuration: db.prepare(`
    SELECT AVG((julianday(updated_at) - julianday(created_at)) * 1440) as avg_min
    FROM sessions WHERE status = 'stopped'
  `),
};

export function incrementStat(key, delta = 1) {
  statsStmts.increment.run({ key, delta });
}

export function getStats() {
  const allStats = Object.fromEntries(statsStmts.getAll.all().map(r => [r.key, r.value]));
  const promptTokens = allStats['ai_prompt_tokens'] ?? 0;
  const completionTokens = allStats['ai_completion_tokens'] ?? 0;
  const costUsd = (promptTokens * DEEPSEEK_COST_INPUT_PER_M + completionTokens * DEEPSEEK_COST_OUTPUT_PER_M) / 1_000_000;
  const avgRow = statsStmts.avgDuration.get();
  // Aggregate session token usage and cost.
  const tokenTotals = db.prepare('SELECT COALESCE(SUM(total_input_tokens),0) as totalInput, COALESCE(SUM(total_output_tokens),0) as totalOutput FROM sessions WHERE total_input_tokens > 0').get();
  // Real per-model cost from the pricing table (populated by the cost sweep).
  // Fall back to a crude Sonnet estimate only while nothing has been priced yet.
  const costRow = db.prepare("SELECT COALESCE(SUM(cost_usd),0) AS c, COALESCE(SUM(cost_uncached_input + cost_cache_read + cost_cache_write + cost_cache_write_1h + cost_output),0) AS t FROM sessions WHERE parent_session_id IS NULL").get();
  let estimatedCostUsd;
  if (costRow.c > 0) {
    estimatedCostUsd = Math.round(costRow.c * 100) / 100;
  } else {
    const estInput = (tokenTotals.totalInput / 1_000_000) * 3.00;
    const estOutput = (tokenTotals.totalOutput / 1_000_000) * 15.00;
    estimatedCostUsd = Math.round((estInput + estOutput) * 100) / 100;
  }

  return {
    totalSessions: statsStmts.totalSessions.get().n,
    sessionsThisWeek: statsStmts.sessionsThisWeek.get().n,
    totalEvents: statsStmts.totalEvents.get().n,
    mostUsedTool: statsStmts.mostUsedTool.get()?.tool_name ?? null,
    avgDurationMinutes: avgRow?.avg_min ? Math.round(avgRow.avg_min) : null,
    aiSummaryCalls: Math.round(allStats['ai_summary_calls'] ?? 0),
    aiCostUsd: costUsd,
    totalInputTokens: tokenTotals.totalInput,
    totalOutputTokens: tokenTotals.totalOutput,
    estimatedCostUsd,
  };
}

export function setStat(key, value) {
  statsStmts.set.run({ key, value });
}

// ── Pulses ──────────────────────────────────────
export function getPulse(id) { return stmts.getPulse.get({ id }); }
export function getPulsesByProject(project) { return stmts.getPulsesByProject.all({ project }); }
export function getMainPulse(project) { return stmts.getMainPulse.get({ project }); }
export function insertPulse({ id, project, name, description, is_main }) {
  return stmts.insertPulse.run({ id, project, name, description: description || '', is_main: is_main || 0 });
}
export function insertPulseIgnore({ id, project, name, description, is_main }) {
  return stmts.insertPulseIgnore.run({ id, project, name, description: description || '', is_main: is_main || 0 });
}
export function updatePulse(id, { name, description }) {
  return stmts.updatePulse.run({ id, name: name ?? null, description: description ?? null });
}
export function deletePulse(id) { return stmts.deletePulse.run({ id }); }

export function getPulseEntries(pulse_id, { limit = 50, before = null } = {}) {
  return stmts.getPulseEntries.all({ pulse_id, limit, before });
}
export function getPulseEntriesAsc(pulse_id) { return stmts.getPulseEntriesAsc.all({ pulse_id }); }
export function insertPulseEntry({ pulse_id, session_id, entry_type, content }) {
  return stmts.insertPulseEntry.run({ pulse_id, session_id: session_id || null, entry_type: entry_type || 'user_note', content });
}
export function deletePulseEntry(id) { return stmts.deletePulseEntry.run({ id }); }
export function deletePulseEntriesByIds(ids) {
  return stmts.deletePulseEntriesByIds.run({ ids: JSON.stringify(ids) });
}
export function deleteUserNotesByPulse(pulse_id) { return stmts.deleteUserNotesByPulse.run({ pulse_id }); }
export function getPulseEntryCount(pulse_id) { return stmts.getPulseEntryCount.get({ pulse_id }).n; }
export function getOldestUncompactedEntry(pulse_id) { return stmts.getOldestUncompactedEntry.get({ pulse_id }).oldest; }

export function getPulseMembers(pulse_id) { return stmts.getPulseMembers.all({ pulse_id }); }
export function getSessionPulses(session_id) { return stmts.getSessionPulses.all({ session_id }); }
export function getAllPulseMemberships() { return stmts.getAllPulseMemberships.all(); }
export function addPulseMember(pulse_id, session_id) { return stmts.addPulseMember.run({ pulse_id, session_id }); }
export function removePulseMember(pulse_id, session_id) { return stmts.removePulseMember.run({ pulse_id, session_id }); }
export function removePulseMembersBySession(session_id) { return stmts.removePulseMembersBySession.run({ session_id }); }

export function setParentSession(id, parent_id) { return stmts.setParentSession.run({ id, parent_id }); }
export function setLastIdleSignal(id, ts) { return stmts.setLastIdleSignal.run({ id, ts }); }

// ── Teams ──────────────────────────────────────
export function getTeamTemplates() { return stmts.getTeamTemplates.all(); }
export function getTeamTemplate(id) { return stmts.getTeamTemplate.get({ id }); }
export function insertTeamTemplate({ id, name, description, roles, coordinator_prompt, project }) {
  return stmts.insertTeamTemplate.run({ id, name, description: description || '', roles: typeof roles === 'string' ? roles : JSON.stringify(roles), coordinator_prompt, project: project || null });
}
export function insertTeamTemplateIgnore({ id, name, description, roles, coordinator_prompt, project }) {
  return stmts.insertTeamTemplateIgnore.run({ id, name, description: description || '', roles: typeof roles === 'string' ? roles : JSON.stringify(roles), coordinator_prompt, project: project || null });
}
export function updateTeamTemplate(id, { name, description, roles, coordinator_prompt, project }) {
  return stmts.updateTeamTemplate.run({ id, name: name ?? null, description: description ?? null, roles: roles ? (typeof roles === 'string' ? roles : JSON.stringify(roles)) : null, coordinator_prompt: coordinator_prompt ?? null, project: project ?? null });
}
export function deleteTeamTemplate(id) { return stmts.deleteTeamTemplate.run({ id }); }
export function getTeamInstancesByTemplate(template_id) { return stmts.getTeamInstancesByTemplate.get({ template_id }).n; }

export function getTeamInstances(project) { return stmts.getTeamInstances.all({ project: project || null }); }
export function getTeamInstance(id) { return stmts.getTeamInstance.get({ id }); }
export function getTeamInstanceByLead(lead_session_id) { return stmts.getTeamInstanceByLead.get({ lead_session_id }); }
export function insertTeamInstance({ id, template_id, project, lead_session_id, objective }) {
  return stmts.insertTeamInstance.run({ id, template_id, project, lead_session_id: lead_session_id || null, objective });
}
export function updateTeamInstance(id, { lead_session_id, status, summary, completed_at }) {
  return stmts.updateTeamInstance.run({ id, lead_session_id: lead_session_id ?? null, status: status ?? null, summary: summary ?? null, completed_at: completed_at ?? null });
}
export function clearTeamLeadRefs(days) { return stmts.clearTeamLeadRef.run({ offset: `-${days} days` }); }

// Transaction helper
export const transaction = db.transaction.bind(db);

// ── Shutdown ──────────────────────────────────────
export function close() {
  db.close();
}

export default db;
