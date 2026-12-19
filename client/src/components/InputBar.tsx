import { useRef, useEffect, useCallback, useState } from 'react';
import { api } from '../api';
import type { SendInputOptions } from '../api';
import { usePersistentSessionDraft } from '../hooks/usePersistentSessionDraft';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useToast } from './Toast';
import type { ScheduledMessage } from '../types';
import type { VoiceDraftBinding } from '../persistence.js';
import { MAX_DRAFT_ATTACHMENTS, MAX_DRAFT_TEXT_LENGTH } from '../persistence.js';
import './InputBar.css';

interface InputBarProps {
  sessionId: string;
  mode: 'transcript' | 'terminal';
  terminalWs?: WebSocket | null;
  tmuxTarget: string | null;
  onSendMessage?: (text: string, options?: SendInputOptions) => Promise<void>;
  cliType?: string;
  autoContinue?: number;
  onAutoContinueChange?: (enabled: boolean) => Promise<void>;
}

function MicIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
      <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
      <line x1="12" y1="19" x2="12" y2="23"/>
      <line x1="8" y1="23" x2="16" y2="23"/>
    </svg>
  );
}

function PaperclipIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <rect x="4" y="4" width="16" height="16" rx="2"/>
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function appendDictation(draft: string, dictated: string): string {
  const clean = dictated.trim();
  if (!clean) return draft;
  if (!draft) return clean;
  return `${draft}${/\s$/.test(draft) ? '' : ' '}${clean}`;
}

