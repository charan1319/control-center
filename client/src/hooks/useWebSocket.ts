import { createContext, useContext, useEffect, useRef, useState, useCallback, type ReactNode } from 'react';
import React from 'react';
import type { Session, SessionEvent, TranscriptEntry, ContextUsage, PulseMembership, PendingLaunch, WSIncoming, WSOutgoing } from '../types';
import { api } from '../api';

export interface TodoStopEvent {
  seq: number; // monotonically increasing, so each consumer can track what it has seen
  todo_id: number;
  session_id: string;
}

interface WebSocketState {
  sessions: Session[];
  recentEvents: SessionEvent[];
  connectionStatus: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  initialized: boolean; // the first 'init' snapshot has arrived
  sendMessage: (msg: WSOutgoing) => void;
  transcriptVersion: number;
  getTranscriptUpdates: (sessionId: string) => TranscriptEntry[][];
  getLatestContextUsage: (sessionId: string) => ContextUsage | null;
  getServerTurnComplete: (sessionId: string) => boolean | null;
  // Bumped when a transcript view should refetch from the API: the server
  // announced the transcript became available (it was not there when we
  // subscribed), or the socket reconnected (entries written meanwhile were
  // never streamed). getTranscriptRefetchMark returns the time of the latest
  // such request for a session, so each view refetches once per request.
  transcriptRefetchVersion: number;
  getTranscriptRefetchMark: (sessionId: string) => number;
  todoStopVersion: number;
  getTodoStopEvents: () => TodoStopEvent[];
  refreshSession: (sessionId: string) => void;
  pulseMemberships: PulseMembership[];
  pulseVersion: number;
  // Launches that made a pane but whose CLI has not reported in — typically
  // sitting on a trust dialog. Without these the dashboard shows nothing at all
  // for a session that is simply waiting to be answered.
  pendingLaunches: PendingLaunch[];
  // True once the server reports a frontend build newer than the one this tab
  // loaded. A deploy restarts the server, so every client reconnects and gets a
  // fresh init — that is the moment it can be known.
  newVersionReady: boolean;
}

const WebSocketContext = createContext<WebSocketState | null>(null);

export function useWebSocket(): WebSocketState {
  const ctx = useContext(WebSocketContext);
  if (!ctx) throw new Error('useWebSocket must be used within a WebSocketProvider');
  return ctx;
}

