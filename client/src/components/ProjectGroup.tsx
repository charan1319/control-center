import { useState } from 'react';
import { projectColor } from '../utils';
import { SessionCard } from './SessionCard';
import { PulsePanel } from './PulsePanel';
import { TeamPanel } from './TeamPanel';
import { TodoSection } from './TodoSection';
import { ProjectCheckpointPanel } from './ProjectCheckpointPanel';
import type { Session, SessionEvent, ServerInfo } from '../types';
import './ProjectGroup.css';

interface ProjectGroupProps {
  projectName: string;
  sessions: Session[];
  selectedSessionId: string | null;
  selectedRightId?: string | null;
  onSelectSession: (id: string) => void;
  onSelectRight?: (id: string) => void;
  serverInfo: ServerInfo;
  recentEvents: SessionEvent[];
  /** Subagents running inside each session, keyed by session id. */
  subagentCounts?: Map<string, number>;
}

export function ProjectGroup({
  projectName,
  sessions,
  selectedSessionId,
  selectedRightId,
  onSelectSession,
  onSelectRight,
  serverInfo,
  recentEvents,
  subagentCounts,
}: ProjectGroupProps) {
  const color = projectColor(projectName);
  const [pulseOpen, setPulseOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [checkpointOpen, setCheckpointOpen] = useState(false);

  return (
    <section className="project-group" aria-label={projectName || 'Ungrouped sessions'}>
      {projectName && (
        <div
          className="project-heading"
          style={color ? { color, borderLeftColor: color } : undefined}
        >
          <h2 className="project-heading-name">{projectName}</h2>
          <button type="button" className="btn-pulse" onClick={() => setCheckpointOpen(true)} aria-label={`Checkpoint for ${projectName}`}>Checkpoint</button>
          <button
            type="button"
            className="btn-pulse"
            onClick={() => setPulseOpen(true)}
            aria-label={`Pulse for ${projectName}`}
          >
            Pulse
          </button>
          <button
            type="button"
            className="btn-pulse"
            onClick={() => setTeamOpen(true)}
            aria-label={`Teams for ${projectName}`}
          >
            Teams
          </button>
        </div>
      )}
      {projectName && <TodoSection project={projectName} />}
      <div className="project-sessions">
        {sessions.map(s => (
          <SessionCard
            key={s.session_id}
            session={s}
            isSelected={s.session_id === selectedSessionId}
            isSelectedRight={s.session_id === selectedRightId}
            serverInfo={serverInfo}
            onSelect={() => onSelectSession(s.session_id)}
            onSelectRight={onSelectRight ? () => onSelectRight(s.session_id) : undefined}
            recentEvents={recentEvents}
            subagentCount={subagentCounts?.get(s.session_id) ?? 0}
          />
        ))}
      </div>
      {pulseOpen && projectName && (
        <PulsePanel project={projectName} onClose={() => setPulseOpen(false)} />
      )}
      {teamOpen && projectName && (
        <TeamPanel project={projectName} onClose={() => setTeamOpen(false)} />
      )}
      {checkpointOpen && projectName && <ProjectCheckpointPanel key={projectName} project={projectName} onClose={() => setCheckpointOpen(false)} onOpenSession={onSelectSession} />}
    </section>
  );
}
