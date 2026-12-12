import type * as React from 'react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly ref?: React.Ref<HTMLButtonElement> | undefined;
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'success' | undefined;
  readonly size?: 'sm' | 'md' | 'lg' | undefined;
  readonly loading?: boolean | undefined;
  readonly icon?: React.ReactNode;
  readonly fullWidth?: boolean | undefined;
}

export function Button({
  ref,
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  fullWidth = false,
  type = 'button',
  disabled,
  className,
  children,
  ...rest
}: ButtonProps): React.JSX.Element {
  const isDisabled = Boolean(disabled) || loading;
  const classes = [
    'ds-btn',
    `ds-btn--${variant}`,
    `ds-btn--${size}`,
    fullWidth ? 'ds-btn--full' : '',
    loading ? 'ds-btn--loading' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const hasChildren = children !== undefined && children !== null && children !== false;

  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      disabled={isDisabled}
      className={classes}
      {...(loading ? { 'aria-busy': true } : {})}
    >
      {loading ? (
        <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
      ) : icon !== undefined && icon !== null ? (
        <span className="ds-btn-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      {hasChildren ? <span className="ds-btn-label">{children}</span> : null}
    </button>
  );
}
