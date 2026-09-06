import { createContext, useContext, useCallback, useState, useRef, type ReactNode } from 'react';
import './Toast.css';

type ToastType = 'info' | 'success' | 'error';

interface Toast {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextValue {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within a ToastProvider');
  return ctx;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = nextId.current++;
    setToasts(prev => [...prev, { id, message, type }]);

    // Errors carry the only explanation of what went wrong: keep them longer
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, type === 'error' ? 9000 : 4500);
  }, []);

  const dismiss = useCallback((id: number) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <div className="toast-container" role="status" aria-live="polite">
        {toasts.map(t => (
          <div
            key={t.id}
            className={`toast toast-${t.type}`}
            role={t.type === 'error' ? 'alert' : undefined}
            onClick={() => dismiss(t.id)}
          >
            <span className="toast-dot" aria-hidden="true" />
            <span className="toast-message">{t.type === 'error' ? 'Error: ' : ''}{t.message}</span>
            <button type="button" className="toast-dismiss" aria-label="Dismiss" onClick={(e) => { e.stopPropagation(); dismiss(t.id); }}>&times;</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
