export type SemanticTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';

export const DS_COLORS = {
  background: 'var(--ds-bg)',
  surface: 'var(--ds-surface)',
  surfaceSecondary: 'var(--ds-surface-secondary)',
  surfaceHover: 'var(--ds-surface-hover)',
  textPrimary: 'var(--ds-text-primary)',
  textSecondary: 'var(--ds-text-secondary)',
  textTertiary: 'var(--ds-text-tertiary)',
  border: 'var(--ds-border)',
  borderStrong: 'var(--ds-border-strong)',
  primary: 'var(--ds-primary)',
  success: 'var(--ds-success)',
  warning: 'var(--ds-warning)',
  danger: 'var(--ds-danger)',
  info: 'var(--ds-info)',
} as const;

export const TONE_TOKEN_MAP: Readonly<
  Record<SemanticTone, { readonly bg: string; readonly border: string; readonly text: string; readonly dot: string }>
> = {
  neutral: {
    bg: 'var(--ds-neutral-soft)',
    border: 'var(--ds-neutral-border)',
    text: 'var(--ds-neutral-text)',
    dot: 'var(--ds-text-tertiary)',
  },
  primary: {
    bg: 'var(--ds-primary-soft)',
    border: 'var(--ds-primary-soft-border)',
    text: 'var(--ds-primary-text)',
    dot: 'var(--ds-primary)',
  },
  success: {
    bg: 'var(--ds-success-soft)',
    border: 'var(--ds-success-border)',
    text: 'var(--ds-success-text)',
    dot: 'var(--ds-success)',
  },
  warning: {
    bg: 'var(--ds-warning-soft)',
    border: 'var(--ds-warning-border)',
    text: 'var(--ds-warning-text)',
    dot: 'var(--ds-warning)',
  },
  danger: {
    bg: 'var(--ds-danger-soft)',
    border: 'var(--ds-danger-border)',
    text: 'var(--ds-danger-text)',
    dot: 'var(--ds-danger)',
  },
  info: {
    bg: 'var(--ds-info-soft)',
    border: 'var(--ds-info-border)',
    text: 'var(--ds-info-text)',
    dot: 'var(--ds-info)',
  },
};
