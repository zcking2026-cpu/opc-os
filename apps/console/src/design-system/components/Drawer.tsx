import { useEffect, useId, useRef } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './IconButton';

export interface DrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly side?: 'right' | 'left' | undefined;
  readonly width?: 'sm' | 'md' | 'lg' | undefined;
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

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  side = 'right',
  width = 'md',
  footer,
  children,
}: DrawerProps): React.JSX.Element | null {
  const titleId = useId();
  const subtitleId = useId();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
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

    const drawerEl = drawerRef.current;
    if (drawerEl !== null) {
      const autoFocusTarget = drawerEl.querySelector<HTMLElement>('[data-autofocus]:not([disabled])');
      const bodyFocusables = bodyRef.current !== null ? getFocusableElements(bodyRef.current) : [];
      const allFocusables = getFocusableElements(drawerEl);

      const initialTarget = autoFocusTarget ?? bodyFocusables[0] ?? allFocusables[0] ?? drawerEl;
      initialTarget.focus();
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      const currentDrawer = drawerRef.current;
      if (currentDrawer === null || !isTopmostModal(currentDrawer)) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(currentDrawer);
        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (first === undefined || last === undefined) {
          event.preventDefault();
          currentDrawer.focus();
          return;
        }

        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || active === currentDrawer || !currentDrawer.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !currentDrawer.contains(active)) {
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

  const hasSubtitle = subtitle !== undefined && subtitle.length > 0;
  const hasFooter = footer !== undefined && footer !== null;

  const content = (
    <div
      className={`ds-overlay ds-overlay--drawer ds-overlay--drawer-${side}`}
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
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...(hasSubtitle ? { 'aria-describedby': subtitleId } : {})}
        tabIndex={-1}
        className={`ds-drawer ds-drawer--${side} ds-drawer--${width}`}
      >
        <div className="ds-drawer-header">
          <div className="ds-drawer-heading">
            <h2 id={titleId} className="ds-drawer-title">
              {title}
            </h2>
            {hasSubtitle ? (
              <p id={subtitleId} className="ds-drawer-subtitle">
                {subtitle}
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
        <div ref={bodyRef} className="ds-drawer-body">
          {children}
        </div>
        {hasFooter ? <div className="ds-drawer-footer">{footer}</div> : null}
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
