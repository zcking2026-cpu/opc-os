import type * as React from 'react';
import type { SemanticTone } from '../colors';

export interface StatusIndicatorProps {
  readonly label: string;
  readonly tone: SemanticTone;
  readonly pulse?: boolean | undefined;
  readonly subtitle?: string | undefined;
  readonly size?: 'sm' | 'md' | undefined;
  readonly className?: string | undefined;
}

export function StatusIndicator({
  label,
  tone,
  pulse = false,
  subtitle,
  size = 'md',
  className,
}: StatusIndicatorProps): React.JSX.Element {
  const classes = ['ds-status', `ds-status--${tone}`, `ds-status--${size}`, className ?? '']
    .filter(Boolean)
    .join(' ');

  const dotClasses = ['ds-status-dot', pulse ? 'ds-status-dot--pulse' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes}>
      <span className="ds-status-dot-wrap" aria-hidden="true">
        <span className={dotClasses} />
      </span>
      <span className="ds-status-text">
        <span className="ds-status-label">{label}</span>
        {subtitle !== undefined && subtitle.length > 0 ? (
          <span className="ds-status-subtitle">{subtitle}</span>
        ) : null}
      </span>
    </span>
  );
}
