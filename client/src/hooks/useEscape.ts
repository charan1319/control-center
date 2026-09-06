import { useEffect, useRef } from 'react';

// Escape closes one layer at a time. Every overlay (modal, panel, scrollback,
// the detail panel itself) registers a handler; only the most recently
// mounted one — the topmost layer — reacts to a keypress. Before this, every
// layer listened on window independently, so Escape inside an Edit modal also
// closed the session panel behind it.
//
// A layer's position is fixed at mount: the latest callback is read through a
// ref, so a re-render of a lower layer (a parent whose inline callback changed
// identity) does not move it above an overlay that opened later.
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
  const callbackRef = useRef(onEscape);
  callbackRef.current = onEscape;
  const enabled = active && !!onEscape;
  useEffect(() => {
    if (!enabled) return;
    ensureListener();
    const handler: Handler = (e) => {
      e.preventDefault();
      callbackRef.current?.();
    };
    stack.push(handler);
    return () => {
      const i = stack.lastIndexOf(handler);
      if (i !== -1) stack.splice(i, 1);
    };
  }, [enabled]);
}
