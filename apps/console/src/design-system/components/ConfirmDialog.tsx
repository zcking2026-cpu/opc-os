import type * as React from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel?: string | undefined;
  readonly cancelLabel?: string | undefined;
  readonly tone?: 'danger' | 'warning' | 'primary' | undefined;
  readonly busy?: boolean | undefined;
  readonly children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  tone = 'primary',
  busy = false,
  children,
}: ConfirmDialogProps): React.JSX.Element {
  const handleSafeClose = (): void => {
    if (!busy) {
      onClose();
    }
  };

  const confirmVariant = tone === 'danger' ? 'danger' : 'primary';
  const confirmClassName = tone === 'warning' ? 'ds-btn--warning-tone' : undefined;

  return (
    <Dialog
      open={open}
      onClose={handleSafeClose}
      title={title}
      description={description}
      size="sm"
      footer={
        <div className="ds-confirm-actions">
          <Button variant="secondary" disabled={busy} onClick={handleSafeClose}>
            {cancelLabel}
          </Button>
          <Button
            variant={confirmVariant}
            loading={busy}
            onClick={onConfirm}
            {...(confirmClassName !== undefined ? { className: confirmClassName } : {})}
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {children}
    </Dialog>
  );
}
