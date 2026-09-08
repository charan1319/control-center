import { useRef, useEffect, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { useEscape } from '../hooks/useEscape';
import './TerminalView.css';

// Standard xterm-256color palette — matches what Claude Code expects.
// Claude Code uses \e[40m (black bg) behind user input, which must be
// near-invisible on the dark background. Catppuccin's black (#45475a)
// was too bright, creating a visible muddy highlight.
const TERM_THEME = {
  background: '#11111b',
  foreground: '#cdd6f4',
  cursor: '#f5e0dc',
  selectionBackground: '#45475a',
  selectionForeground: '#cdd6f4',
  black: '#181825',
  red: '#f38ba8',
  green: '#a6e3a1',
  yellow: '#f9e2af',
  blue: '#89b4fa',
  magenta: '#cba6f7',
  cyan: '#94e2d5',
  white: '#cdd6f4',
  brightBlack: '#585b70',
  brightRed: '#f38ba8',
  brightGreen: '#a6e3a1',
  brightYellow: '#f9e2af',
  brightBlue: '#89b4fa',
  brightMagenta: '#f5c2e7',
  brightCyan: '#94e2d5',
  brightWhite: '#ffffff',
};

const TERM_FONT = '"Fira Code", "Cascadia Code", "JetBrains Mono", "SF Mono", monospace';

// Build standard 256-color palette with a brighter user message highlight.
// Claude Code uses 48;5;237 for submitted user message backgrounds.
// Standard 237 = #3a3a3a which is too subtle on our #11111b bg.
function buildExtendedPalette(): string[] {
  const palette: string[] = [];
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++)
      for (let b = 0; b < 6; b++)
        palette.push(`#${[r, g, b].map(c => (c ? c * 40 + 55 : 0).toString(16).padStart(2, '0')).join('')}`);
  for (let i = 0; i < 24; i++) {
    const v = i * 10 + 8;
    palette.push(`#${v.toString(16).padStart(2, '0').repeat(3)}`);
  }
  // Brighten index 237: #3a3a3a → #313244 (Catppuccin surface0, visible but not jarring)
  palette[237 - 16] = '#45475a';
  return palette;
}
const EXTENDED_PALETTE = buildExtendedPalette();


interface TerminalViewProps {
  sessionId: string;
  tmuxTarget: string;
  onWsReady?: (ws: WebSocket | null) => void;
}

