import { Fragment } from 'react';
import { useLimits, limitSeverity, resetsIn } from '../hooks/useLimits';
import type { PlanLimits } from '../types';
// The bar and severity colours are shared with the phone's dropdown.
import './LimitsMenu.css';
import './LimitsInline.css';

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

  // One CLI, one column: the name across the top and a row per window. The
  // cells are emitted straight into the grid rather than wrapped, so label,
  // bar and percentage line up down the column instead of each row sizing
  // itself.
  return (
    <div className="li-group">
      <span className="li-cli">{name}</span>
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
export function LimitsInline() {
  const { data } = useLimits();
  if (!data?.claude && !data?.codex) return null;

  return (
    <div className="header-limits" role="group" aria-label="Plan usage">
      <Group name="Claude" data={data?.claude} />
      <Group name="Codex" data={data?.codex} />
    </div>
  );
}
