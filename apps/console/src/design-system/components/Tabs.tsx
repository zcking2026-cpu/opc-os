import { useRef } from 'react';
import type * as React from 'react';
import type { SemanticTone } from '../colors';

export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly count?: number | string | undefined;
  readonly badgeTone?: SemanticTone | undefined;
  readonly disabled?: boolean | undefined;
}

export interface TabsProps {
  readonly items: readonly TabItem[];
  readonly activeId: string;
  readonly onChange: (id: string) => void;
  readonly ariaLabel: string;
  readonly variant?: 'underline' | 'pill' | undefined;
  readonly className?: string | undefined;
}

export function Tabs({
  items,
  activeId,
  onChange,
  ariaLabel,
  variant = 'underline',
  className,
}: TabsProps): React.JSX.Element {
  const tabRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const enabledItems = items.filter((item) => !item.disabled);
  const activeIsEnabled = enabledItems.some((item) => item.id === activeId);
  const fallbackTabbableId = enabledItems[0]?.id;

  const focusAndSelect = (target: TabItem | undefined): void => {
    if (target === undefined || target.disabled) {
      return;
    }
    const el = tabRefs.current.get(target.id);
    if (el !== null && el !== undefined) {
      el.focus();
    }
    if (target.id !== activeId) {
      onChange(target.id);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentId: string): void => {
    if (enabledItems.length === 0) {
      return;
    }
    const currentIndex = enabledItems.findIndex((item) => item.id === currentId);
    if (currentIndex === -1) {
      return;
    }

    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const nextIndex = (currentIndex + 1) % enabledItems.length;
      focusAndSelect(enabledItems[nextIndex]);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const prevIndex = (currentIndex - 1 + enabledItems.length) % enabledItems.length;
      focusAndSelect(enabledItems[prevIndex]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusAndSelect(enabledItems[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusAndSelect(enabledItems[enabledItems.length - 1]);
    }
  };

  const listClasses = ['ds-tabs', `ds-tabs--${variant}`, className ?? ''].filter(Boolean).join(' ');

  return (
    <div className={listClasses} role="tablist" aria-label={ariaLabel}>
      {items.map((item) => {
        const isActive = item.id === activeId;
        const isDisabled = Boolean(item.disabled);
        const isTabbable = !isDisabled && (activeIsEnabled ? isActive : item.id === fallbackTabbableId);

        const tabClasses = ['ds-tab', isActive ? 'ds-tab--active' : ''].filter(Boolean).join(' ');
        const countClasses = [
          'ds-tab-count',
          item.badgeTone !== undefined ? `ds-tab-count--${item.badgeTone}` : 'ds-tab-count--default',
        ].join(' ');

        return (
          <button
            key={item.id}
            ref={(node) => {
              if (node !== null) {
                tabRefs.current.set(item.id, node);
              } else {
                tabRefs.current.delete(item.id);
              }
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isTabbable ? 0 : -1}
            disabled={isDisabled}
            className={tabClasses}
            onClick={() => {
              if (!isDisabled && item.id !== activeId) {
                onChange(item.id);
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, item.id)}
          >
            <span className="ds-tab-label">{item.label}</span>
            {item.count !== undefined ? <span className={countClasses}>{item.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
