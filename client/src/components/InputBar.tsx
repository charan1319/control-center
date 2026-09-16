import { useRef, useEffect, useCallback, useState } from 'react';
import { api } from '../api';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useToast } from './Toast';
import type { ScheduledMessage } from '../types';
import './InputBar.css';

interface InputBarProps {
  sessionId: string;
  mode: 'transcript' | 'terminal';
  terminalWs?: WebSocket | null;
  onSendMessage?: (text: string) => void;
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

export function InputBar({ sessionId, mode, terminalWs, onSendMessage, cliType, autoContinue, onAutoContinueChange }: InputBarProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<Array<{ path: string; name: string; size: number }>>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleMode, setScheduleMode] = useState<'at' | 'after_reset'>(cliType === 'claude' ? 'after_reset' : 'at');
  const [scheduleAt, setScheduleAt] = useState('');
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([]);
  const [continuationMessage, setContinuationMessage] = useState('Continue from where you left off. First check for interrupted agents, jobs, and partial edits, then resume incomplete work without duplicating completed work.');
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const spaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spaceHeldRef = useRef(false);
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

  // Deliver a line of text. In terminal mode the terminal socket is preferred;
  // while it is connecting or has dropped, the tmux paste path delivers it
  // instead of the text silently vanishing.
  const sendText = useCallback((text: string) => {
    if (mode === 'terminal') {
      if (terminalWs && terminalWs.readyState === WebSocket.OPEN) {
        terminalWs.send(JSON.stringify({ type: 'input', data: text + '\n' }));
      } else {
        api.sendInput(sessionId, text).catch(err => showToast(`Failed to send: ${err instanceof Error ? err.message : String(err)}`, 'error'));
      }
    } else if (onSendMessage) {
      onSendMessage(text);
    }
  }, [mode, terminalWs, sessionId, onSendMessage, showToast]);

  // Voice: send through the same pipeline as typed input
  const voiceSend = useCallback((text: string) => sendText(text), [sendText]);

  const {
    isListening, isSupported,
    transcript: voiceTranscript, interimText,
    toggle: toggleVoice, clearTranscript
  } = useVoiceInput({ onSend: voiceSend });

  // Focus textarea on mount — only for transcript mode.
  // In terminal mode, xterm.js should have focus for keyboard input.
  useEffect(() => {
    if (mode === 'transcript') {
      textareaRef.current?.focus();
    }
  }, [mode]);

