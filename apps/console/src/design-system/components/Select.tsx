import { useId } from 'react';
import type * as React from 'react';

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'children'> {
  readonly label?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | undefined;
  readonly options: readonly SelectOption[];
}

export function Select({
  label,
  hint,
  error,
  options,
  id,
  className,
  required,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: SelectProps): React.JSX.Element {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const hintId = `${selectId}-hint`;
  const errorId = `${selectId}-error`;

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
  const selectClasses = ['ds-select', hasError ? 'ds-select--error' : '']
    .filter(Boolean)
    .join(' ');

  const resolvedAriaInvalid = hasError ? true : ariaInvalid;

  return (
    <div className={fieldClasses}>
      {label !== undefined && label.length > 0 ? (
        <label className="ds-field-label" htmlFor={selectId}>
          <span>{label}</span>
          {required ? (
            <span className="ds-field-required" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
      ) : null}
      <div className="ds-select-wrap">
        <select
          {...rest}
          id={selectId}
          className={selectClasses}
          required={required}
          {...(resolvedAriaInvalid !== undefined ? { 'aria-invalid': resolvedAriaInvalid } : {})}
          {...(describedBy.length > 0 ? { 'aria-describedby': describedBy } : {})}
        >
          {options.map((option) => (
            <option
              key={option.value}
              value={option.value}
              {...(option.disabled !== undefined ? { disabled: option.disabled } : {})}
            >
              {option.label}
            </option>
          ))}
        </select>
        <span className="ds-select-chevron" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path
              d="M4 6l4 4 4-4"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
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
