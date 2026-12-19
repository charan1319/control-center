import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ProgressApiError, progressApi } from '../progress-api';
import type { MilestoneStatus, ReportedMilestone, SessionProgress } from '../progress-api';
import './ProgressView.css';

interface Draft {
  objective: string;
  note: string;
  milestones: ReportedMilestone[];
}

const emptyDraft = (): Draft => ({ objective: '', note: '', milestones: [] });

function draftFrom(progress: SessionProgress | null): Draft {
  return progress
    ? { objective: progress.objective, note: progress.note, milestones: progress.milestones.map(item => ({ ...item })) }
    : emptyDraft();
}

function displayTime(value: string | undefined) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Unknown';
}

function milestoneId() {
  const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `milestone-${id}`;
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const STATUSES: MilestoneStatus[] = ['pending', 'working', 'done', 'blocked'];

export function ProgressView({ sessionId }: { sessionId: string }) {
  const [progress, setProgress] = useState<SessionProgress | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState('');
  const [serverCwd, setServerCwd] = useState('');
  const [copied, setCopied] = useState(false);
  const editingRef = useRef(false);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  useEffect(() => { editingRef.current = editing; }, [editing]);

  useEffect(() => {
    let disposed = false;
    void api.getInfo().then(info => { if (!disposed) setServerCwd(info.serverCwd); }).catch(() => {
      if (!disposed) setServerCwd('');
    });
    return () => { disposed = true; };
  }, []);

  const loadServerVersion = useCallback(async ({ replaceDraft = false }: { replaceDraft?: boolean } = {}) => {
    try {
      const result = await progressApi.get(sessionId);
      if (sessionRef.current !== sessionId || (result.progress && result.progress.session_id !== sessionId)) return;
      setProgress(result.progress);
      if (replaceDraft || !editingRef.current) setDraft(draftFrom(result.progress));
      setLoaded(true);
      setError('');
      if (replaceDraft) setConflict('');
    } catch (err) {
      if (sessionRef.current === sessionId) setError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionId]);

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;
    setProgress(null);
    setDraft(emptyDraft());
    setLoaded(false);
    setEditing(false);
    setSaving(false);
    setError('');
    setConflict('');
    editingRef.current = false;

    const refresh = async () => {
      if (disposed || inFlight || editingRef.current || document.visibilityState !== 'visible') return;
      inFlight = true;
      controller = new AbortController();
      try {
        const result = await progressApi.get(sessionId, controller.signal);
        if (disposed || editingRef.current || (result.progress && result.progress.session_id !== sessionId)) return;
        setProgress(result.progress);
        setDraft(draftFrom(result.progress));
        setLoaded(true);
        setError('');
      } catch (err) {
        if (!disposed && !(err instanceof DOMException && err.name === 'AbortError')) {
          setError(err instanceof Error ? err.message : String(err));
          setLoaded(true);
        }
      } finally { inFlight = false; }
    };
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    void refresh();
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      disposed = true;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [sessionId]);

  const startEditing = () => {
    setDraft(draftFrom(progress));
    setConflict('');
    setError('');
    editingRef.current = true;
    setEditing(true);
  };

  const updateMilestone = (index: number, patch: Partial<ReportedMilestone>) => {
    setDraft(current => ({
      ...current,
      milestones: current.milestones.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item),
    }));
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setConflict('');
    try {
      const result = await progressApi.put(sessionId, {
        expectedRevision: progress?.revision ?? 0,
        objective: draft.objective,
        note: draft.note,
        milestones: draft.milestones.map(item => ({
          id: item.id,
          title: item.title,
          status: item.status,
          ...(item.evidence_path?.trim() ? { evidence_path: item.evidence_path.trim() } : {}),
        })),
      });
      if (sessionRef.current === sessionId && result.progress && result.progress.session_id === sessionId) {
        setProgress(result.progress);
        setDraft(draftFrom(result.progress));
        editingRef.current = false;
        setEditing(false);
      }
    } catch (err) {
      if (sessionRef.current !== sessionId) return;
      if (err instanceof ProgressApiError && err.status === 409) {
        setConflict('A newer report exists. Your draft is still here; reload the server version before deciding what to keep.');
      } else setError(err instanceof Error ? err.message : String(err));
    } finally { setSaving(false); }
  };

  const doneCount = progress?.milestones.filter(item => item.status === 'done').length ?? 0;
  const milestoneCount = progress?.milestones.length ?? 0;
  const reportingInstructions = serverCwd ? [
    'Create a JSON file containing objective, note, and milestones, then report it explicitly:',
    `node ${shellQuote(`${serverCwd}/scripts/cc-progress.js`)} session --session ${shellQuote(sessionId)} --file /absolute/path/progress.json`,
    '',
    'A command launched with cc-job can report its own explicit counters:',
    `node ${shellQuote(`${serverCwd}/scripts/cc-job.js`)} progress --session "$CC_JOB_SESSION_ID" --job "$CC_JOB_ID" --completed N --total N --unit items --message "current step"`,
  ].join('\n') : '';

  return (
    <div className="progress-view">
      <header className="progress-header">
        <div>
          <h3>Reported milestones</h3>
          <p>{doneCount} / {milestoneCount} marked done</p>
        </div>
        {!editing && <button type="button" onClick={startEditing}>{progress ? 'Edit report' : 'Create report'}</button>}
      </header>
      <p className="progress-disclaimer">Milestones are reported, with optional evidence links.</p>
      <details className="progress-reporting-help">
        <summary>Reporting instructions</summary>
        <p>Give these instructions to an agent or use them in the tracked process. Reports are sent only when one of these commands is run.</p>
        {serverCwd ? <>
          <pre>{reportingInstructions}</pre>
          <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(reportingInstructions);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            } catch { setError('Could not copy reporting instructions.'); }
          }}>{copied ? 'Copied' : 'Copy reporting instructions'}</button>
        </> : <p>Reporting command location is unavailable.</p>}
      </details>

      {error && <p className="progress-error" role="alert">{error}</p>}
      {!loaded && <p className="progress-empty">Loading reported progress…</p>}

      {editing ? (
        <form className="progress-form" onSubmit={save}>
          <fieldset className="progress-edit-fields" disabled={saving}>
          <label>Objective<textarea rows={3} maxLength={2000} value={draft.objective} onChange={event => setDraft(current => ({ ...current, objective: event.target.value }))} /></label>
          <label>Current note<textarea rows={4} maxLength={8000} value={draft.note} onChange={event => setDraft(current => ({ ...current, note: event.target.value }))} /></label>
          <div className="progress-form-heading">
            <strong>Milestones</strong>
            <button type="button" disabled={draft.milestones.length >= 30} onClick={() => setDraft(current => ({ ...current, milestones: [...current.milestones, { id: milestoneId(), title: '', status: 'pending' }] }))}>Add milestone</button>
          </div>
          {draft.milestones.map((item, index) => (
            <fieldset className="milestone-editor" key={item.id}>
              <legend>Milestone {index + 1}</legend>
              <label>Title<input required maxLength={2000} value={item.title} onChange={event => updateMilestone(index, { title: event.target.value })} /></label>
              <label>Status<select value={item.status} onChange={event => updateMilestone(index, { status: event.target.value as MilestoneStatus })}>
                {STATUSES.map(status => <option value={status} key={status}>{status}</option>)}
              </select></label>
              <label>Evidence path (optional)<input maxLength={4096} placeholder="/absolute/path/to/evidence" value={item.evidence_path || ''} onChange={event => updateMilestone(index, { evidence_path: event.target.value })} /></label>
              <button type="button" onClick={() => setDraft(current => ({ ...current, milestones: current.milestones.filter((_, itemIndex) => itemIndex !== index) }))}>Remove milestone</button>
            </fieldset>
          ))}
          {conflict && (
            <div className="progress-conflict" role="alert">
              <p>{conflict}</p>
              <button type="button" onClick={() => void loadServerVersion({ replaceDraft: true })}>Reload server version</button>
            </div>
          )}
          <div className="progress-form-actions">
            <button type="submit" disabled={saving || !!conflict}>{saving ? 'Saving…' : 'Save report'}</button>
            <button type="button" disabled={saving} onClick={() => { editingRef.current = false; setEditing(false); setDraft(draftFrom(progress)); setConflict(''); }}>Cancel</button>
          </div>
          </fieldset>
        </form>
      ) : progress ? (
        <div className="progress-report">
          <section><h4>Objective</h4><p>{progress.objective || 'No objective reported.'}</p></section>
          {progress.note && <section><h4>Current note</h4><p>{progress.note}</p></section>}
          <ul className="milestone-list">
            {progress.milestones.map(item => (
              <li key={item.id} className={`milestone-${item.status}`}>
                <span className="milestone-status">{item.status}</span>
                <strong>{item.title}</strong>
                {item.evidence_path && <a href={api.downloadUrl(sessionId, item.evidence_path)} download>Download evidence</a>}
              </li>
            ))}
          </ul>
          {progress.milestones.length === 0 && <p className="progress-empty">No milestones reported.</p>}
          <p className="progress-updated">Updated {displayTime(progress.updated_at)} · revision {progress.revision}</p>
        </div>
      ) : loaded && !error ? <p className="progress-empty">No progress has been reported for this session.</p> : null}
    </div>
  );
}
