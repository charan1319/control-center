import { useState, useRef, useCallback } from 'react';
import { api } from '../api';
import { useToast } from './Toast';
import { useWebSocket } from '../hooks/useWebSocket';
import type { Todo } from '../types';
import './TodoItem.css';

interface TodoItemProps {
  todo: Todo;
  onRefresh: () => void;
  sessionStopped: boolean;
}

export function TodoItem({ todo, onRefresh, sessionStopped }: TodoItemProps) {
  const { showToast } = useToast();
  const [expanded, setExpanded] = useState(false);
  const [details, setDetails] = useState(todo.details || '');
  const [showLaunchPopover, setShowLaunchPopover] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showDoneConfirm, setShowDoneConfirm] = useState(false);
  const [stoppedDismissed, setStoppedDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showSendTo, setShowSendTo] = useState(false);
  const detailsRef = useRef<HTMLTextAreaElement>(null);
  // Sessions this task can be handed to (the drag-and-drop target set), as a
  // keyboard- and touch-friendly alternative to dragging.
  const { sessions } = useWebSocket();
  const sendTargets = sessions.filter(s => s.status !== 'stopped' && s.tmux_target);

  const handleSendTo = useCallback(async (sessionId: string) => {
    if (!sessionId) return;
    const target = sessions.find(s => s.session_id === sessionId);
    setBusy(true);
    try {
      await api.sendInput(sessionId, `## Task: ${todo.title}${todo.details ? '\n' + todo.details : ''}`);
      showToast(`Sent "${todo.title}" to ${target?.label || sessionId.slice(0, 8)}`, 'success');
      setShowSendTo(false);
    } catch (err) {
      showToast(`Failed to send: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  }, [sessions, todo.title, todo.details, showToast]);

  const handleDetailsBlur = useCallback(async () => {
    if (details === (todo.details || '')) return;
    try {
      await api.updateTodo(todo.id, { details });
    } catch {
      showToast('Failed to save details', 'error');
    }
  }, [todo.id, todo.details, details, showToast]);

  const handleLaunch = useCallback(async () => {
    setBusy(true);
    try {
      await api.launchTodo(todo.id);
      showToast(`Launched: ${todo.title}`, 'success');
      setShowLaunchPopover(false);
      onRefresh();
    } catch (err) {
      showToast(`Launch failed: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error');
    } finally {
      setBusy(false);
    }
  }, [todo.id, todo.title, showToast, onRefresh]);

  const handleMarkDone = useCallback(async () => {
    setBusy(true);
    try {
      await api.deleteTodo(todo.id);
      onRefresh();
    } catch {
      showToast('Failed to delete', 'error');
    } finally {
      setBusy(false);
    }
  }, [todo.id, showToast, onRefresh]);

  const handleDelete = useCallback(async () => {
    setBusy(true);
    try {
      await api.deleteTodo(todo.id);
      onRefresh();
    } catch {
      showToast('Failed to delete', 'error');
    } finally {
      setBusy(false);
      setShowDeleteConfirm(false);
    }
  }, [todo.id, showToast, onRefresh]);

  const showStopped = sessionStopped && todo.status === 'in_progress' && !stoppedDismissed;

  const handleDragStart = useCallback((e: React.DragEvent) => {
    e.dataTransfer.setData('application/x-todo', JSON.stringify({
      id: todo.id,
      title: todo.title,
      details: todo.details || '',
    }));
    e.dataTransfer.effectAllowed = 'copy';
  }, [todo.id, todo.title, todo.details]);

  return (
    <div
      className={`todo-item status-${todo.status}`}
      draggable={todo.status !== 'done'}
      onDragStart={handleDragStart}
    >
      <div className="todo-item-row">
        <span className={`todo-status-dot ${todo.status}`} aria-hidden="true" />
        <span className="sr-only">{todo.status.replace('_', ' ')}</span>
        <button
          type="button"
          className="todo-title"
          onClick={() => setExpanded(v => !v)}
          title={todo.title}
          aria-expanded={expanded}
        >
          {todo.title}
        </button>
        <div className="todo-actions">
          {todo.status !== 'done' && sendTargets.length > 0 && (
            <button
              type="button"
              className="btn-todo-launch btn-todo-send"
              onClick={() => setShowSendTo(v => !v)}
              disabled={busy}
              aria-expanded={showSendTo}
            >
              Send to…
            </button>
          )}
          {todo.status === 'pending' && (
            <button
              type="button"
              className="btn-todo-launch"
              onClick={() => setShowLaunchPopover(v => !v)}
              disabled={busy}
            >
              Launch
            </button>
          )}
          {todo.status === 'in_progress' && (
            !showDoneConfirm ? (
              <button
                className="btn-todo-done"
                onClick={() => setShowDoneConfirm(true)}
                disabled={busy}
              >
                Done
              </button>
            ) : (
              <button
                className="btn-todo-done"
                onClick={handleMarkDone}
                disabled={busy}
              >
                Confirm?
              </button>
            )
          )}
          {!showDeleteConfirm ? (
            <button
              className="btn-todo-delete"
              onClick={() => setShowDeleteConfirm(true)}
              disabled={busy}
            >
              Del
            </button>
          ) : (
            <button
              className="btn-todo-delete"
              onClick={handleDelete}
              disabled={busy}
            >
              Confirm?
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="todo-details-area">
          <textarea
            ref={detailsRef}
            className="todo-details-textarea"
            value={details}
            onChange={e => setDetails(e.target.value)}
            onBlur={handleDetailsBlur}
            placeholder="Add details..."
          />
        </div>
      )}

      {showSendTo && (
        <div className="todo-launch-popover">
          <select
            className="todo-send-select"
            aria-label="Send this task to a session"
            defaultValue=""
            onChange={e => handleSendTo(e.target.value)}
            disabled={busy}
          >
            <option value="" disabled>Choose a session…</option>
            {sendTargets.map(s => (
              <option key={s.session_id} value={s.session_id}>{s.label || s.session_id.slice(0, 12)}</option>
            ))}
          </select>
        </div>
      )}

      {showLaunchPopover && (
        <div className="todo-launch-popover">
          <div className="todo-launch-popover-actions">
            <button
              className="btn-confirm-launch"
              onClick={handleLaunch}
              disabled={busy}
            >
              {busy ? 'Launching...' : 'Launch'}
            </button>
            <button onClick={() => setShowLaunchPopover(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {showStopped && (
        <div className="todo-stopped-prompt">
          <span>Session stopped. Mark as done?</span>
          <button className="btn-yes" onClick={handleMarkDone} disabled={busy}>Yes</button>
          <button className="btn-no" onClick={() => setStoppedDismissed(true)}>No</button>
        </div>
      )}
    </div>
  );
}
