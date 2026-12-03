import type * as React from 'react';

export interface LoadingStateProps {
  readonly label?: string | undefined;
  readonly rows?: number | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

export function LoadingState({
  label = '加载中…',
  rows = 3,
  compact = false,
  className,
}: LoadingStateProps): React.JSX.Element {
  const classes = ['ds-loading', compact ? 'ds-loading--compact' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  if (compact) {
    return (
      <div className={classes} role="status" aria-live="polite" aria-busy="true">
        <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
        <span className="ds-loading-label">{label}</span>
      </div>
    );
  }

  const rowCount = Math.max(0, Math.min(Math.floor(rows), 12));
  const rowKeys = Array.from({ length: rowCount }, (_, idx) => idx);

  return (
    <div className={classes} role="status" aria-live="polite" aria-busy="true">
      <div className="ds-loading-header">
        <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
        <span className="ds-loading-label">{label}</span>
      </div>
      {rowKeys.length > 0 ? (
        <div className="ds-loading-rows" aria-hidden="true">
          {rowKeys.map((idx) => (
            <div key={idx} className="ds-loading-skeleton" />
          ))}
        </div>
      ) : null}
    </div>
  );
}
