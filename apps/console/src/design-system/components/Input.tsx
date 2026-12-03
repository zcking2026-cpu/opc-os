import { useId } from 'react';
import type * as React from 'react';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly prefixIcon?: React.ReactNode;
}

export function Input({
  label,
  hint,
  error,
  prefixIcon,
  id,
  className,
  disabled,
  required,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: InputProps): React.JSX.Element {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;

  const hasError = typeof error === 'string' && error.length > 0;
  const hasHint = typeof hint === 'string' && hint.length > 0;

  const describedBy = [
    ariaDescribedBy,
    hasError ? errorId : undefined,
    hasHint ? hintId : undefined,
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ');

  const fieldClasses = ['ds-field', className ?? ''].filter(Boolean).join(' ');
  const wrapClasses = [
    'ds-input-wrap',
    hasError ? 'ds-input-wrap--error' : '',
    disabled ? 'ds-input-wrap--disabled' : '',
    prefixIcon !== undefined && prefixIcon !== null ? 'ds-input-wrap--prefix' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const resolvedAriaInvalid = hasError ? true : ariaInvalid;

  return (
    <div className={fieldClasses}>
      {label !== undefined && label.length > 0 ? (
        <label className="ds-field-label" htmlFor={inputId}>
          <span>{label}</span>
          {required ? (
            <span className="ds-field-required" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
      ) : null}
      <div className={wrapClasses}>
        {prefixIcon !== undefined && prefixIcon !== null ? (
          <span className="ds-input-prefix" aria-hidden="true">
            {prefixIcon}
          </span>
        ) : null}
        <input
          {...rest}
          id={inputId}
          className="ds-input"
          disabled={disabled}
          required={required}
          {...(resolvedAriaInvalid !== undefined ? { 'aria-invalid': resolvedAriaInvalid } : {})}
          {...(describedBy.length > 0 ? { 'aria-describedby': describedBy } : {})}
        />
      </div>
      {hasError ? (
        <p id={errorId} className="ds-field-error" role="alert">
          {error}
        </p>
      ) : null}
      {hasHint ? (
        <p id={hintId} className="ds-field-hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
