import { useRef, useEffect, useCallback, useState } from 'react';
import { api } from '../api';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useToast } from './Toast';
import './InputBar.css';

interface InputBarProps {
  sessionId: string;
  mode: 'transcript' | 'terminal';
  terminalWs?: WebSocket | null;
  onSendMessage?: (text: string) => void;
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

function StopIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <rect x="4" y="4" width="16" height="16" rx="2"/>
    </svg>
  );
}

export function InputBar({ sessionId, mode, terminalWs, onSendMessage }: InputBarProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState('');
  const spaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spaceHeldRef = useRef(false);
  const { showToast } = useToast();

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
    }
  }, [sessionId, isListening, toggleVoice]);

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

  const handleSend = useCallback(() => {
    const text = value.trim();
    if (!text) return;
    sendText(text);
    setValue('');
    if (isListening) clearTranscript();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }, [value, sendText, isListening, clearTranscript]);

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
      <div className="input-bar">
        <textarea
          ref={textareaRef}
          className="input-bar-textarea"
          rows={1}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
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
