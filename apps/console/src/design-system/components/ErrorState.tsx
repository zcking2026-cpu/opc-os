import type * as React from 'react';
import { Button } from './Button';
import { IconButton } from './IconButton';

export interface ErrorStateProps {
  readonly title?: string | undefined;
  readonly message: string;
  readonly detail?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly retryLabel?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

export function ErrorState({
  title = '加载失败',
  message,
  detail,
  onRetry,
  retryLabel = '重试',
  onDismiss,
  compact = false,
  className,
}: ErrorStateProps): React.JSX.Element {
  const classes = ['ds-error', compact ? 'ds-error--compact' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  const hasTitle = title.length > 0;
  const hasDetail = detail !== undefined && detail.length > 0;

  return (
    <div role="alert" className={classes}>
      <span className="ds-error-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
          <circle cx="9" cy="9" r="7.5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M9 5.5v4.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="9" cy="12.6" r="0.9" fill="currentColor" />
        </svg>
      </span>
      <div className="ds-error-content">
        {hasTitle ? <div className="ds-error-title">{title}</div> : null}
        <p className="ds-error-message">{message}</p>
        {hasDetail ? <pre className="ds-error-detail">{detail}</pre> : null}
        {onRetry !== undefined ? (
          <div className="ds-error-actions">
            <Button variant="secondary" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          </div>
        ) : null}
      </div>
      {onDismiss !== undefined ? (
        <div className="ds-error-dismiss">
          <IconButton
            label="关闭错误提示"
            size="sm"
            variant="ghost"
            onClick={onDismiss}
            icon={
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M4 4l8 8M12 4l-8 8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            }
          />
        </div>
      ) : null}
    </div>
  );
}
