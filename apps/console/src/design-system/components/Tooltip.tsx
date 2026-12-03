import { cloneElement, useId, useState } from 'react';
import type * as React from 'react';

export interface TooltipProps {
  readonly content: string;
  readonly children: React.ReactElement;
  readonly placement?: 'top' | 'bottom' | undefined;
}

export function Tooltip({
  content,
  children,
  placement = 'top',
}: TooltipProps): React.JSX.Element {
  const [visible, setVisible] = useState(false);
  const tooltipId = useId();

  if (content.trim().length === 0) {
    return children;
  }

  const childProps = children.props as { readonly 'aria-describedby'?: string | undefined };
  const existingDescribedBy =
    typeof childProps['aria-describedby'] === 'string' && childProps['aria-describedby'].length > 0
      ? childProps['aria-describedby']
      : undefined;

  const mergedDescribedBy = visible
    ? [existingDescribedBy, tooltipId].filter(Boolean).join(' ')
    : existingDescribedBy;

  const trigger = cloneElement(
    children as React.ReactElement<{ 'aria-describedby'?: string | undefined }>,
    mergedDescribedBy !== undefined ? { 'aria-describedby': mergedDescribedBy } : {},
  );

  const bubbleClasses = [
    'ds-tooltip',
    `ds-tooltip--${placement}`,
    visible ? 'ds-tooltip--visible' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className="ds-tooltip-wrap"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setVisible(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && visible) {
          event.stopPropagation();
          setVisible(false);
        }
      }}
    >
      {trigger}
      <span id={tooltipId} role="tooltip" className={bubbleClasses} aria-hidden={!visible}>
        {content}
      </span>
    </span>
  );
}
