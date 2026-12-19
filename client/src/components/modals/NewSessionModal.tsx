import { useState, useEffect, useCallback, useRef } from 'react';
import { useEscape } from '../../hooks/useEscape';
import { useDialog } from '../../hooks/useDialog';
import { api } from '../../api';
import { useToast } from '../Toast';
import type { ProjectPreset, SessionTemplate } from '../../types';
import './ModalBase.css';
import './NewSessionModal.css';

// Codex compacts itself at a median 87% of its window (measured across 312 real
// rollouts: 80% at the 10th percentile, 94% at the 90th), so a dashboard
// threshold only changes anything below roughly 80.
const CODEX_COMPACT_LEVELS = [30, 40, 50, 60, 70, 80];

interface NewSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  // The server's own auto-compact window for Claude launches ('auto' = the
  // model default), so the first option can say what it will actually do.
  claudeAutocompact?: number | 'auto';
  geminiEnabled?: boolean;
  antigravityEnabled?: boolean;
  unionAlphaEnabled?: boolean;
  unionAlphaModel?: string;
}

export function NewSessionModal({ isOpen, onClose, claudeAutocompact, geminiEnabled, antigravityEnabled, unionAlphaEnabled, unionAlphaModel }: NewSessionModalProps) {
  const { showToast } = useToast();
  const overlayRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useDialog(cardRef, isOpen);

  const [label, setLabel] = useState('');
  const [cwdPreset, setCwdPreset] = useState('');
  const [cwdCustom, setCwdCustom] = useState('');
  const [project, setProject] = useState('');
  const [initialPrompt, setInitialPrompt] = useState('');
  const [autoApprove, setAutoApprove] = useState(1);
  const [cliType, setCliType] = useState('claude');
  const [autocompact, setAutocompact] = useState<string>(''); // Claude window: '' = the server's default, else a token count
  const [compactAt, setCompactAt] = useState(0);                  // Codex: compact at this context percent (0 = off)
  const [templateId, setTemplateId] = useState('');
  const [launching, setLaunching] = useState(false);

  // What "leave it to the server" will actually do, so the option is not a
  // mystery when the server default is not the model default.
  const serverAutocompactLabel = typeof claudeAutocompact === 'number'
    ? `Server default (${claudeAutocompact >= 1_000_000 ? '1M' : `${Math.round(claudeAutocompact / 1000)}k`} tokens)`
    : 'Server default (model default)';

  const [projects, setProjects] = useState<ProjectPreset[]>([]);
  const [templates, setTemplates] = useState<SessionTemplate[]>([]);

  // A server change must not leave an unavailable CLI selected when reopening
  // the modal, or while its availability is being refreshed.
  useEffect(() => {
    if (cliType === 'gemini' && geminiEnabled !== true) setCliType('claude');
    if (cliType === 'antigravity' && antigravityEnabled !== true) setCliType('claude');
  }, [cliType, geminiEnabled, antigravityEnabled]);

  // Load projects and templates when modal opens
  useEffect(() => {
    if (!isOpen) return;
    api.getProjects().then(setProjects).catch(() => setProjects([]));
    api.getTemplates().then(setTemplates).catch(() => setTemplates([]));
  }, [isOpen]);

  // Set initial preset value once projects load
  useEffect(() => {
    if (projects.length > 0 && !cwdPreset) {
      setCwdPreset(projects[0].cwd);
      setProject(projects[0].name);
    }
  }, [projects, cwdPreset]);

  // Escape closes this layer only (see useEscape)
  useEscape(onClose, isOpen);

  const handleOverlayClick = useCallback((e: React.MouseEvent) => {
    if (e.target === overlayRef.current) onClose();
  }, [onClose]);

  const handlePresetChange = useCallback((value: string) => {
    setCwdPreset(value);
    if (value !== '__custom__') {
      const match = projects.find(p => p.cwd === value);
      if (match) setProject(match.name);
    }
  }, [projects]);

  const handleTemplateChange = useCallback((id: string) => {
    setTemplateId(id);
    if (!id) return;
    const t = templates.find(tmpl => tmpl.id === id);
    if (!t) return;
    if (t.label) setLabel(t.label);
    if (t.prompt) setInitialPrompt(t.prompt);
    if (t.autoApprove !== undefined) setAutoApprove(t.autoApprove);
    if (t.cwd) {
      const matchingPreset = projects.find(p => p.cwd === t.cwd);
      if (matchingPreset) {
        setCwdPreset(t.cwd);
        setCwdCustom('');
        setProject(matchingPreset.name);
      } else {
        setCwdPreset('__custom__');
        setCwdCustom(t.cwd);
      }
    }
    if (t.project) setProject(t.project);
  }, [templates, projects]);

  const handleSaveTemplate = useCallback(async () => {
    const name = window.prompt('Template name:', label || '');
    if (!name?.trim()) return;
    const cwd = cwdPreset === '__custom__' ? cwdCustom : cwdPreset;
    try {
      await api.createTemplate({
        name: name.trim(),
        label,
        cwd: cwd || undefined,
        project: project || undefined,
        autoApprove,
        prompt: initialPrompt || undefined,
      });
      const fresh = await api.getTemplates();
      setTemplates(fresh);
      showToast('Template saved', 'success');
    } catch (err) {
      showToast(`Failed to save template: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [label, cwdPreset, cwdCustom, project, autoApprove, initialPrompt, showToast]);

  const handleLaunch = useCallback(async () => {
    if (!label.trim()) return;
    if (cliType === 'gemini' && geminiEnabled !== true) {
      showToast('Gemini CLI launches are unavailable on this server', 'error');
      return;
    }
    if (cliType === 'antigravity' && antigravityEnabled !== true) {
      showToast('Antigravity CLI launches are unavailable on this server', 'error');
      return;
    }
    setLaunching(true);
    const cwd = cwdPreset === '__custom__' ? cwdCustom.trim() : cwdPreset;
    const resolvedProject = (cwdPreset !== '__custom__' && cwdPreset)
      ? (projects.find(p => p.cwd === cwdPreset)?.name || undefined)
      : undefined;
    try {
      await api.launchSession({
        label: label.trim() || undefined,
        cwd: cwd || undefined,
        initialPrompt: initialPrompt.trim() || undefined,
        project: resolvedProject || project.trim() || undefined,
        cli_type: cliType,
        autocompact: cliType === 'claude' && autocompact !== '' ? Number(autocompact) : undefined,
        // Always send an explicit value for Codex (0 = off) so the choice wins
        // over any non-zero server default rather than falling through to it.
        compactAt: cliType === 'codex' ? compactAt : undefined,
      });
      showToast(cliType === 'antigravity'
        ? `Session "${label.trim()}" launched. Open Terminal for Google sign-in or approvals; it stays pending until the first turn.`
        : cliType === 'gemini'
        ? `Session "${label.trim()}" launched. Open Terminal for Gemini setup and approval prompts.`
        : `Session "${label.trim()}" launched`, 'success');
      // Reset form
      setLabel('');
      setCwdPreset(projects.length > 0 ? projects[0].cwd : '');
      setCwdCustom('');
      setProject(projects.length > 0 ? projects[0].name : '');
      setInitialPrompt('');
      setAutoApprove(1);
      setAutocompact(''); // back to "server default"
      setCompactAt(0);
      setTemplateId('');
      onClose();
    } catch (err) {
      showToast(`Failed to launch: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setLaunching(false);
    }
  }, [label, cwdPreset, cwdCustom, projects, project, initialPrompt, cliType, geminiEnabled, antigravityEnabled, autocompact, compactAt, onClose, showToast]);

  if (!isOpen) return null;

  const showCustomCwd = cwdPreset === '__custom__' || projects.length === 0;
  const isOpenCode = cliType === 'opencode' || cliType === 'opencode-cloud';

  return (
    <div className="modal-overlay" ref={overlayRef} onClick={handleOverlayClick}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-labelledby="new-session-title" tabIndex={-1}>
        <div className="modal-header">
          <h2 id="new-session-title">New Session</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">&times;</button>
        </div>

        <div className="modal-body">
          {/* Template selector */}
          <div className="new-session-template-row">
            <div className="modal-field">
              <label className="modal-label" htmlFor="ns-template">Template</label>
              <select
                id="ns-template"
                className="modal-select"
                value={templateId}
                onChange={e => handleTemplateChange(e.target.value)}
              >
                <option value="">-- No template --</option>
                {templates.map(t => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>
            <button
              className="modal-btn modal-btn-secondary modal-btn-small"
              onClick={handleSaveTemplate}
              title="Save current form values as a template"
            >
              Save as template
            </button>
          </div>

          {/* Label */}
          <div className="modal-field">
            <label className="modal-label" htmlFor="ns-label">Label *</label>
            <input
              id="ns-label"
              className="modal-input"
              type="text"
              placeholder="e.g. Feature X"
              value={label}
              onChange={e => setLabel(e.target.value)}
              autoFocus
            />
          </div>

          {/* CWD */}
          <div className="modal-field">
            <label className="modal-label" htmlFor={projects.length > 0 ? 'ns-cwd-preset' : 'ns-cwd-custom'}>Working Directory</label>
            {projects.length > 0 ? (
              <select
                id="ns-cwd-preset"
                className="modal-select"
                value={cwdPreset}
                onChange={e => handlePresetChange(e.target.value)}
              >
                {projects.map(p => (
                  <option key={p.cwd} value={p.cwd}>{p.name}</option>
                ))}
                <option value="__custom__">Custom path...</option>
              </select>
            ) : null}
            {showCustomCwd && (
              <input
                id="ns-cwd-custom"
                aria-label="Custom working directory"
                className="modal-input new-session-cwd-custom"
                type="text"
                placeholder="/path/to/project"
                value={cwdCustom}
                onChange={e => setCwdCustom(e.target.value)}
              />
            )}
          </div>

          {/* Project name */}
          <div className="modal-field">
            <label className="modal-label" htmlFor="ns-project">Project Name</label>
            <input
              id="ns-project"
              className="modal-input"
              type="text"
              placeholder="Auto-filled from preset"
              value={project}
              onChange={e => setProject(e.target.value)}
            />
          </div>

          {/* Initial prompt */}
          <div className="modal-field">
            <label className="modal-label" htmlFor="ns-prompt">Initial Prompt</label>
            <textarea
              id="ns-prompt"
              className="modal-textarea"
              placeholder={cliType === 'opencode'
                ? 'What should the local model work on?'
                : cliType === 'opencode-cloud'
                  ? 'What should Union Alpha work on?'
                  : 'What should the agent work on?'}
              value={initialPrompt}
              onChange={e => setInitialPrompt(e.target.value)}
              rows={3}
            />
          </div>

          {/* Auto-approve + CLI type row */}
          <div className="modal-row">
            {!isOpenCode && cliType !== 'gemini' && cliType !== 'antigravity' && <div className="modal-field">
              <label className="modal-label" htmlFor="ns-auto">Auto-approve</label>
              <select
                id="ns-auto"
                className="modal-select"
                value={autoApprove}
                onChange={e => setAutoApprove(Number(e.target.value))}
              >
                <option value={1}>Full</option>
                <option value={2}>No Edits</option>
                <option value={0}>None</option>
              </select>
            </div>}
            <div className="modal-field">
              <label className="modal-label" htmlFor="ns-cli">CLI Type</label>
              <select
                id="ns-cli"
                className="modal-select"
                value={cliType}
                onChange={e => setCliType(e.target.value)}
              >
                <option value="claude">Claude Code</option>
                {geminiEnabled === true && <option value="gemini">Gemini CLI</option>}
                {antigravityEnabled === true && <option value="antigravity">Antigravity CLI (Google account)</option>}
                <option value="codex">Codex CLI</option>
                <option value="opencode">Local model (OpenCode · GPU)</option>
                {unionAlphaEnabled === true && (
                  <option value="opencode-cloud">Union Alpha (OpenCode · free cloud)</option>
                )}
              </select>
            </div>
          </div>

          {cliType === 'gemini' && (
            <p className="modal-hint">Gemini uses its own terminal approval prompts. Open Terminal for sign-in, setup, or launch errors.</p>
          )}
          {cliType === 'antigravity' && (
            <p className="modal-hint">Antigravity uses Google account sign-in and its own terminal approval prompts. Sign in through Control Center Terminal, or use SSH on remote hosts, as the same OS user running Control Center. You can leave the initial prompt empty; the launch stays pending until its first turn. Open Terminal for approval prompts after sign-in.</p>
          )}
          {cliType === 'opencode' && (
            <p className="modal-hint">One local GPU session at a time. Its permissions come from the selected OpenCode profile; pause it from the session card to release the GPU.</p>
          )}
          {cliType === 'opencode-cloud' && (
            <p className="modal-hint">
              Keyless temporary cloud preview via OpenCode ({unionAlphaModel || 'opencode/union-alpha'}). It does not start or reserve the local GPU; permission prompts appear in its terminal.
            </p>
          )}

          {cliType === 'claude' && (
            <div className="modal-field">
              <label className="modal-label" htmlFor="ns-autocompact">
                Auto-compact window
                <span className="modal-hint"> — compact earlier to keep context fresh</span>
              </label>
              <select
                id="ns-autocompact"
                className="modal-select"
                value={autocompact}
                onChange={e => setAutocompact(e.target.value)}
              >
                <option value="">{serverAutocompactLabel}</option>
                <option value="100000">100k tokens (most aggressive)</option>
                <option value="200000">200k tokens</option>
                <option value="300000">300k tokens</option>
                <option value="500000">500k tokens</option>
                <option value="750000">750k tokens</option>
                <option value="1000000">1M tokens (no early compaction)</option>
              </select>
            </div>
          )}
          {cliType === 'codex' && (
            <div className="modal-field">
              <label className="modal-label" htmlFor="ns-compactat">
                Auto-compact at
                <span className="modal-hint"> — Codex compacts itself around 87%, so pick lower to act first</span>
              </label>
              <select
                id="ns-compactat"
                className="modal-select"
                value={compactAt}
                onChange={e => setCompactAt(Number(e.target.value))}
              >
                <option value={0}>Off</option>
                {CODEX_COMPACT_LEVELS.map(v => (
                  <option key={v} value={v}>{v}% of context</option>
                ))}
              </select>
            </div>
          )}

        </div>

        <div className="modal-footer">
          <button className="modal-btn modal-btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="modal-btn modal-btn-primary"
            onClick={handleLaunch}
            disabled={launching || !label.trim() || (cliType === 'gemini' && geminiEnabled !== true) || (cliType === 'antigravity' && antigravityEnabled !== true)}
          >
            {launching ? 'Launching...' : 'Launch'}
          </button>
        </div>
      </div>
    </div>
  );
}
