import './composites.css';

export interface AgentAvatarProps {
  readonly name: string;
  readonly role?: string | null;
  readonly kind?: 'agent' | 'human' | 'service' | 'team';
  readonly size?: 'sm' | 'md' | 'lg';
  readonly decorative?: boolean;
  readonly className?: string;
}

type AvatarTone = 'primary' | 'info' | 'success' | 'warning' | 'ops' | 'neutral';

const AVATAR_TONES: readonly AvatarTone[] = ['primary', 'info', 'success', 'warning', 'ops', 'neutral'];

function hashToTone(seed: string): AvatarTone {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = Math.abs(hash) % AVATAR_TONES.length;
  return AVATAR_TONES[index] ?? 'primary';
}

function extractInitials(name: string, kind: 'agent' | 'human' | 'service' | 'team'): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return kind === 'human' ? '人' : kind === 'team' ? '组' : 'AI';
  }
  // Chinese / CJK characters: prefer up to 2 compact characters (or last 2 for 3-4 char human names)
  const cjkChars = trimmed.match(/[\u4e00-\u9fa5]/g);
  if (cjkChars !== null && cjkChars.length > 0) {
    if (kind === 'human' && cjkChars.length >= 3 && cjkChars.length <= 4) {
      return cjkChars.slice(-2).join('');
    }
    return cjkChars.slice(0, 2).join('');
  }
  // Latin / alphanumeric identifiers (split on whitespace, hyphens, underscores, slashes, dots)
  const parts = trimmed
    .split(/[\s\-_/.:@]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const first = parts[0]?.[0] ?? '';
    const second = parts[1]?.[0] ?? '';
    const combined = `${first}${second}`.toUpperCase();
    if (combined.length > 0) {
      return combined;
    }
  }
  return trimmed.slice(0, 2).toUpperCase();
}

function renderKindGlyph(kind: 'service' | 'team') {
  if (kind === 'service') {
    return (
      <svg
        className="ds-avatar-icon"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
      >
        <rect x="2.5" y="3" width="11" height="4" rx="1" />
        <rect x="2.5" y="9" width="11" height="4" rx="1" />
        <circle cx="5" cy="5" r="0.6" fill="currentColor" />
        <circle cx="5" cy="11" r="0.6" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      className="ds-avatar-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <circle cx="6" cy="5.5" r="2.2" />
      <circle cx="11" cy="6.2" r="1.7" />
      <path d="M2.2 13c.5-2 2-3.2 3.8-3.2s3.3 1.2 3.8 3.2" strokeLinecap="round" />
      <path d="M10.4 10.2c1.4.2 2.6 1.1 3.1 2.8" strokeLinecap="round" />
    </svg>
  );
}

export function AgentAvatar({
  name,
  role,
  kind = 'agent',
  size = 'md',
  decorative = false,
  className,
}: AgentAvatarProps) {
  const tone = hashToTone(`${kind}:${name.trim().toLowerCase()}:${role?.trim().toLowerCase() ?? ''}`);
  const initials = extractInitials(name, kind);
  const label = role !== undefined && role !== null && role.trim().length > 0
    ? `${name}（${role.trim()}）`
    : name;
  const classes = [
    'ds-avatar',
    `ds-avatar--${size}`,
    `ds-avatar--tone-${tone}`,
    `ds-avatar--kind-${kind}`,
    className?.trim() ?? '',
  ]
    .filter((item) => item.length > 0)
    .join(' ');

  return (
    <span
      className={classes}
      {...(decorative
        ? { 'aria-hidden': true as const }
        : { role: 'img', 'aria-label': label, title: label })}
    >
      {kind === 'service' || kind === 'team' ? (
        renderKindGlyph(kind)
      ) : decorative ? (
        <span className="ds-avatar-initials" data-initials={initials} aria-hidden="true" />
      ) : (
        initials
      )}
      {size !== 'sm' && (
        <span className="ds-avatar-kind-dot" aria-hidden="true">
          <span className={`ds-avatar-kind-dot-inner ds-avatar-kind-dot-inner--${kind}`} />
        </span>
      )}
    </span>
  );
}
