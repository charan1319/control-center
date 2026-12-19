import { useMemo, useState, useEffect } from 'react';
import { useWebSocket } from './useWebSocket';
import { getStatusClass, groupByProject } from '../utils';
import { api } from '../api';
import { useNow } from './useNow';

export function useSessions() {
  const { sessions: allSessions, recentEvents } = useWebSocket();
  const [projectOrder, setProjectOrder] = useState<string[]>([]);
  const now = useNow();

  useEffect(() => {
    api.getProjects().then(projects => setProjectOrder(projects.map(p => p.name))).catch(() => {});
  }, []);

  // A subagent is work happening *inside* a session, not a session of its own.
  // Its row has no tmux pane and no label, and it carries the parent's
  // transcript path, so as a card it renders as a nameless duplicate of the
  // session that spawned it — which is exactly how it looked: eleven mystery
  // cards in one project, all showing the parent's conversation, and every one
  // of them counted in the active/idle totals and the closed list.
  //
  // They are not dropped, they are attributed: `subagentCounts` puts them back
  // on the parent, where "2 agents" is the thing worth knowing.
  //
  // A resumed session is the same work carried on in a new row, so showing both
  // would put a dead card beside the live one. The continuation is the one that
  // matters; the row it came from folds away behind it.
  const sessions = useMemo(() => {
    const superseded = new Set(allSessions.map(s => s.resumed_from).filter((id): id is string => !!id));
    return allSessions.filter(s => !s.parent_session_id && !superseded.has(s.session_id));
  }, [allSessions]);

  const subagentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of allSessions) {
      if (!s.parent_session_id || s.status === 'stopped') continue;
      counts.set(s.parent_session_id, (counts.get(s.parent_session_id) ?? 0) + 1);
    }
    for (const s of allSessions) {
      if (!s.parent_session_id && s.running_subagents !== undefined) {
        counts.set(s.session_id, s.running_subagents);
      }
    }
    return counts;
  }, [allSessions]);

  const activeCount = useMemo(() => sessions.filter(s => getStatusClass(s, now) === 'active').length, [sessions, now]);
  const waitingCount = useMemo(() => sessions.filter(s => getStatusClass(s, now) === 'waiting').length, [sessions, now]);
  const idleCount = useMemo(() => sessions.filter(s => getStatusClass(s, now) === 'idle').length, [sessions, now]);
  const byProject = useMemo(() => groupByProject(sessions, projectOrder), [sessions, projectOrder]);
  const pendingSessions = useMemo(
    () => sessions
      .filter(s => s.status === 'waiting_permission')
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')),
    [sessions]
  );
  const stoppedSessions = useMemo(
    () => sessions
      .filter(s => s.status === 'stopped')
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')),
    [sessions]
  );

  return {
    sessions, allSessions, subagentCounts, recentEvents,
    activeCount, waitingCount, idleCount, byProject, pendingSessions, stoppedSessions,
  };
}
