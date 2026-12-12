import type * as React from 'react';

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly label: string;
  readonly variant?: 'ghost' | 'secondary' | 'danger' | undefined;
  readonly size?: 'sm' | 'md' | undefined;
  readonly icon: React.ReactNode;
}

export function IconButton({
  label,
  variant = 'ghost',
  size = 'md',
  icon,
  type = 'button',
  title,
  className,
  ...rest
}: IconButtonProps): React.JSX.Element {
  const classes = ['ds-icon-btn', `ds-icon-btn--${variant}`, `ds-icon-btn--${size}`, className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <button
      {...rest}
      type={type}
      className={classes}
      aria-label={label}
      title={title ?? label}
    >
      <span className="ds-icon-btn-icon" aria-hidden="true">
        {icon}
      </span>
    </button>
  );
}
