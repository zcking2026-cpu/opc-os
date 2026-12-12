import type * as React from 'react';

export interface EmptyStateProps {
  readonly title: string;
  readonly description: string;
  readonly icon?: React.ReactNode;
  readonly action?: React.ReactNode;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

export function EmptyState({
  title,
  description,
  icon,
  action,
  compact = false,
  className,
}: EmptyStateProps): React.JSX.Element {
  const classes = ['ds-empty', compact ? 'ds-empty--compact' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes}>
      {icon !== undefined && icon !== null ? (
        <div className="ds-empty-icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <div className="ds-empty-title">{title}</div>
      <p className="ds-empty-description">{description}</p>
      {action !== undefined && action !== null ? (
        <div className="ds-empty-action">{action}</div>
      ) : null}
    </div>
  );
}
