import { useEffect } from 'react';

// Escape closes one layer at a time. Every overlay (modal, panel, scrollback,
// the detail panel itself) registers a handler; only the most recently
// mounted one — the topmost layer — reacts to a keypress. Before this, every
// layer listened on window independently, so Escape inside an Edit modal also
// closed the session panel behind it.
type Handler = (e: KeyboardEvent) => void;
const stack: Handler[] = [];
let listening = false;

function ensureListener() {
  if (listening) return;
  listening = true;
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || stack.length === 0) return;
    stack[stack.length - 1](e);
  });
}

export function useEscape(onEscape: (() => void) | null | undefined, active = true) {
  useEffect(() => {
    if (!onEscape || !active) return;
    ensureListener();
    const handler: Handler = (e) => {
      e.preventDefault();
      onEscape();
    };
    stack.push(handler);
    return () => {
      const i = stack.lastIndexOf(handler);
      if (i !== -1) stack.splice(i, 1);
    };
  }, [onEscape, active]);
}
