import { useState, useEffect } from 'react';
import { useSessions } from '../hooks/useSessions';
import { useWebSocket } from '../hooks/useWebSocket';
import { PendingLaunchCard } from './PendingLaunchCard';
import { ProjectGroup } from './ProjectGroup';
import { SessionCard } from './SessionCard';
import type { ServerInfo } from '../types';
import './SessionList.css';

interface SessionListProps {
  selectedSessionId: string | null;
  selectedRightId?: string | null;
  onSelectSession: (id: string) => void;
  onSelectRight?: (id: string) => void;
  serverInfo: ServerInfo;
}

export function SessionList({ selectedSessionId, selectedRightId, onSelectSession, onSelectRight, serverInfo }: SessionListProps) {
  const { sessions, recentEvents, byProject, pendingSessions, stoppedSessions, subagentCounts } = useSessions();
  const { initialized, connectionStatus, pendingLaunches } = useWebSocket();

  // 15s tick for age refresh
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(v => v + 1), 15000);
    return () => clearInterval(t);
  }, []);

  // Until the first snapshot arrives (or while the server is unreachable) the
  // list is unknown, not empty — the onboarding copy would be misleading.
  if (!initialized || (sessions.length === 0 && connectionStatus !== 'connected')) {
    return (
      <div className="session-list">
        <div className="empty-state" role="status">
          <div className="empty-state-icon" aria-hidden="true">&gt;_</div>
          <h2>{initialized ? 'Reconnecting to server…' : 'Connecting…'}</h2>
        </div>
      </div>
    );
  }

  // A launch waiting on a trust dialog is not "no sessions yet": telling
  // someone to go and start one, while the one they started sits unanswered
  // just below, is the worst thing this screen could say.
  if (sessions.length === 0 && pendingLaunches.length === 0) {
    return (
      <div className="session-list">
        <div className="empty-state">
          <div className="empty-state-icon">&gt;_</div>
          <h2>No sessions yet</h2>
          <p>
            Claude Code sessions will appear here automatically when you start them.
            <br />
            Open a terminal and run <code>claude</code> in any project directory.
          </p>
        </div>
      </div>
    );
  }

  const hasActive = byProject.size > 0;

  return (
    <div className="session-list">
      <div className="sessions-grid">
        {pendingLaunches.length > 0 && (
          <div className="pending-section">
            <h2 className="pending-heading">
              Waiting to start ({pendingLaunches.length})
            </h2>
            <div className="project-sessions">
              {pendingLaunches.map(l => (
                <PendingLaunchCard key={l.tmux_target} launch={l} />
              ))}
            </div>
          </div>
        )}

        {pendingSessions.length > 0 && (
          <div className="pending-section">
            <h2 className="pending-heading">
              Pending Permission ({pendingSessions.length})
            </h2>
            <div className="project-sessions pending-sessions">
              {pendingSessions.map(s => (
                <SessionCard
                  key={`pending-${s.session_id}`}
                  session={s}
                  isSelected={s.session_id === selectedSessionId}
                  isSelectedRight={s.session_id === selectedRightId}
                  serverInfo={serverInfo}
                  onSelect={() => onSelectSession(s.session_id)}
                  onSelectRight={onSelectRight ? () => onSelectRight(s.session_id) : undefined}
                  recentEvents={recentEvents}
                  subagentCount={subagentCounts.get(s.session_id) ?? 0}
                />
              ))}
            </div>
          </div>
        )}

        {hasActive ? (
          Array.from(byProject.entries()).map(([project, projectSessions]) => (
            <ProjectGroup
              key={project || '__ungrouped__'}
              projectName={project}
              sessions={projectSessions}
              selectedSessionId={selectedSessionId}
              selectedRightId={selectedRightId}
              onSelectSession={onSelectSession}
              onSelectRight={onSelectRight}
              serverInfo={serverInfo}
              recentEvents={recentEvents}
              subagentCounts={subagentCounts}
            />
          ))
        ) : (
          <div className="empty-state" style={{ padding: '30px 20px' }}>
            <div className="empty-state-icon">&gt;_</div>
            <h2>No active sessions</h2>
            <p>All sessions are stopped. Launch a new one to get started.</p>
          </div>
        )}

        {stoppedSessions.length > 0 && (
          <details className="stopped-section">
            <summary className="stopped-heading">
              Closed Sessions ({stoppedSessions.length})
            </summary>
            <div className="project-sessions stopped-sessions">
              {stoppedSessions.map(s => (
                <SessionCard
                  key={s.session_id}
                  session={s}
                  isSelected={s.session_id === selectedSessionId}
                  isSelectedRight={s.session_id === selectedRightId}
                  serverInfo={serverInfo}
                  onSelect={() => onSelectSession(s.session_id)}
                  onSelectRight={onSelectRight ? () => onSelectRight(s.session_id) : undefined}
                  recentEvents={recentEvents}
                  subagentCount={subagentCounts.get(s.session_id) ?? 0}
                />
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
