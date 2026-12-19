import { Fragment } from 'react';
import { useLimits, limitSeverity, resetsIn } from '../hooks/useLimits';
import type { PlanLimits } from '../types';
// The bar and severity colours are shared with the phone's dropdown.
import './LimitsMenu.css';
import './LimitsInline.css';

// The countdown says how long you have; the tooltip says when, because "13h"
// stops being the useful form once you want to plan around it.
function resetAtLocal(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `resets ${d.toLocaleString()}`;
}

function Group({ name, data }: { name: string; data: PlanLimits | undefined }) {
  if (!data) return null;

  // No gauge without a number. Claude publishes no percentage locally, so when
  // the endpoint cannot be reached this says what is actually known instead.
  if (!data.limits.length) {
    const text = data.local
      ? `${data.local.hit ? 'limit reached' : 'limit reported'} · ${resetsIn(data.local.resetsAt)}`
      : data.error || 'no usage data';
    return (
      <div className="li-group li-group-plain">
        <span className="li-cli">{name}</span>
        <span className="li-plain" title={data.error || undefined}>{text}</span>
      </div>
    );
  }

  // One countdown per column, for the window that will actually stop you: the
  // fullest one, and the soonest to come back among equals. Naming it matters —
  // "resets in 13h" beside three windows says nothing about which. The scope
  // suffix is dropped ("weekly · Fable" → "weekly"); the tooltip carries it.
  const at = (l: { resetsAt: string | null }) => {
    const t = l.resetsAt ? Date.parse(l.resetsAt) : NaN;
    return Number.isFinite(t) ? t : Infinity; // a window with no reset never wins a tie
  };
  const worst = data.limits.reduce((a, b) => {
    if (b.percent !== a.percent) return b.percent > a.percent ? b : a;
    return at(b) < at(a) ? b : a;
  });
  const reset = worst.resetsAt ? `${worst.label.split(' · ')[0]} ${resetsIn(worst.resetsAt)}` : '';

  // One CLI, one column: the name across the top and a row per window. The
  // cells are emitted straight into the grid rather than wrapped, so label,
  // bar and percentage line up down the column instead of each row sizing
  // itself.
  return (
    <div className="li-group">
      <span className="li-cli">
        <span>{name}</span>
        {reset && (
          <span className="li-reset" title={`${name} ${worst.label} window ${resetAtLocal(worst.resetsAt!)}`}>
            {reset}
          </span>
        )}
      </span>
      {data.limits.map(l => {
        const tip = `${name} · ${l.label} · ${l.percent}% used${l.resetsAt ? ` · ${resetsIn(l.resetsAt)}` : ''}`;
        return (
          <Fragment key={`${l.kind}-${l.label}`}>
            <span className="li-label" title={tip}>{l.label}</span>
            <span className={`limit-bar limit-${limitSeverity(l.percent)}`} aria-hidden="true">
              <span className="limit-bar-fill" style={{ width: `${Math.max(0, Math.min(100, l.percent))}%` }} />
            </span>
            <span className={`li-pct limit-${limitSeverity(l.percent)}`} title={tip}>{l.percent}%</span>
          </Fragment>
        );
      })}
    </div>
  );
}

// Plan usage shown in the header itself, for screens wide enough to carry it.
// The phone keeps the button — see LimitsMenu — because there is no room for
// this beside the title, and a header that wraps to four lines is worse than a
// tap. Rendered on the same row style as the other at-a-glance numbers, since
// that is what it is.
export function LimitsInline({ onOpenDetails }: { onOpenDetails?: () => void }) {
  const { data } = useLimits();
  if (!data?.claude && !data?.codex) return null;

  return (
    <div className="header-limits" role="group" aria-label="Plan usage">
      <Group name="Claude" data={data?.claude} />
      <Group name="Codex" data={data?.codex} />
      {onOpenDetails && (
        <button type="button" className="limits-open-btn" onClick={onOpenDetails} title="When each number was read, its pace and its history">
          Details
        </button>
      )}
    </div>
  );
}
