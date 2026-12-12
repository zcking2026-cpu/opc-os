import { useId } from 'react';
import type * as React from 'react';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
}

export function Textarea({
  label,
  hint,
  error,
  id,
  className,
  required,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: TextareaProps): React.JSX.Element {
  const generatedId = useId();
  const textareaId = id ?? generatedId;
  const hintId = `${textareaId}-hint`;
  const errorId = `${textareaId}-error`;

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
  const textareaClasses = ['ds-textarea', hasError ? 'ds-textarea--error' : '']
    .filter(Boolean)
    .join(' ');

  const resolvedAriaInvalid = hasError ? true : ariaInvalid;

  return (
    <div className={fieldClasses}>
      {label !== undefined && label.length > 0 ? (
        <label className="ds-field-label" htmlFor={textareaId}>
          <span>{label}</span>
          {required ? (
            <span className="ds-field-required" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
      ) : null}
      <textarea
        {...rest}
        id={textareaId}
        className={textareaClasses}
        required={required}
        {...(resolvedAriaInvalid !== undefined ? { 'aria-invalid': resolvedAriaInvalid } : {})}
        {...(describedBy.length > 0 ? { 'aria-describedby': describedBy } : {})}
      />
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
