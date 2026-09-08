import { useState } from 'react';
import { TerminalView } from './TerminalView';
import type { PendingLaunch } from '../types';
import './PendingLaunchCard.css';

function formatWait(seconds: number): string {
  if (seconds < 90) return `${seconds}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

// A launch that made its pane but whose CLI has not reported in. Almost always
// a trust dialog waiting on a human. Before this, such a launch appeared
// nowhere at all: no session row means no card, and the dashboard looked
// exactly as it would if nothing had been launched.
//
// The pane's own text is shown rather than an interpretation of it, so this
// keeps telling the truth when the CLIs reword their prompts. The terminal
// opens on the pane itself, which is the point — the question can be answered
// from here, including from a phone.
export function PendingLaunchCard({ launch }: { launch: PendingLaunch }) {
  const [showTerminal, setShowTerminal] = useState(false);

  return (
    <div className="pending-launch">
      <div className="pending-launch-head">
        <span className="pending-launch-label">{launch.label}</span>
        <span className="pending-launch-wait">waiting {formatWait(launch.waiting_seconds)}</span>
      </div>

      <div className="pending-launch-meta">
        <code>{launch.tmux_target}</code>
        {launch.cwd && <span className="pending-launch-cwd" title={launch.cwd}>{launch.cwd}</span>}
      </div>

      <p className="pending-launch-note">
        The session started but hasn{'’'}t reported in yet {'—'} it is usually waiting for an answer:
      </p>

      {launch.pane_tail && <pre className="pending-launch-pane">{launch.pane_tail}</pre>}

      <button
        type="button"
        className="pending-launch-btn"
        onClick={() => setShowTerminal(v => !v)}
        aria-expanded={showTerminal}
      >
        {showTerminal ? 'Hide terminal' : 'Open terminal to answer'}
      </button>

      {showTerminal && (
        <div className="pending-launch-terminal">
          <TerminalView sessionId={`pending:${launch.tmux_target}`} tmuxTarget={launch.tmux_target} />
        </div>
      )}
    </div>
  );
}
