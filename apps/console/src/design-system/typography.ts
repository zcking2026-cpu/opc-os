export const DS_TYPOGRAPHY = {
  fontSans: 'var(--ds-font-sans)',
  fontMono: 'var(--ds-font-mono)',
  roles: {
    pageTitle: { size: '22px', weight: 600, lineHeight: 1.3 },
    sectionTitle: { size: '16px', weight: 600, lineHeight: 1.4 },
    cardTitle: { size: '14px', weight: 600, lineHeight: 1.45 },
    body: { size: '14px', weight: 400, lineHeight: 1.6 },
    caption: { size: '12px', weight: 400, lineHeight: 1.5 },
    technical: { size: '12px', weight: 500, lineHeight: 1.45, family: 'var(--ds-font-mono)' },
    metric: { size: '24px', weight: 700, lineHeight: 1.2, fontVariantNumeric: 'tabular-nums' },
  },
} as const;
