import { useEffect, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

// React applies `autoFocus` while committing the dialog's DOM, before any effect
// runs, so by the time a dialog effect looks at document.activeElement the focus
// may already be inside the dialog and the element that opened it is unknown.
// A short history of focused elements lets the hook find the last one outside
// the dialog, which is the opener to return to on close.
const focusHistory: HTMLElement[] = [];
document.addEventListener('focusin', (e) => {
  if (!(e.target instanceof HTMLElement)) return;
  focusHistory.push(e.target);
  if (focusHistory.length > 8) focusHistory.shift();
});

function findOpener(dialog: HTMLElement): HTMLElement | null {
  const current = document.activeElement;
  if (current instanceof HTMLElement && !dialog.contains(current)) return current;
  for (let i = focusHistory.length - 1; i >= 0; i--) {
    if (!dialog.contains(focusHistory[i])) return focusHistory[i];
  }
  return null;
}

// Dialog focus management: move focus into the dialog when it opens (unless a
// field inside already took it via autoFocus), keep Tab cycling inside it,
// and return focus to the element that opened it when it closes. Pair with
// role="dialog" aria-modal="true" on the element.
export function useDialog(ref: RefObject<HTMLElement | null>, active = true) {
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const opener = findOpener(el);

    if (!el.contains(document.activeElement)) {
      const first = el.querySelector<HTMLElement>(FOCUSABLE);
      (first ?? el).focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter(n => n.offsetParent !== null || n === document.activeElement);
      if (items.length === 0) { e.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (!el.contains(current)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && current === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && current === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [ref, active]);
}
