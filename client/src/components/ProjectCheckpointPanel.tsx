import { useEffect, useRef, useState } from 'react';
import { checkpointsApi } from '../checkpoints-api';
import type { CheckpointEdit, CheckpointSnapshot } from '../checkpoints-api';
import { api } from '../api';
import { useDialog } from '../hooks/useDialog';
import { useEscape } from '../hooks/useEscape';
import './ProjectCheckpointPanel.css';

function time(value: string) {
  const parsed = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : 'Time unavailable';
}
function editFrom(snapshot: CheckpointSnapshot | null): CheckpointEdit {
  const saved = snapshot?.checkpoint;
  return { expectedRevision: saved?.revision ?? 0, objective: saved?.objective ?? '', completed: saved?.completed ?? '', remaining: saved?.remaining ?? '', constraints: saved?.constraints ?? '', documents: saved?.documents.map(document => ({ ...document })) ?? [] };
}

export function ProjectCheckpointPanel({ project, onClose, onOpenSession }: { project: string; onClose: () => void; onOpenSession: (id: string) => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialog(panelRef);
  useEscape(onClose);
  const [snapshot, setSnapshot] = useState<CheckpointSnapshot | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<CheckpointEdit>(() => editFrom(null));
  const [busy, setBusy] = useState(false);
  const [handoff, setHandoff] = useState<string | null>(null);
  const [handoffTime, setHandoffTime] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [refresh, setRefresh] = useState(0);
  const mounted = useRef(true);
  const requestEpoch = useRef(0);
  const busyRef = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight || busyRef.current || document.visibilityState !== 'visible') return;
      inFlight = true;
      const epoch = requestEpoch.current;
      try {
        const result = await checkpointsApi.get(project);
        if (!cancelled && epoch === requestEpoch.current) { setSnapshot(result); setError(''); }
      } catch (err) { if (!cancelled && epoch === requestEpoch.current) setError(err instanceof Error ? err.message : String(err)); }
      finally { inFlight = false; }
    };
    void load();
    const timer = window.setInterval(load, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [project, refresh]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    requestEpoch.current += 1;
    setBusy(true); setError('');
    try {
      const saved = await checkpointsApi.save(project, draft);
      if (!mounted.current) return;
      setSnapshot(previous => previous ? { ...previous, checkpoint: saved } : { checkpoint: saved, sessions: [], jobs: [], progress: [] });
      setEditing(false); setRefresh(value => value + 1);
    } catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : String(err)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  };
  const prepareHandoff = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setError('');
    try {
      const result = await checkpointsApi.handoff(project);
      if (mounted.current) { setHandoff(result.text); setHandoffTime(result.generated_at || new Date().toISOString()); setCopyStatus(''); }
    } catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : String(err)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  };
  const copy = async () => {
    if (handoff === null) return;
    try { await navigator.clipboard.writeText(handoff); if (mounted.current) setCopyStatus('Copied'); }
    catch { if (mounted.current) setCopyStatus('Select the handoff text and copy it on this device.'); }
  };
  const openSession = (id: string) => { onClose(); onOpenSession(id); };
  const checkpoint = snapshot?.checkpoint;
  const liveSessions = snapshot?.sessions.filter(session => session.status !== 'stopped') ?? [];
  const ongoingJobs = snapshot?.jobs.filter(job => job.status === 'running' || job.status === 'starting') ?? [];
  const documentSession = snapshot?.sessions.find(session => !session.parent_session_id)?.session_id;
  const newerSaved = editing && (checkpoint?.revision ?? 0) !== draft.expectedRevision;
  const delta = snapshot?.usage?.delta;

  return <div className="checkpoint-overlay" onClick={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="checkpoint-panel" ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="checkpoint-title" tabIndex={-1}>
      <header className="checkpoint-header"><h2 id="checkpoint-title">Checkpoint · {project}</h2><button type="button" onClick={onClose} aria-label="Close checkpoint">×</button></header>
      <div className="checkpoint-body">
        {error && <p role="alert" className="checkpoint-error">{error}</p>}
        {!snapshot && !error && <p>Loading project…</p>}
        <div className="checkpoint-actions">
          {!editing && <button type="button" disabled={!snapshot || busy} onClick={() => { setDraft(editFrom(snapshot)); setEditing(true); setError(''); }}>{checkpoint ? 'Edit checkpoint' : 'Create checkpoint'}</button>}
          <button type="button" disabled={!snapshot || busy || editing} onClick={prepareHandoff}>Prepare handoff</button>
          <button type="button" disabled={busy} onClick={() => setRefresh(value => value + 1)}>Refresh</button>
        </div>
        {editing ? <form onSubmit={save} className="checkpoint-form">
          <p>Saving captures this project’s available usage counters as well.</p>
          {newerSaved && <p className="checkpoint-error" role="status">A newer checkpoint was saved. Your edits are retained. Reload the saved version before replacing it.</p>}
          <label>Current objective<textarea rows={2} maxLength={2000} value={draft.objective} onChange={event => setDraft({ ...draft, objective: event.target.value })} disabled={busy} /></label>
          {(['completed', 'remaining', 'constraints'] as const).map(field => <label key={field}>{field === 'completed' ? 'Completed work' : field === 'remaining' ? 'Remaining steps' : 'Constraints and decisions'}<textarea rows={3} maxLength={8000} value={draft[field]} onChange={event => setDraft({ ...draft, [field]: event.target.value })} disabled={busy} /></label>)}
          <fieldset disabled={busy}><legend>Document references</legend>
            {draft.documents.map((document, index) => <div className="checkpoint-document-edit" key={index}>
              <label>Label<input value={document.label} maxLength={200} onChange={event => setDraft({ ...draft, documents: draft.documents.map((item, i) => i === index ? { ...item, label: event.target.value } : item) })} /></label>
              <label>Absolute path<input required value={document.path} maxLength={4096} placeholder="/absolute/path/to/document" onChange={event => setDraft({ ...draft, documents: draft.documents.map((item, i) => i === index ? { ...item, path: event.target.value } : item) })} /></label>
              <button type="button" onClick={() => setDraft({ ...draft, documents: draft.documents.filter((_, i) => i !== index) })} aria-label={`Remove document ${index + 1}`}>Remove</button>
            </div>)}
            <button type="button" disabled={draft.documents.length >= 20} onClick={() => setDraft({ ...draft, documents: [...draft.documents, { path: '', label: '' }] })}>Add document</button>
          </fieldset>
          <div className="checkpoint-actions"><button type="submit" disabled={busy || newerSaved}>{busy ? 'Saving…' : 'Save checkpoint'}</button><button type="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>{newerSaved && <button type="button" disabled={busy} onClick={() => { setDraft(editFrom(snapshot)); setError(''); }}>Reload saved version</button>}</div>
        </form> : checkpoint ? <section className="checkpoint-saved">
          <p className="checkpoint-time">Saved {time(checkpoint.updated_at)} · revision {checkpoint.revision}</p>
          {([['Current objective', checkpoint.objective], ['Completed work', checkpoint.completed], ['Remaining steps', checkpoint.remaining], ['Constraints and decisions', checkpoint.constraints]] as const).map(([heading, text]) => <div key={heading}><h3>{heading}</h3><p className="checkpoint-text">{text || 'Not recorded'}</p></div>)}
          {checkpoint.documents.length > 0 && <><h3>Document references</h3><ul>{checkpoint.documents.map(document => <li key={document.path}>{documentSession ? <a download href={api.downloadUrl(documentSession, document.path)}>{document.label || document.path.split('/').pop()}</a> : document.label || document.path}<small className="checkpoint-path">{document.path}</small></li>)}</ul></>}
          {delta && <div className="checkpoint-usage"><h3>Usage since this checkpoint</h3><p>{delta.tokens === null ? 'Token change unavailable' : `${delta.tokens.toLocaleString()} tokens${delta.partial ? ' (partial)' : ''}`}{delta.costUsd !== null ? ` · $${delta.costUsd.toFixed(2)} estimated API cost` : ' · Cost change unavailable'}</p>{delta.reason && <small>{delta.reason}</small>}<small>API estimates do not represent your subscription bill or remaining quota.</small></div>}
        </section> : snapshot && <p className="checkpoint-time">No saved checkpoint yet. Record the current state or prepare a handoff from live observations.</p>}
        <section><h3>Live sessions</h3>{liveSessions.length ? <ul>{liveSessions.map(session => <li key={session.session_id}><button type="button" className="checkpoint-session" onClick={() => openSession(session.session_id)}>{session.label || session.session_id.slice(0, 12)}</button><span>{session.status === 'active' ? session.activity_state || 'Activity unknown' : session.status}{session.running_subagents ? ` · ${session.running_subagents} workers` : ''}</span></li>)}</ul> : <p>No live sessions.</p>}</section>
        <section><h3>Running jobs</h3>{ongoingJobs.length ? <ul>{ongoingJobs.map(job => <li key={job.id}><button type="button" className="checkpoint-session" onClick={() => openSession(job.session_id)}>{job.title}</button><span>{job.status}</span></li>)}</ul> : <p>No registered jobs currently running.</p>}</section>
        {!!snapshot?.progress.length && <section><h3>Reported milestones</h3><ul>{snapshot.progress.map(progress => <li key={progress.session_id}><button type="button" className="checkpoint-session" onClick={() => openSession(progress.session_id)}>{progress.objective || 'Session progress'}</button><span>{progress.milestones.filter(milestone => milestone.status === 'done').length}/{progress.milestones.length} reported done · {time(progress.updated_at)}</span></li>)}</ul></section>}
        {handoff !== null && <section className="checkpoint-handoff"><h3>Review handoff</h3><p className="checkpoint-time">Prepared {time(handoffTime)}. Edit this text before copying it to another session.</p><textarea aria-label="Handoff message" rows={14} maxLength={100000} value={handoff} onChange={event => { setHandoff(event.target.value); setCopyStatus(''); }} /><div className="checkpoint-actions"><button type="button" onClick={copy}>Copy handoff</button><button type="button" onClick={() => setHandoff(null)}>Close handoff</button><span role="status">{copyStatus}</span></div></section>}
      </div>
    </div>
  </div>;
}
