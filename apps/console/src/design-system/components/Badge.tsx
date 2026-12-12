import type * as React from 'react';
import type { SemanticTone } from '../colors';

export interface BadgeProps {
  readonly tone?: SemanticTone | undefined;
  readonly size?: 'sm' | 'md' | undefined;
  readonly dot?: boolean | undefined;
  readonly className?: string | undefined;
  readonly children: React.ReactNode;
}

export function Badge({
  tone = 'neutral',
  size = 'md',
  dot = false,
  className,
  children,
}: BadgeProps): React.JSX.Element {
  const classes = ['ds-badge', `ds-badge--${tone}`, `ds-badge--${size}`, className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes}>
      {dot ? <span className="ds-badge-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