  // Sync voice transcript into the textarea while listening
  useEffect(() => {
    if (isListening) {
      setValue(voiceTranscript);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 80) + 'px';
      }
    }
  }, [isListening, voiceTranscript]);

  // Stop voice when session changes (InputBar stays mounted across session switches)
  const prevSessionRef = useRef(sessionId);
  useEffect(() => {
    if (sessionId !== prevSessionRef.current) {
      prevSessionRef.current = sessionId;
      if (isListening) toggleVoice();
      setScheduleOpen(false);
      setScheduled([]);
      setScheduleMode(cliType === 'claude' ? 'after_reset' : 'at');
    }
  }, [sessionId, cliType, isListening, toggleVoice]);

  // Auto-grow textarea
  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(e.target.value);
    const ta = e.target;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 80) + 'px';
  }, []);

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
    const usable = files.filter(f => f && f.size > 0);
    if (!usable.length) return;
    setUploading(true);
    for (const file of usable) {
      try {
        const saved = await api.uploadAttachment(sessionId, file);
        setAttachments(prev => [...prev, saved]);
      } catch (err) {
        showToast(`Could not attach ${file.name}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    }
    setUploading(false);
    textareaRef.current?.focus();
  }, [sessionId, showToast]);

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

  const handleSend = useCallback(() => {
    const text = value.trim();
    if (!text && attachments.length === 0) return;
    // Each path on its own line, labelled, so the agent knows to open it.
    const lines = attachments.map(a => `Attached file: ${a.path}`);
    const message = [text, ...lines].filter(Boolean).join('\n');
    sendText(message);
    setValue('');
    setAttachments([]);
    if (isListening) clearTranscript();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [value, attachments, sendText, isListening, clearTranscript]);

  const composedMessage = useCallback(() => {
    const text = value.trim();
    const lines = attachments.map(a => `Attached file: ${a.path}`);
    return [text, ...lines].filter(Boolean).join('\n');
  }, [value, attachments]);

  const handleSchedule = useCallback(async () => {
    const message = composedMessage();
    if (!message) return;
    setScheduleBusy(true);
    try {
      if (scheduleMode === 'at') {
        if (!scheduleAt) throw new Error('Choose a date and time');
        await api.scheduleMessage(sessionId, { text: message, sendAt: new Date(scheduleAt).toISOString() });
      } else {
        await api.scheduleMessage(sessionId, { text: message, afterLimitReset: true });
      }
      setValue('');
      setAttachments([]);
      await refreshScheduled();
      showToast('Message scheduled', 'success');
    } catch (err) {
      showToast(`Could not schedule: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setScheduleBusy(false);
    }
  }, [composedMessage, scheduleMode, scheduleAt, sessionId, refreshScheduled, showToast]);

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
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }
    // Space hold: activate voice when input is empty, not already listening, first press only
    if (e.key === ' ' && !e.repeat && !isListening && value.trim() === '') {
      spaceHeldRef.current = true;
      spaceTimerRef.current = setTimeout(() => {
        if (spaceHeldRef.current) {
          setValue(''); // Clear accumulated spaces from the hold
          toggleVoice();
          spaceHeldRef.current = false;
        }
      }, 2000);
    }
  }, [handleSend, isListening, value, toggleVoice]);

  const handleKeyUp = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === ' ') {
      spaceHeldRef.current = false;
      if (spaceTimerRef.current) {
        clearTimeout(spaceTimerRef.current);
        spaceTimerRef.current = null;
      }
    }
  }, []);

  // Cleanup space timer on unmount
  useEffect(() => {
    return () => {
      if (spaceTimerRef.current) clearTimeout(spaceTimerRef.current);
    };
  }, []);

  // Quick action handlers
  const handleCtrlC = useCallback(() => sendRaw('\x03'), [sendRaw]);
  const handleCtrlB = useCallback(() => sendRaw('\x02\x02'), [sendRaw]);
  const handleTab = useCallback(() => sendRaw('\t'), [sendRaw]);
  const handleUp = useCallback(() => sendRaw('\x1b[A'), [sendRaw]);
  const handleDown = useCallback(() => sendRaw('\x1b[B'), [sendRaw]);

  // Phones: the 16px field is one line wide (~28 characters); the Space hint
  // would wrap and clip, and the mic button is the discoverable path there.
  const isPhone = useMediaQuery('(max-width: 767px)');
  const placeholder = isListening
    ? (isPhone ? 'Listening\u2026' : 'Listening\u2026 say "send message" to send')
    : mode === 'terminal'
      ? (isPhone ? 'Type here\u2026' : 'Type or hold Space to dictate\u2026')
      : (isPhone ? 'Send input\u2026' : 'Send input or hold Space to dictate\u2026');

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
            <button type="button" onClick={handleSchedule} disabled={scheduleBusy || (!value.trim() && attachments.length === 0)}>
              Schedule current message
            </button>
          </div>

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
        <button type="button" onClick={handleCtrlC} title="Send Ctrl+C (interrupt)" aria-label="Send Ctrl+C (interrupt)">Ctrl+C</button>
        <button type="button" onClick={handleCtrlB} title="Send Ctrl+B (tmux prefix)" aria-label="Send Ctrl+B (tmux prefix)">Ctrl+B</button>
        <button type="button" onClick={handleTab} title="Send Tab" aria-label="Send Tab">Tab</button>
        <button type="button" onClick={handleUp} title="Send Arrow Up" aria-label="Send Arrow Up">{'\u2191'}</button>
        <button type="button" onClick={handleDown} title="Send Arrow Down" aria-label="Send Arrow Down">{'\u2193'}</button>
      </div>
      {isListening && interimText && (
        <div className="voice-interim" aria-live="polite">{interimText}</div>
      )}
      {(attachments.length > 0 || uploading) && (
        <div className="input-bar-attachments" aria-label="Attached files">
          {attachments.map(a => (
            <span key={a.path} className="input-attachment" title={a.path}>
              {a.name.replace(/^\d+-/, '')}
              <button
                type="button"
                onClick={() => setAttachments(prev => prev.filter(x => x.path !== a.path))}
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
          onClick={() => fileInputRef.current?.click()}
          title="Attach an image or file — the agent opens it from disk"
          aria-label="Attach a file"
        >
          <PaperclipIcon />
        </button>
        <button
          type="button"
          className={`input-bar-schedule${scheduleOpen ? ' active' : ''}`}
          onClick={toggleSchedule}
          title="Schedule this message or configure automatic continuation"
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
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          placeholder={placeholder}
          aria-label="Message to session"
        />
        {isSupported && (
          <button
            type="button"
            className={`input-bar-mic${isListening ? ' listening' : ''}`}
            onClick={toggleVoice}
            title={isListening ? 'Stop voice input' : 'Start voice input (or hold Space)'}
            aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
            aria-pressed={isListening}
          >
            {isListening ? <StopIcon /> : <MicIcon />}
          </button>
        )}
        <button type="button" className="input-bar-send" onClick={handleSend}>
          Send
        </button>
      </div>
    </>
  );
}