export function InputBar({ sessionId, mode, terminalWs, tmuxTarget, onSendMessage, cliType, autoContinue, onAutoContinueChange }: InputBarProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { draft, draftRef, updateDraft, clearIfUnchanged } = usePersistentSessionDraft(sessionId);
  const { text: value, attachments, voiceBinding } = draft;
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleMode, setScheduleMode] = useState<'at' | 'after_reset'>(cliType === 'claude' ? 'after_reset' : 'at');
  const [scheduleAt, setScheduleAt] = useState('');
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([]);
  const [continuationMessage, setContinuationMessage] = useState('Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.');
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const sendingRef = useRef(false);
  const uploadingRef = useRef(false);
  const activeVoiceContextRef = useRef<VoiceDraftBinding | null>(null);
  const { showToast } = useToast();

  const refreshScheduled = useCallback(async () => {
    const result = await api.getScheduledMessages(sessionId);
    setScheduled(result.messages);
  }, [sessionId]);

  const toggleSchedule = useCallback(async () => {
    const opening = !scheduleOpen;
    setScheduleOpen(opening);
    if (!opening) return;
    try {
      const [jobs, setting] = await Promise.all([
        api.getScheduledMessages(sessionId),
        api.getContinuationSetting(),
      ]);
      setScheduled(jobs.messages);
      setContinuationMessage(setting.message);
    } catch (err) {
      showToast(`Could not load schedules: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [scheduleOpen, sessionId, showToast]);

  useEffect(() => {
    if (!scheduleOpen) return;
    const timer = window.setInterval(() => { refreshScheduled().catch(() => {}); }, 5_000);
    return () => window.clearInterval(timer);
  }, [scheduleOpen, refreshScheduled]);

  // Dictated drafts always use the guarded REST path, even while the terminal
  // tab is active. Typed terminal input retains its existing socket path.
  const sendText = useCallback(async (text: string, options?: SendInputOptions): Promise<void> => {
    if (options?.source === 'voice') {
      const info = await api.getInfo();
      if (info.voiceInputGuard !== true) {
        throw new Error('Voice delivery is unavailable until the server voice guard is active. The draft was kept.');
      }
      if (onSendMessage) await onSendMessage(text, options);
      else await api.sendInput(sessionId, text, options);
      return;
    }

    if (mode === 'terminal') {
      if (terminalWs && terminalWs.readyState === WebSocket.OPEN) {
        terminalWs.send(JSON.stringify({ type: 'input', data: text + '\n' }));
      } else {
        await api.sendInput(sessionId, text);
      }
    } else if (onSendMessage) {
      await onSendMessage(text);
    } else {
      await api.sendInput(sessionId, text);
    }
  }, [mode, terminalWs, sessionId, onSendMessage]);

  const handleVoiceFinal = useCallback((text: string) => {
    const voiceContext = activeVoiceContextRef.current;
    if (!text.trim() || !voiceContext) return;
    if (appendDictation(draftRef.current.text, text).length > MAX_DRAFT_TEXT_LENGTH) {
      showToast('The draft is at its 200,000 character limit. The latest dictated text was not added.', 'error');
      return;
    }
    updateDraft(current => ({
      text: appendDictation(current.text, text),
      attachments: current.attachments,
      voiceBinding: current.voiceBinding ?? voiceContext,
    }));
    window.requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 80) + 'px';
    });
  }, [draftRef, showToast, updateDraft]);

  const {
    status: voiceStatus,
    isActive: isVoiceActive,
    isListening,
    isSupported: isVoiceSupported,
    isSecureContext,
    interimText,
    error: voiceError,
    toggle: toggleVoice,
    abort: abortVoice,
    clearError: clearVoiceError,
  } = useVoiceInput({ onFinalTranscript: handleVoiceFinal });

  const handleToggleVoice = useCallback(() => {
    if (!isVoiceActive) {
      if (!tmuxTarget) return;
      activeVoiceContextRef.current = { sessionId, tmuxTarget };
    }
    toggleVoice();
  }, [isVoiceActive, tmuxTarget, sessionId, toggleVoice]);

  useEffect(() => {
    if (!isVoiceActive) activeVoiceContextRef.current = null;
  }, [isVoiceActive]);

  // Focus textarea on mount — only for transcript mode.
  // In terminal mode, xterm.js should have focus for keyboard input.
  useEffect(() => {
    if (mode === 'transcript') {
      textareaRef.current?.focus();
    }
  }, [mode]);

  // Abort recognition when its destination or visible tab changes. The hook
  // invalidates the old instance before aborting, so late callbacks are ignored.
  const previousVoiceContextRef = useRef({ sessionId, mode, tmuxTarget, cliType });
  useEffect(() => {
    const previous = previousVoiceContextRef.current;
    if (
      sessionId !== previous.sessionId
      || mode !== previous.mode
      || tmuxTarget !== previous.tmuxTarget
      || cliType !== previous.cliType
    ) {
      previousVoiceContextRef.current = { sessionId, mode, tmuxTarget, cliType };
      activeVoiceContextRef.current = null;
      abortVoice();
    }
    if (sessionId !== previous.sessionId) {
      setScheduleOpen(false);
      setScheduled([]);
      setScheduleMode(cliType === 'claude' ? 'after_reset' : 'at');
    }
  }, [sessionId, mode, tmuxTarget, cliType, abortVoice]);

  // Auto-grow textarea
  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (isVoiceActive) abortVoice();
    const text = e.target.value;
    updateDraft(current => ({
      text,
      attachments: current.attachments,
      voiceBinding: text.length === 0 ? null : current.voiceBinding,
    }));
    const ta = e.target;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 80) + 'px';
  }, [isVoiceActive, abortVoice, updateDraft]);

  // Raw keystrokes (Ctrl+C, Tab, arrows) only make sense through the terminal
  // socket; the paste path cannot carry them.
  const sendRaw = useCallback((data: string) => {
    if (mode === 'terminal') {
      if (terminalWs && terminalWs.readyState === WebSocket.OPEN) {
        terminalWs.send(JSON.stringify({ type: 'input', data }));
      } else {
        showToast('Terminal is not connected', 'error');
      }
    } else {
      api.sendInput(sessionId, data).catch(err => showToast(`Failed to send: ${err instanceof Error ? err.message : String(err)}`, 'error'));
    }
  }, [mode, terminalWs, sessionId, showToast]);

  // Attachments: the file is uploaded when you add it, and the message carries
  // the path it was saved to. Nothing binary travels through the tmux pane.
  const addFiles = useCallback(async (files: File[]) => {
    if (sendingRef.current || uploadingRef.current) return;
    const remaining = Math.max(0, MAX_DRAFT_ATTACHMENTS - draftRef.current.attachments.length);
    const candidates = files.filter(f => f && f.size > 0);
    const usable = candidates.slice(0, remaining);
    if (candidates.length > remaining) {
      showToast(`A draft can contain up to ${MAX_DRAFT_ATTACHMENTS} attachments. Extra files were not uploaded.`, 'error');
    }
    if (!usable.length) return;
    uploadingRef.current = true;
    setUploading(true);
    try {
      for (const file of usable) {
        try {
          const saved = await api.uploadAttachment(sessionId, file);
          // updateDraft is bound to this render's sessionId, so a late upload
          // remains with its original session even after a rapid panel switch.
          const next = updateDraft(current => ({
            text: current.text,
            attachments: [...current.attachments, saved],
            voiceBinding: current.voiceBinding,
          }));
          if (!next.attachments.some(attachment => attachment.path === saved.path)) {
            showToast(`A draft can contain up to ${MAX_DRAFT_ATTACHMENTS} attachments. ${file.name} was uploaded but could not be added to the draft.`, 'error');
          }
        } catch (err) {
          showToast(`Could not attach ${file.name}: ${err instanceof Error ? err.message : String(err)}`, 'error');
        }
      }
    } finally {
      uploadingRef.current = false;
      setUploading(false);
      textareaRef.current?.focus();
    }
  }, [draftRef, sessionId, showToast, updateDraft]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) {
      e.preventDefault(); // a pasted screenshot is a file, not text
      addFiles(files);
    }
  }, [addFiles]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    e.preventDefault();
    setDragging(false);
    addFiles(files);
  }, [addFiles]);

  const handleSend = useCallback(async () => {
    if (sendingRef.current || isVoiceActive || uploading) return;
    const sendingDraft = draftRef.current;
    const text = sendingDraft.text.trim();
    if (!text && sendingDraft.attachments.length === 0) return;
    // Each path on its own line, labelled, so the agent knows to open it.
    const lines = sendingDraft.attachments.map(a => `Attached file: ${a.path}`);
    const message = [text, ...lines].filter(Boolean).join(sendingDraft.voiceBinding ? ' ' : '\n');
    let options: SendInputOptions | undefined;
    if (sendingDraft.voiceBinding) {
      if (sendingDraft.voiceBinding.sessionId !== sessionId || sendingDraft.voiceBinding.tmuxTarget !== tmuxTarget) {
        showToast('This dictated draft belongs to a different session target. Clear it and dictate again.', 'error');
        return;
      }
      if (/[\u0000-\u001f\u007f]/.test(message)) {
        showToast('Dictated drafts must be a single line without tabs or control characters. The draft was kept for editing.', 'error');
        return;
      }
      options = { source: 'voice', expectedTmuxTarget: sendingDraft.voiceBinding.tmuxTarget };
    }

    sendingRef.current = true;
    setIsSending(true);
    try {
      await sendText(message, options);
      // A response from an older send must not erase edits made after it began
      // (including edits in a newly mounted view of this same session).
      if (clearIfUnchanged(sendingDraft.changeId)) {
        clearVoiceError();
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
      }
    } catch (err) {
      showToast(`Failed to send: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      sendingRef.current = false;
      setIsSending(false);
    }
  }, [draftRef, sessionId, tmuxTarget, sendText, isVoiceActive, uploading, clearIfUnchanged, clearVoiceError, showToast]);

  const handleSchedule = useCallback(async () => {
    const scheduledDraft = draftRef.current;
    if (scheduledDraft.voiceBinding) {
      showToast('Dictated drafts need a live session check when you press Send, so scheduling is unavailable.', 'error');
      return;
    }
    const text = scheduledDraft.text.trim();
    const lines = scheduledDraft.attachments.map(a => `Attached file: ${a.path}`);
    const message = [text, ...lines].filter(Boolean).join('\n');
    if (!message) return;
    setScheduleBusy(true);
    try {
      if (scheduleMode === 'at') {
        if (!scheduleAt) throw new Error('Choose a date and time');
        await api.scheduleMessage(sessionId, { text: message, sendAt: new Date(scheduleAt).toISOString() });
      } else {
        await api.scheduleMessage(sessionId, { text: message, afterLimitReset: true });
      }
      clearIfUnchanged(scheduledDraft.changeId);
      await refreshScheduled();
      showToast('Message scheduled', 'success');
    } catch (err) {
      showToast(`Could not schedule: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setScheduleBusy(false);
    }
  }, [draftRef, scheduleMode, scheduleAt, sessionId, clearIfUnchanged, refreshScheduled, showToast]);

  const handleCancelSchedule = useCallback(async (id: number) => {
    try {
      await api.cancelScheduledMessage(sessionId, id);
      await refreshScheduled();
    } catch (err) {
      showToast(`Could not cancel: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [sessionId, refreshScheduled, showToast]);

  const handleSaveContinuation = useCallback(async () => {
    setScheduleBusy(true);
    try {
      const saved = await api.setContinuationSetting(continuationMessage);
      setContinuationMessage(saved.message);
      await refreshScheduled();
      showToast('Continuation message saved', 'success');
    } catch (err) {
      showToast(`Could not save: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setScheduleBusy(false);
    }
  }, [continuationMessage, refreshScheduled, showToast]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  }, [handleSend]);

  // Quick action handlers
  const handleCtrlC = useCallback(() => sendRaw('\x03'), [sendRaw]);
  const handleCtrlB = useCallback(() => sendRaw('\x02\x02'), [sendRaw]);
  const handleTab = useCallback(() => sendRaw('\t'), [sendRaw]);
  const handleUp = useCallback(() => sendRaw('\x1b[A'), [sendRaw]);
  const handleDown = useCallback(() => sendRaw('\x1b[B'), [sendRaw]);

  // Keep the phone placeholder short enough to fit on one line.
  const isPhone = useMediaQuery('(max-width: 767px)');
  const placeholder = isVoiceActive
    ? (voiceStatus === 'requesting' ? 'Requesting microphone\u2026' : 'Listening\u2026')
    : mode === 'terminal' ? 'Type here\u2026' : (isPhone ? 'Send input\u2026' : 'Send input\u2026');
  const isVoiceCli = cliType === 'claude' || cliType === 'codex';
  const voiceUnavailableReason = !tmuxTarget
    ? 'Voice input needs a live Claude or Codex terminal target.'
    : !isSecureContext
      ? 'Voice input requires HTTPS (or localhost) so the browser can use the microphone.'
      : !isVoiceSupported
        ? 'Voice input is not available in this browser. Try a browser with Web Speech recognition support.'
        : null;
  const voiceStatusMessage = voiceError
    ?? (voiceStatus === 'requesting'
      ? 'Requesting microphone access\u2026'
      : voiceStatus === 'listening'
        ? 'Listening. Tap Stop, then review the draft and press Send.'
        : voiceUnavailableReason);
  const micLabel = voiceStatus === 'requesting'
    ? 'Cancel voice input request'
    : isListening ? 'Stop voice input' : 'Start voice input';
  const voiceDraftHasControlInput = !!voiceBinding && /[\u0000-\u001f\u007f]/.test(value);
  const voiceDraftDestinationChanged = !!voiceBinding
    && (voiceBinding.sessionId !== sessionId || voiceBinding.tmuxTarget !== tmuxTarget);

  return (
    <>
      {scheduleOpen && (
        <div className="schedule-panel" role="dialog" aria-label="Schedule a message">
          <div className="schedule-row">
            <label htmlFor={`schedule-when-${sessionId}`}>Send</label>
            <select id={`schedule-when-${sessionId}`} value={scheduleMode} onChange={e => setScheduleMode(e.target.value as 'at' | 'after_reset')}>
              {cliType === 'claude' && <option value="after_reset">1 minute after usage reset</option>}
              <option value="at">at an exact date and time…</option>
            </select>
            {scheduleMode === 'at' && (
              <input type="datetime-local" value={scheduleAt} onChange={e => setScheduleAt(e.target.value)} aria-label="Scheduled date and time" />
            )}
            <button type="button" onClick={handleSchedule} disabled={scheduleBusy || !!voiceBinding || (!value.trim() && attachments.length === 0)}>
              Schedule current message
            </button>
          </div>

          {voiceBinding && (
            <p className="voice-schedule-note" role="status">
              Dictated drafts need a live session check when you press Send, so scheduling is unavailable.
            </p>
          )}

          {cliType === 'claude' && (
            <div className="schedule-auto">
              <label className="schedule-toggle">
                <input
                  type="checkbox"
                  checked={autoContinue === 1}
                  onChange={e => onAutoContinueChange?.(e.target.checked)}
                />
                Continue automatically 1 minute after this session&apos;s usage limit resets
              </label>
              <div className="schedule-default">
                <textarea value={continuationMessage} onChange={e => setContinuationMessage(e.target.value)} rows={2} aria-label="Default continuation message" />
                <button type="button" onClick={handleSaveContinuation} disabled={scheduleBusy || !continuationMessage.trim()}>Save default</button>
              </div>
              <p>The default is shared by all sessions; the toggle applies only to this one.</p>
            </div>
          )}

          {scheduled.some(m => m.status === 'pending' || m.status === 'failed') && (
            <div className="schedule-list">
              {scheduled.filter(m => m.status === 'pending' || m.status === 'failed').map(m => (
                <div key={m.id} className={`schedule-item schedule-${m.status}`}>
                  <span>{m.kind === 'limit_reset' || m.after_limit_reset === 1 ? '1 minute after limit reset' : new Date(m.scheduled_for).toLocaleString()}</span>
                  <span title={m.message}>{m.status === 'failed' ? `Failed: ${m.last_error}` : m.message}</span>
                  {m.status === 'pending' && <button type="button" onClick={() => handleCancelSchedule(m.id)}>Cancel</button>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="input-bar-quick" role="group" aria-label="Quick keys">
        <button type="button" onClick={handleCtrlC} disabled={isVoiceActive || isSending} title="Send Ctrl+C (interrupt)" aria-label="Send Ctrl+C (interrupt)">Ctrl+C</button>
        <button type="button" onClick={handleCtrlB} disabled={isVoiceActive || isSending} title="Send Ctrl+B (tmux prefix)" aria-label="Send Ctrl+B (tmux prefix)">Ctrl+B</button>
        <button type="button" onClick={handleTab} disabled={isVoiceActive || isSending} title="Send Tab" aria-label="Send Tab">Tab</button>
        <button type="button" onClick={handleUp} disabled={isVoiceActive || isSending} title="Send Arrow Up" aria-label="Send Arrow Up">{'\u2191'}</button>
        <button type="button" onClick={handleDown} disabled={isVoiceActive || isSending} title="Send Arrow Down" aria-label="Send Arrow Down">{'\u2193'}</button>
      </div>
      {isVoiceActive && interimText && (
        <div className="voice-interim" aria-live="polite">{interimText}</div>
      )}
      {voiceBinding && !isVoiceActive && !voiceError && (
        <div className="voice-status voice-draft-status" role="status">
          {voiceDraftDestinationChanged
            ? 'This dictated draft belongs to a different session target. Clear it and dictate again.'
            : voiceDraftHasControlInput
            ? 'Dictated drafts must be a single line without tabs or control characters. Edit the draft before sending.'
            : 'Dictated draft: review it, then press Send. Scheduling is unavailable because delivery checks the live session.'}
        </div>
      )}
      {isVoiceCli && voiceStatusMessage && (
        <div id={`voice-status-${sessionId}`} className={`voice-status voice-status-${voiceStatus}`} role={voiceError ? 'alert' : 'status'}>
          {voiceStatusMessage}
        </div>
      )}
      {(attachments.length > 0 || uploading) && (
        <div className="input-bar-attachments" aria-label="Attached files">
          {attachments.map(a => (
            <span key={a.path} className="input-attachment" title={a.path}>
              {a.name.replace(/^\d+-/, '')}
              <button
                type="button"
                disabled={isSending}
                onClick={() => updateDraft(current => ({
                  text: current.text,
                  attachments: current.attachments.filter(x => x.path !== a.path),
                  voiceBinding: current.voiceBinding,
                }))}
                aria-label={`Remove ${a.name}`}
              >
                {'×'}
              </button>
            </span>
          ))}
          {uploading && <span className="input-attachment uploading">attaching…</span>}
        </div>
      )}
      <div
        className={`input-bar${dragging ? ' dragging' : ''}`}
        onDragOver={e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={e => { addFiles(Array.from(e.target.files || [])); e.target.value = ''; }}
        />
        <button
          type="button"
          className="input-bar-attach"
          disabled={isSending}
          onClick={() => fileInputRef.current?.click()}
          title="Attach an image or file — the agent opens it from disk"
          aria-label="Attach a file"
        >
          <PaperclipIcon />
        </button>
        <button
          type="button"
          className={`input-bar-schedule${scheduleOpen ? ' active' : ''}`}
          disabled={isSending || !!voiceBinding}
          onClick={toggleSchedule}
          title={voiceBinding ? 'Dictated drafts need a live session check when you press Send, so scheduling is unavailable' : 'Schedule this message or configure automatic continuation'}
          aria-label="Schedule a message"
          aria-expanded={scheduleOpen}
        >
          <ClockIcon />
        </button>
        <textarea
          ref={textareaRef}
          className="input-bar-textarea"
          rows={1}
          value={value}
          maxLength={MAX_DRAFT_TEXT_LENGTH}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          aria-label="Message to session"
          disabled={isSending}
        />
        {isVoiceCli && (
          <button
            type="button"
            className={`input-bar-mic ${voiceStatus}`}
            onClick={handleToggleVoice}
            disabled={isSending || (!isVoiceActive && !!voiceUnavailableReason)}
            title={voiceUnavailableReason ?? micLabel}
            aria-label={micLabel}
            aria-describedby={voiceStatusMessage ? `voice-status-${sessionId}` : undefined}
            aria-pressed={isVoiceActive}
          >
            {isVoiceActive ? <StopIcon /> : <MicIcon />}
          </button>
        )}
        <button
          type="button"
          className="input-bar-send"
          onClick={() => { void handleSend(); }}
          disabled={isSending || isVoiceActive || uploading || (!value.trim() && attachments.length === 0)}
        >
          {isSending ? 'Sending\u2026' : 'Send'}
        </button>
      </div>
    </>
  );
}
