import { useCallback, useEffect, useState } from 'react';
import { jobsApi } from '../jobs-api';
import type { JobLog, ResourceSample, TrackedJob } from '../jobs-api';
import { api } from '../api';
import './JobsView.css';

function duration(seconds: number) {
  if (!Number.isFinite(seconds)) return '';
  const value = Math.max(0, Math.floor(seconds));
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.floor(value / 60)}m ${value % 60}s`;
  return `${Math.floor(value / 3600)}h ${Math.floor(value % 3600 / 60)}m`;
}

function statusLabel(job: TrackedJob) {
  if (job.status === 'completed') return `Completed · exit ${job.exit_code ?? '?'}`;
  if (job.status === 'failed') return job.signal ? `Stopped · ${job.signal}` : `Failed · exit ${job.exit_code ?? '?'}`;
  if (job.status === 'unknown') return 'Ended · exit unknown';
  if (job.status === 'interrupted') return 'Interrupted · no exit receipt';
  return job.status === 'running' ? 'Running' : 'Starting';
}

function bytes(value: number) {
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
  return `${scaled >= 10 || unit === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[unit]}`;
}

function timestamp(value: string | null | undefined) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'unknown';
  return new Date(value).toLocaleString();
}

function ResourcesStrip() {
  const [sample, setSample] = useState<ResourceSample | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (disposed || inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      controller = new AbortController();
      try {
        const result = await jobsApi.resources(controller.signal);
        if (!disposed) { setSample(result); setError(''); }
      } catch (err) {
        if (!disposed && !(err instanceof DOMException && err.name === 'AbortError')) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally { inFlight = false; }
    };
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      disposed = true;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, []);

  const gpu = sample?.gpus?.[0] || null;
  const unavailable = sample && !sample.cpu && !sample.memory && !gpu;
  return (
    <section className="resources-strip" aria-label="Machine resources">
      <div className="resource-reading">
        <span>Memory</span>
        <strong>{sample?.memory ? `${bytes(sample.memory.used_bytes)} / ${bytes(sample.memory.total_bytes)}` : 'Unknown'}</strong>
        {sample?.memory && <small>{sample.memory.percent.toFixed(1)}%</small>}
      </div>
      <div className="resource-reading">
        <span>CPU</span>
        <strong>{sample?.cpu ? `${sample.cpu.percent.toFixed(1)}%` : 'Unknown'}</strong>
        {sample?.cpu && <small>{Math.max(0, Math.round(sample.cpu.observed_interval_ms / 100) / 10)}s observation</small>}
      </div>
      <div className="resource-reading">
        <span>Disk</span>
        <strong>{sample?.disk ? `${bytes(sample.disk.available_bytes)} free` : 'Unknown'}</strong>
        {sample?.disk && <small title={sample.disk.path}>{sample.disk.percent.toFixed(1)}% used</small>}
      </div>
      <div className="resource-reading">
        <span>GPU</span>
        <strong>{gpu ? (gpu.utilization_percent === null ? 'Utilization unknown' : `${gpu.utilization_percent}%`) : 'Unknown'}</strong>
        {gpu && <small title={gpu.name}>{gpu.memory_used_bytes === null || gpu.memory_total_bytes === null
          ? gpu.name
          : `${bytes(gpu.memory_used_bytes)} / ${bytes(gpu.memory_total_bytes)}`}</small>}
      </div>
      <div className="resource-sampled">
        <span>Last sample</span>
        <strong>{sample ? timestamp(sample.sampled_at) : 'Waiting…'}</strong>
      </div>
      {(error || unavailable) && <p className="resource-unknown" role="status">{error
        ? 'Resource sample unavailable.'
        : 'Some resource metrics are unavailable.'}</p>}
    </section>
  );
}

export function JobsView({ sessionId }: { sessionId: string }) {
  const [jobs, setJobs] = useState<TrackedJob[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [log, setLog] = useState<JobLog | null>(null);
  const [logError, setLogError] = useState('');
  const [attachOpen, setAttachOpen] = useState(false);
  const [pid, setPid] = useState('');
  const [title, setTitle] = useState('');
  const [logPath, setLogPath] = useState('');
  const [outputPaths, setOutputPaths] = useState('');
  const [busy, setBusy] = useState(false);
  const [attachError, setAttachError] = useState('');

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await jobsApi.list(sessionId);
        if (!cancelled) { setJobs(result.jobs); setError(''); setLoaded(true); }
      } catch (err) {
        if (!cancelled) { setError(err instanceof Error ? err.message : String(err)); setLoaded(true); }
      } finally { inFlight = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sessionId, revision]);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    setLog(null);
    setLogError('');
    if (!selected) return;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await jobsApi.log(sessionId, selected);
        if (!cancelled) { setLog(result); setLogError(''); }
      } catch (err) {
        if (!cancelled) setLogError(err instanceof Error ? err.message : String(err));
      } finally { inFlight = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sessionId, selected]);

  const attach = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const processId = Number(pid);
    if (!Number.isSafeInteger(processId) || processId <= 0) { setAttachError('Enter a valid process ID.'); return; }
    setBusy(true);
    setAttachError('');
    try {
      await jobsApi.attach(sessionId, {
        pid: processId, title: title.trim() || `Process ${processId}`,
        ...(logPath.trim() ? { logPath: logPath.trim() } : {}),
        outputs: outputPaths.split('\n').map(path => path.trim()).filter(Boolean),
      });
      setAttachOpen(false); setPid(''); setTitle(''); setLogPath(''); setOutputPaths('');
      setRevision(value => value + 1);
    } catch (err) { setAttachError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }, [busy, pid, title, logPath, outputPaths, sessionId]);

  const remove = async (job: TrackedJob) => {
    if (busy) return;
    setBusy(true);
    try {
      await jobsApi.remove(sessionId, job.id);
      if (selected === job.id) setSelected(null);
      setRevision(value => value + 1);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const selectedJob = jobs.find(job => job.id === selected);
  return (
    <div className="jobs-view">
      <ResourcesStrip />
      <div className="jobs-toolbar">
        <h3>Jobs</h3>
        <button type="button" onClick={() => setAttachOpen(value => !value)} aria-expanded={attachOpen}>Track a process</button>
        <button type="button" onClick={() => setRevision(value => value + 1)} aria-label="Refresh jobs">Refresh</button>
      </div>
      {attachOpen && (
        <form className="jobs-attach" onSubmit={attach}>
          <p>Monitor a process that is already running. An attached process has no recorded exit code.</p>
          <label>Process ID<input inputMode="numeric" required value={pid} onChange={event => setPid(event.target.value)} maxLength={12} /></label>
          <label>Title<input value={title} onChange={event => setTitle(event.target.value)} maxLength={200} /></label>
          <label>Log path (optional)<input value={logPath} onChange={event => setLogPath(event.target.value)} maxLength={4096} /></label>
          <label>Result paths (optional, one per line)<textarea value={outputPaths} onChange={event => setOutputPaths(event.target.value)} maxLength={32768} rows={2} /></label>
          {attachError && <p className="jobs-error" role="alert">{attachError}</p>}
          <button type="submit" disabled={busy}>{busy ? 'Adding…' : 'Track process'}</button>
        </form>
      )}
      {error && <p className="jobs-error" role="alert">{error}</p>}
      {!loaded && <p className="jobs-empty">Loading jobs…</p>}
      {loaded && jobs.length === 0 && !error && <p className="jobs-empty">No jobs tracked yet. Attach a running process, or ask the agent to register its next long task with job tracking.</p>}
      <ul className="jobs-list">
        {jobs.map(job => (
          <li className={`job-card job-${job.status}`} key={job.id}>
            <div className="job-heading"><strong>{job.title}</strong><span>{job.source === 'attached' ? 'Tracked for ' : ''}{duration(job.runtime_seconds)}</span></div>
            <div className="job-status">{statusLabel(job)}{job.pid ? ` · PID ${job.pid}` : ''}</div>
            {job.progress && (
              <div className="job-progress">
                <div><strong>Reported progress</strong><span>{job.progress.completed} / {job.progress.total}{job.progress.unit ? ` ${job.progress.unit}` : ''}</span></div>
                <progress max={job.progress.total} value={job.progress.completed}>{job.progress.completed} / {job.progress.total}</progress>
                {job.progress.message && <p>{job.progress.message}</p>}
                <small>Reported progress · updated {timestamp(job.progress.reported_at)}</small>
              </div>
            )}
            <div className="job-actions">
              {job.log_path && <button type="button" onClick={() => setSelected(selected === job.id ? null : job.id)} aria-expanded={selected === job.id}>View log</button>}
              {job.log_path && <a href={api.downloadUrl(sessionId, job.log_path)} download>Download log</a>}
              {job.outputs.length > 0 && <span>{job.outputs.length} result path{job.outputs.length === 1 ? '' : 's'} in Results</span>}
              <button type="button" disabled={busy} onClick={() => remove(job)} title="Remove this tracker; the process and files stay on the server">Remove tracking</button>
            </div>
            {job.log_updated_at && <p className="job-log-updated" title="The log update time does not establish whether the process is alive.">Log updated {timestamp(job.log_updated_at)}</p>}
            {selected === job.id && (
              <div className="job-log" aria-label={`Log for ${selectedJob?.title || job.title}`}>
                {logError ? <p className="jobs-error" role="alert">{logError}</p> : log ? <>
                  {log.truncated && <p>Showing the latest log output. Download the log for the full file.</p>}
                  <pre>{log.text || 'No log output yet.'}</pre>
                </> : <p>Loading log…</p>}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
