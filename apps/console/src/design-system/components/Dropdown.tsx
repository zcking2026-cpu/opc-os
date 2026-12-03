import { useEffect, useId, useRef, useState } from 'react';
import type * as React from 'react';

export interface DropdownItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly danger?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onSelect: () => void;
}

export interface DropdownProps {
  readonly trigger: React.ReactNode;
  readonly triggerLabel: string;
  readonly items: readonly DropdownItem[];
  readonly align?: 'left' | 'right' | undefined;
  readonly className?: string | undefined;
}

export function Dropdown({
  trigger,
  triggerLabel,
  items,
  align = 'right',
  className,
}: DropdownProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const pendingFocusRef = useRef<'first' | 'last' | null>(null);
  const itemsRef = useRef(items);

  itemsRef.current = items;

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }

    const pendingFocus = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (pendingFocus !== null) {
      const enabled = itemsRef.current.filter((item) => !item.disabled);
      const targetItem = pendingFocus === 'last' ? enabled[enabled.length - 1] : enabled[0];
      if (targetItem !== undefined) {
        itemRefs.current.get(targetItem.id)?.focus();
      }
    }

    const handleMouseDown = (event: MouseEvent): void => {
      const target = event.target;
      if (rootRef.current !== null && target instanceof Node && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      pendingFocusRef.current = 'first';
      setOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      pendingFocusRef.current = 'last';
      setOpen(true);
    }
  };

  const handleMenuItemKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    itemId: string,
  ): void => {
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }

    const enabledItems = items.filter((item) => !item.disabled);
    if (enabledItems.length === 0) {
      return;
    }

    const currentIndex = enabledItems.findIndex((item) => item.id === itemId);
    if (currentIndex === -1) {
      return;
    }

    let nextItem: DropdownItem | undefined;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      nextItem = enabledItems[(currentIndex + 1) % enabledItems.length];
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      nextItem = enabledItems[(currentIndex - 1 + enabledItems.length) % enabledItems.length];
    } else if (event.key === 'Home') {
      event.preventDefault();
      nextItem = enabledItems[0];
    } else if (event.key === 'End') {
      event.preventDefault();
      nextItem = enabledItems[enabledItems.length - 1];
    }

    if (nextItem !== undefined) {
      itemRefs.current.get(nextItem.id)?.focus();
    }
  };

  const rootClasses = ['ds-dropdown', className ?? ''].filter(Boolean).join(' ');

  return (
    <div ref={rootRef} className={rootClasses}>
      <button
        ref={triggerRef}
        type="button"
        className="ds-dropdown-trigger"
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        {...(open ? { 'aria-controls': menuId } : {})}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (next) {
              pendingFocusRef.current = 'first';
            }
            return next;
          });
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {trigger}
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={triggerLabel}
          className={`ds-dropdown-menu ds-dropdown-menu--${align}`}
        >
          {items.map((item) => {
            const isDisabled = Boolean(item.disabled);
            const itemClasses = [
              'ds-dropdown-item',
              item.danger ? 'ds-dropdown-item--danger' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <button
                key={item.id}
                ref={(node) => {
                  if (node !== null) {
                    itemRefs.current.set(item.id, node);
                  } else {
                    itemRefs.current.delete(item.id);
                  }
                }}
                type="button"
                role="menuitem"
                disabled={isDisabled}
                className={itemClasses}
                onClick={() => {
                  if (isDisabled) {
                    return;
                  }
                  setOpen(false);
                  triggerRef.current?.focus();
                  item.onSelect();
                }}
                onKeyDown={(event) => handleMenuItemKeyDown(event, item.id)}
              >
                <span className="ds-dropdown-item-label">{item.label}</span>
                {item.description !== undefined && item.description.length > 0 ? (
                  <span className="ds-dropdown-item-description">{item.description}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