export function WebSocketProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [recentEvents, setRecentEvents] = useState<SessionEvent[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('connecting');
  const [initialized, setInitialized] = useState(false);
  const [transcriptVersion, setTranscriptVersion] = useState(0);
  const [transcriptRefetchVersion, setTranscriptRefetchVersion] = useState(0);
  const [todoStopVersion, setTodoStopVersion] = useState(0);
  const [pulseMemberships, setPulseMemberships] = useState<PulseMembership[]>([]);
  const [pulseVersion, setPulseVersion] = useState(0);
  const [pendingLaunches, setPendingLaunches] = useState<PendingLaunch[]>([]);
  const [newVersionReady, setNewVersionReady] = useState(false);
  const buildIdRef = useRef<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectDelay = useRef(1000);
  const wasConnected = useRef(false);
  const transcriptUpdates = useRef(new Map<string, TranscriptEntry[][]>());
  const contextUsageMap = useRef(new Map<string, ContextUsage>());
  const turnCompleteMap = useRef(new Map<string, boolean>());
  const todoStopEvents = useRef<TodoStopEvent[]>([]);
  const todoStopSeq = useRef(0);
  const refetchMarks = useRef(new Map<string, number>()); // session_id (or '*') → monotonic request sequence
  const refetchSeq = useRef(0);
  const hadInit = useRef(false);

  const getTranscriptRefetchMark = useCallback((sessionId: string): number => {
    return Math.max(refetchMarks.current.get(sessionId) ?? 0, refetchMarks.current.get('*') ?? 0);
  }, []);

  const getTranscriptUpdates = useCallback((sessionId: string): TranscriptEntry[][] => {
    const updates = transcriptUpdates.current.get(sessionId) || [];
    transcriptUpdates.current.delete(sessionId);
    return updates;
  }, []);

  const getLatestContextUsage = useCallback((sessionId: string): ContextUsage | null => {
    return contextUsageMap.current.get(sessionId) || null;
  }, []);

  const getServerTurnComplete = useCallback((sessionId: string): boolean | null => {
    const val = turnCompleteMap.current.get(sessionId);
    turnCompleteMap.current.delete(sessionId);
    return val ?? null;
  }, []);

  // Not consuming: one TodoSection is mounted per project, and each must see
  // every event (the first consumer used to drain the queue for all others).
  const getTodoStopEvents = useCallback((): TodoStopEvent[] => todoStopEvents.current, []);

  const sendMessage = useCallback((msg: WSOutgoing) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  // Fetch a single session from REST API and merge into state.
  // Safety net for missed WS broadcasts (e.g. permission requests).
  const refreshSession = useCallback((sessionId: string) => {
    api.getSession(sessionId).then((session: Session) => {
      setSessions(prev => {
        const idx = prev.findIndex(s => s.session_id === sessionId);
        if (idx >= 0) {
          // REST is a complete snapshot and may carry activity, label, counts,
          // heartbeat, or other changes even when lifecycle state is unchanged.
          if (JSON.stringify(prev[idx]) === JSON.stringify(session)) return prev;
          const next = [...prev];
          next[idx] = session;
          return next;
        }
        return prev;
      });
    }).catch(() => { /* session may have been deleted */ });
  }, []);

  useEffect(() => {
    let mounted = true;
    let reconnectTimer: ReturnType<typeof setTimeout>;

    function connect() {
      if (!mounted) return;

      if (wasConnected.current) {
        setConnectionStatus('reconnecting');
      }

      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${location.host}/ws/events`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!mounted) return;
        wasConnected.current = true;
        reconnectDelay.current = 1000;
        setConnectionStatus('connected');
      };

      ws.onmessage = (event) => {
        if (!mounted) return;
        let msg: WSIncoming;
        try { msg = JSON.parse(event.data); } catch { return; }

        switch (msg.type) {
          case 'init':
            setSessions(msg.sessions);
            setRecentEvents(msg.recentEvents);
            if (msg.pulseMemberships) setPulseMemberships(msg.pulseMemberships);
            setPendingLaunches(msg.pendingLaunches ?? []);
            if (msg.buildId) {
              if (buildIdRef.current === null) buildIdRef.current = msg.buildId;
              else if (buildIdRef.current !== msg.buildId) setNewVersionReady(true);
            }
            if (hadInit.current) {
              // Reconnected: open transcript views must catch up on what was
              // written while the socket was down.
              refetchMarks.current.set('*', ++refetchSeq.current);
              setTranscriptRefetchVersion(v => v + 1);
            }
            hadInit.current = true;
            setInitialized(true);
            break;

          case 'pending_launches':
            setPendingLaunches(msg.launches ?? []);
            break;

          case 'transcript_ready':
            refetchMarks.current.set(msg.session_id, ++refetchSeq.current);
            setTranscriptRefetchVersion(v => v + 1);
            break;

          case 'session_update':
            setSessions(prev => {
              const idx = prev.findIndex(s => s.session_id === msg.session.session_id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = msg.session;
                return next;
              }
              return [msg.session, ...prev];
            });
            break;

          case 'event':
            if (msg.event === 'Heartbeat') {
              // Heartbeats carry event detail only. Lifecycle and authoritative
              // activity arrive in session snapshots, so a late event cannot
              // revive a stopped/paused/transitioning session in the UI.
              setSessions(prev => prev.map(s =>
                s.session_id === msg.session_id
                  ? { ...s, last_tool: msg.tool_name ?? s.last_tool, last_heartbeat: msg.timestamp ?? s.last_heartbeat }
                  : s
              ));
            } else if (msg.event === 'PermissionRequest' && !msg.auto_approved) {
              setSessions(prev => prev.map(s =>
                s.session_id === msg.session_id
                  ? { ...s, status: 'waiting_permission' as const, pending_tool: msg.tool_name ?? null, pending_tool_input: msg.tool_input ?? null }
                  : s
              ));
              setRecentEvents(prev => [msg as unknown as SessionEvent, ...prev].slice(0, 200));
            } else {
              setRecentEvents(prev => [msg as unknown as SessionEvent, ...prev].slice(0, 200));
            }
            break;

          case 'transcript_update': {
            const existing = transcriptUpdates.current.get(msg.session_id) || [];
            existing.push(msg.entries);
            transcriptUpdates.current.set(msg.session_id, existing);
            if (msg.contextUsage) {
              contextUsageMap.current.set(msg.session_id, msg.contextUsage);
            }
            if (msg.turnComplete !== undefined) {
              turnCompleteMap.current.set(msg.session_id, msg.turnComplete);
            }
            setTranscriptVersion(v => v + 1);
            break;
          }

          case 'todo_session_stopped':
            todoStopEvents.current.push({ seq: ++todoStopSeq.current, todo_id: msg.todo_id, session_id: msg.session_id });
            if (todoStopEvents.current.length > 200) todoStopEvents.current.splice(0, todoStopEvents.current.length - 200);
            setTodoStopVersion(v => v + 1);
            break;

          case 'pulse_entry':
          case 'pulse_update':
          case 'pulse_deleted':
            setPulseVersion(v => v + 1);
            break;

          case 'pulse_member_added':
            setPulseMemberships(prev => {
              if (prev.some(m => m.pulse_id === msg.pulse_id && m.session_id === msg.session_id)) return prev;
              return [...prev, { pulse_id: msg.pulse_id, session_id: msg.session_id, pulse_name: '', is_main: 0 }];
            });
            setPulseVersion(v => v + 1);
            break;

          case 'pulse_member_removed':
            setPulseMemberships(prev => prev.filter(m => !(m.pulse_id === msg.pulse_id && m.session_id === msg.session_id)));
            setPulseVersion(v => v + 1);
            break;

          case 'subagent_started':
            setSessions(prev => {
              if (prev.some(s => s.session_id === msg.session.session_id)) return prev;
              return [msg.session, ...prev];
            });
            break;

          case 'subagent_stopped':
            setSessions(prev => prev.map(s =>
              s.session_id === msg.session_id ? { ...s, status: 'stopped' as const } : s
            ));
            break;

          case 'task_created':
          case 'task_completed':
            // Just trigger a pulse version bump so UI refreshes
            setPulseVersion(v => v + 1);
            break;

          case 'team_launched':
          case 'team_completed':
            setPulseVersion(v => v + 1);
            break;
        }
      };

      ws.onclose = () => {
        if (!mounted) return;
        wsRef.current = null;
        setConnectionStatus(wasConnected.current ? 'reconnecting' : 'disconnected');
        reconnectTimer = setTimeout(() => {
          reconnectDelay.current = Math.min(reconnectDelay.current * 2, 30000);
          connect();
        }, reconnectDelay.current);
      };

      ws.onerror = () => {
        // onclose will fire after onerror
      };
    }

    connect();

    return () => {
      mounted = false;
      clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, []);

  const value: WebSocketState = {
    sessions,
    recentEvents,
    connectionStatus,
    initialized,
    sendMessage,
    transcriptVersion,
    getTranscriptUpdates,
    getLatestContextUsage,
    getServerTurnComplete,
    transcriptRefetchVersion,
    getTranscriptRefetchMark,
    todoStopVersion,
    getTodoStopEvents,
    refreshSession,
    pulseMemberships,
    pulseVersion,
    pendingLaunches,
    newVersionReady,
  };

  return React.createElement(WebSocketContext.Provider, { value }, children);
}
