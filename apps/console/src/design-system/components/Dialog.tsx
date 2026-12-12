import { useEffect, useId, useRef } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './IconButton';

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string | undefined;
  readonly size?: 'sm' | 'md' | 'lg' | undefined;
  readonly footer?: React.ReactNode;
  readonly children: React.ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

function isTopmostModal(element: HTMLElement | null): boolean {
  if (element === null || typeof document === 'undefined') {
    return false;
  }
  const modals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  const topModal = modals[modals.length - 1];
  return topModal === element;
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  size = 'md',
  footer,
  children,
}: DialogProps): React.JSX.Element | null {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const mouseDownTargetRef = useRef<EventTarget | null>(null);
  const onCloseRef = useRef(onClose);

  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const dialogEl = dialogRef.current;
    if (dialogEl !== null) {
      const autoFocusTarget = dialogEl.querySelector<HTMLElement>('[data-autofocus]:not([disabled])');
      const bodyFocusables = bodyRef.current !== null ? getFocusableElements(bodyRef.current) : [];
      const footerFocusables =
        footerRef.current !== null ? getFocusableElements(footerRef.current) : [];
      const allFocusables = getFocusableElements(dialogEl);

      const initialTarget =
        autoFocusTarget ?? bodyFocusables[0] ?? footerFocusables[0] ?? allFocusables[0] ?? dialogEl;
      initialTarget.focus();
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      const currentDialog = dialogRef.current;
      if (currentDialog === null || !isTopmostModal(currentDialog)) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(currentDialog);
        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (first === undefined || last === undefined) {
          event.preventDefault();
          currentDialog.focus();
          return;
        }

        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || active === currentDialog || !currentDialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !currentDialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previousFocus !== null && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const hasDescription = description !== undefined && description.length > 0;
  const hasFooter = footer !== undefined && footer !== null;

  const content = (
    <div
      className="ds-overlay ds-overlay--modal"
      onMouseDown={(event) => {
        mouseDownTargetRef.current = event.target;
      }}
      onClick={(event) => {
        const startedOnBackdrop =
          mouseDownTargetRef.current === null || mouseDownTargetRef.current === event.currentTarget;
        mouseDownTargetRef.current = null;
        if (event.target === event.currentTarget && startedOnBackdrop) {
          event.stopPropagation();
          onCloseRef.current();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...(hasDescription ? { 'aria-describedby': descriptionId } : {})}
        tabIndex={-1}
        className={`ds-dialog ds-dialog--${size}`}
      >
        <div className="ds-dialog-header">
          <div className="ds-dialog-heading">
            <h2 id={titleId} className="ds-dialog-title">
              {title}
            </h2>
            {hasDescription ? (
              <p id={descriptionId} className="ds-dialog-description">
                {description}
              </p>
            ) : null}
          </div>
          <IconButton
            label="关闭"
            size="sm"
            variant="ghost"
            onClick={() => onCloseRef.current()}
            icon={
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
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
        <div ref={bodyRef} className="ds-dialog-body">
          {children}
        </div>
        {hasFooter ? (
          <div ref={footerRef} className="ds-dialog-footer">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
