import type * as React from 'react';
import type { SemanticTone } from '../colors';

export interface ProgressProps {
  readonly value: number | null;
  readonly label?: string | undefined;
  readonly detail?: string | undefined;
  readonly tone?: SemanticTone | undefined;
  readonly size?: 'sm' | 'md' | undefined;
  readonly className?: string | undefined;
}

export function Progress({
  value,
  label,
  detail,
  tone = 'primary',
  size = 'md',
  className,
}: ProgressProps): React.JSX.Element {
  const isDeterminate = value !== null && Number.isFinite(value);
  const clampedValue = isDeterminate ? Math.min(100, Math.max(0, value)) : null;
  const roundedPercent = clampedValue !== null ? Math.round(clampedValue) : null;

  const classes = ['ds-progress', `ds-progress--${tone}`, `ds-progress--${size}`, className ?? '']
    .filter(Boolean)
    .join(' ');

  const hasLabel = label !== undefined && label.length > 0;
  const hasDetail = detail !== undefined && detail.length > 0;
  const showHeader = hasLabel || hasDetail || roundedPercent !== null;

  return (
    <div className={classes}>
      {showHeader ? (
        <div className="ds-progress-header">
          {hasLabel ? <span className="ds-progress-label">{label}</span> : <span />}
          {hasDetail || roundedPercent !== null ? (
            <span className="ds-progress-meta">
              {hasDetail ? <span className="ds-progress-detail">{detail}</span> : null}
              {roundedPercent !== null ? (
                <span className="ds-progress-percent">{roundedPercent}%</span>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        className="ds-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(roundedPercent !== null ? { 'aria-valuenow': roundedPercent } : {})}
        {...(hasLabel ? { 'aria-label': label } : {})}
        {...(roundedPercent === null && hasDetail ? { 'aria-valuetext': detail } : {})}
      >
        <div
          className={
            clampedValue !== null
              ? 'ds-progress-fill'
              : 'ds-progress-fill ds-progress-fill--indeterminate'
          }
          {...(clampedValue !== null ? { style: { width: `${clampedValue}%` } } : {})}
        />
      </div>
    </div>
  );
}