export function TerminalView({ sessionId, tmuxTarget, onWsReady }: TerminalViewProps) {
  const liveContainerRef = useRef<HTMLDivElement>(null);
  const scrollbackContainerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const scrollbackTermRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const scrollbackFitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected' | 'error'>('connecting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Bumping this re-runs the connection effect (automatic retry with backoff,
  // or the user's Reconnect button). The terminal is rebuilt and the server
  // replays its scrollback on attach, so nothing visible is lost.
  const [connectAttempt, setConnectAttempt] = useState(0);
  const reconnectDelay = useRef(1000);
  const [showScrollback, setShowScrollback] = useState(false);
  const scrollbackFetching = useRef(false);
  const scrollbackLastFail = useRef(0);

  // Batched writes
  const writeBuf = useRef('');
  const writeRaf = useRef(0);
  const flushWrites = useCallback(() => {
    const term = termRef.current;
    if (term && writeBuf.current) term.write(writeBuf.current);
    writeBuf.current = '';
    writeRaf.current = 0;
  }, []);
  const batchWrite = useCallback((data: string) => {
    writeBuf.current += data;
    if (!writeRaf.current) writeRaf.current = requestAnimationFrame(flushWrites);
  }, [flushWrites]);

  const exitScrollback = useCallback(() => {
    setShowScrollback(false);
    // Clean up scrollback terminal
    if (scrollbackTermRef.current) {
      scrollbackTermRef.current.dispose();
      scrollbackTermRef.current = null;
    }
    if (scrollbackFitRef.current) scrollbackFitRef.current = null;
    requestAnimationFrame(() => {
      try { fitRef.current?.fit(); } catch {}
      termRef.current?.focus();
    });
  }, []);

  // Enter scrollback: fetch raw PTY buffer, render in a second xterm.js instance
  const enterScrollback = useCallback(async () => {
    if (scrollbackFetching.current || showScrollback) return;
    if (Date.now() - scrollbackLastFail.current < 5000) return;
    scrollbackFetching.current = true;
    try {
      // Try PTY scrollback buffer first (complete stream for sessions launched from dashboard)
      // Fall back to tmux capture for sessions that predate the headless capture
      let data: string | null = null;
      const sbRes = await fetch(`/api/sessions/${sessionId}/scrollback`, {
        signal: AbortSignal.timeout(4000),
      }).catch(() => null);
      if (sbRes?.ok) {
        const json = await sbRes.json();
        if (json.data && json.data.length > 100) data = json.data;
      }
      if (!data) {
        // Fallback: tmux capture (plain text, less perfect but better than nothing)
        const capRes = await fetch(`/api/sessions/${sessionId}/terminal-capture`, {
          signal: AbortSignal.timeout(4000),
        }).catch(() => null);
        if (capRes?.ok) {
          const json = await capRes.json();
          if (json.text?.trim()) data = json.text.replace(/\n/g, '\r\n');
        }
      }
      if (!data) { scrollbackLastFail.current = Date.now(); return; }

      setShowScrollback(true);

      // Create scrollback terminal on next frame (after container is visible)
      requestAnimationFrame(() => {
        const container = scrollbackContainerRef.current;
        if (!container) return;

        const sbTerm = new Terminal({
          fontFamily: TERM_FONT,
          fontSize: window.innerWidth < 640 ? 12 : 14,
          theme: { ...TERM_THEME, extendedAnsi: EXTENDED_PALETTE },
          cursorBlink: false,
          disableStdin: true,
          scrollback: 50000,
        });
        scrollbackTermRef.current = sbTerm;

        const sbFit = new FitAddon();
        scrollbackFitRef.current = sbFit;
        sbTerm.loadAddon(sbFit);
        try { sbTerm.loadAddon(new WebLinksAddon()); } catch {}

        container.innerHTML = '';
        sbTerm.open(container);
        requestAnimationFrame(() => {
          try { sbFit.fit(); } catch {}
          // Write the raw PTY output stream — xterm.js renders all ANSI correctly
          sbTerm.write(data, () => {
            sbTerm.scrollToBottom();
          });
        });
      });
    } catch {
      scrollbackLastFail.current = Date.now();
    } finally {
      scrollbackFetching.current = false;
    }
  }, [sessionId, showScrollback]);

  // Held in a ref so the wheel handler installed once with the terminal always
  // calls the current one, without the terminal being torn down and rebuilt
  // every time this callback is re-made.
  const enterScrollbackRef = useRef<(() => void) | null>(null);
  useEffect(() => { enterScrollbackRef.current = enterScrollback; }, [enterScrollback]);

  // Escape leaves scrollback (topmost layer while it is shown); typing anything
  // else does too, except keys used to move around or to reach other controls.
  useEscape(exitScrollback, showScrollback);
  useEffect(() => {
    if (!showScrollback) return;
    const passThrough = new Set(['Shift', 'Control', 'Alt', 'Meta', 'Escape', 'Tab',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
    const handler = (e: KeyboardEvent) => {
      if (passThrough.has(e.key)) return;
      exitScrollback();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showScrollback, exitScrollback]);

  useEffect(() => {
    const container = liveContainerRef.current;
    if (!container) return;
    let closedByUs = false; // unmount or a fatal server message: do not reconnect
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    setStatus('connecting');
    setErrorMessage(null);

    const term = new Terminal({
      fontFamily: TERM_FONT,
      fontSize: window.innerWidth < 640 ? 12 : 14,
      cursorBlink: true,
      scrollback: 10000,
    });
    termRef.current = term;

    const fitAddon = new FitAddon();
    fitRef.current = fitAddon;
    term.loadAddon(fitAddon);
    try { term.loadAddon(new WebLinksAddon()); } catch {}
    term.open(container);

    // An agent's TUI draws on the alternate screen buffer, which has no
    // scrollback, and xterm.js answers a wheel event on such a buffer by
    // synthesizing one Up/Down arrow per line scrolled and sending it to the
    // application — xterm's alternateScroll behaviour, unconditional in 5.5.
    // In a full-screen agent that types arrow keys at it: scrolling over a
    // permission or trust dialog moves the selection, so an idle flick of the
    // wheel can change the answer. Nothing here is scrollable anyway; the real
    // history lives in the PTY buffer behind the History button.
    //
    // So: swallow the wheel while there is nothing to scroll, and treat a
    // scroll up — which is someone asking to see what came before — as a
    // request for exactly that view. Returning false stops xterm handling it.
    term.attachCustomWheelEventHandler(ev => {
      if (term.buffer.active.type !== 'alternate') return true; // a plain shell scrolls normally
      if (ev.deltaY < 0) enterScrollbackRef.current?.();
      return false;
    });

    term.options.theme = { ...TERM_THEME, extendedAnsi: EXTENDED_PALETTE };
    // Force default foreground to white via OSC 10 — theme.foreground doesn't work in xterm.js 5.5
    term.write('\x1b]10;#cdd6f4\x07');
    requestAnimationFrame(() => { try { fitAddon.fit(); } catch {} });

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws/terminal/${sessionId}`);
    wsRef.current = ws;

    ws.onopen = () => {
      reconnectDelay.current = 1000;
      setStatus('connected');
      onWsReady?.(ws);
      try {
        // Only report a size the container could actually be measured for;
        // a fit while unmeasurable would send xterm's 80x24 default and shrink
        // the shared tmux client for everyone attached.
        if (fitAddon.proposeDimensions()) {
          fitAddon.fit();
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
        // Force-set default foreground via OSC 10 — overrides any color state from scrollback replay
        term.write('\x1b]10;rgb:ff/ff/ff\x1b\\');
        term.focus();
      } catch {}
    };
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'output' && msg.data) batchWrite(msg.data);
        else if (msg.type === 'error') {
          // The server refused the attach (no tmux, session stopped): retrying
          // automatically would only repeat the refusal.
          closedByUs = true;
          setErrorMessage(String(msg.message || 'Terminal unavailable'));
          setStatus('error');
        }
      } catch { batchWrite(event.data); }
    };
    ws.onerror = () => { /* onclose follows and decides */ };
    ws.onclose = () => {
      onWsReady?.(null);
      if (closedByUs) return;
      setStatus('disconnected');
      reconnectTimer = setTimeout(() => setConnectAttempt(a => a + 1), reconnectDelay.current);
      reconnectDelay.current = Math.min(reconnectDelay.current * 2, 15_000);
    };

    const inputDisposable = term.onData((data) => {
      const w = wsRef.current;
      if (w && w.readyState === WebSocket.OPEN) w.send(JSON.stringify({ type: 'input', data }));
    });

    // Scroll interception
    const wheelHandler = (e: WheelEvent) => {
      if (!term) return;
      if (term.buffer.active.type !== 'normal') {
        if (e.deltaY < 0) {
          e.preventDefault();
          e.stopPropagation();
          enterScrollback();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const lines = e.deltaMode === 0 ? Math.round(e.deltaY / 8) : Math.sign(e.deltaY) * 3;
      if (lines !== 0) term.scrollLines(lines);
    };
    container.addEventListener('wheel', wheelHandler, { passive: false, capture: true });

    let touchStartY = 0;
    const touchStart = (e: TouchEvent) => { touchStartY = e.touches[0].clientY; };
    const touchMove = (e: TouchEvent) => {
      if (!term) return;
      if (term.buffer.active.type !== 'normal') {
        if (touchStartY - e.touches[0].clientY > 30) { e.preventDefault(); enterScrollback(); }
        return;
      }
      e.preventDefault();
      const dy = touchStartY - e.touches[0].clientY;
      touchStartY = e.touches[0].clientY;
      const lines = Math.round(dy / 18);
      if (lines !== 0) term.scrollLines(lines);
    };
    container.addEventListener('touchstart', touchStart, { passive: true });
    container.addEventListener('touchmove', touchMove, { passive: false });

    let resizeTimer: ReturnType<typeof setTimeout>;
    const resizeObserver = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        try { fitAddon.fit(); } catch {}
        const w = wsRef.current;
        if (w && w.readyState === WebSocket.OPEN) {
          try { w.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })); } catch {}
        }
      }, 150);
    });
    resizeObserver.observe(container);

    return () => {
      closedByUs = true;
      clearTimeout(reconnectTimer);
      clearTimeout(resizeTimer);
      cancelAnimationFrame(writeRaf.current);
      writeBuf.current = '';
      container.removeEventListener('wheel', wheelHandler, { capture: true } as EventListenerOptions);
      container.removeEventListener('touchstart', touchStart);
      container.removeEventListener('touchmove', touchMove);
      resizeObserver.disconnect();
      inputDisposable.dispose();
      ws.close();
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      if (scrollbackTermRef.current) { scrollbackTermRef.current.dispose(); scrollbackTermRef.current = null; }
      onWsReady?.(null);
    };
  }, [sessionId, connectAttempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const retry = useCallback(() => {
    reconnectDelay.current = 1000;
    setConnectAttempt(a => a + 1);
  }, []);

  // The live container stays mounted in every state: the connection effect
  // needs it, so Retry after an error would find nothing to attach to otherwise.
  return (
    <div className="terminal-view">
      {status === 'error' && (
        <div className="terminal-error" role="alert">
          {errorMessage || `Failed to connect to terminal for ${tmuxTarget}. Is the tmux session still running?`}
          {' '}
          <button type="button" onClick={retry}>Retry</button>
        </div>
      )}
      {status === 'connecting' && (
        <div className="terminal-connecting" role="status">
          <div className="terminal-connecting-spinner" aria-hidden="true" />
          Connecting to terminal...
        </div>
      )}
      {status === 'disconnected' && (
        <div className="terminal-notice" role="status">
          Terminal disconnected — reconnecting…
          <button type="button" onClick={retry}>Reconnect now</button>
        </div>
      )}
      {status === 'connected' && !showScrollback && (
        <button type="button" className="terminal-history-btn" onClick={enterScrollback} aria-label="View terminal history">
          History
        </button>
      )}

      {/* Scrollback — second xterm.js instance, renders raw PTY output identically */}
      <div
        className="terminal-container terminal-scrollback"
        ref={scrollbackContainerRef}
        style={{ display: showScrollback ? undefined : 'none' }}
      />

      {/* Live terminal. Kept in the layout (only invisible) while connecting so
          xterm can measure the real size before the first resize is sent. */}
      <div
        className="terminal-container"
        ref={liveContainerRef}
        onClick={() => termRef.current?.focus()}
        style={{
          display: showScrollback ? 'none' : undefined,
          visibility: status === 'connected' ? undefined : 'hidden',
        }}
      />
    </div>
  );
}
