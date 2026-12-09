/**
 * Pure secret/credential redaction helpers for public projections (SSE outbox events,
 * action.prepared outbox envelopes, and destination strings).
 * Zero server/kernel/domain imports so `@opc/shared` stays at the foundation layer.
 */

const CREDENTIAL_KEY_GROUP =
  '(?:access[-_]?token|auth[-_]?token|authorization|auth|access[-_]?key|api[-_]?key|apikey|api[-_]?token|private[-_]?key|client[-_]?secret|session[-_]?token|refresh[-_]?token|bearer[-_]?token|token|password|passwd|pwd|secret|credential|cookie)';

const CREDENTIAL_ASSIGNMENT_RE = new RegExp(
  String.raw`((?:^|[?&\s;,/(\[{:："'\x60=])${CREDENTIAL_KEY_GROUP}\s*=\s*)(?!(?:${CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|["'][^\s&;,]+|[^\s&;,"']+)`,
  'gi',
);

const INLINE_SECRET_PATTERN = new RegExp(
  String.raw`(\bBearer\s+\S+|\b(?:sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b|(?:^|[?&\s;,/(\[{:："'\x60=])${CREDENTIAL_KEY_GROUP}\s*=\s*(?!(?:${CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;#]+)|[^@\s/:]+:[^@\s]+@)`,
  'i',
);

const URL_COMPONENT_HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;
const LONG_HEX_SECRET_PATTERN = /\b[0-9a-f]{32,}\b/i;
const LONG_HEX_SECRET_GLOBAL_PATTERN = /\b[0-9a-f]{32,}\b/gi;

const SECRET_OBJECT_KEY_RE =
  /^(?:api[-_]?key|apikey|api[-_]?token|access[-_]?token|refresh[-_]?token|auth[-_]?token|session[-_]?token|bearer[-_]?token|authorization|password|passwd|pwd|secret|client[-_]?secret|private[-_]?key|credential|cookie|raw[-_]?token)$/i;

const DESTINATION_LIKE_KEY_RE =
  /(?:business[-_]?key|target[-_]?ref|destination|endpoint|url|uri|webhook|callback)/i;

const URL_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

function containsSensitiveSecret(value: string): boolean {
  return INLINE_SECRET_PATTERN.test(value) || URL_COMPONENT_HEX_SECRET_PATTERN.test(value);
}

function redactUrlMatch(matchedUrl: string): string {
  try {
    const parsed = new URL(matchedUrl);
    if (
      containsSensitiveSecret(parsed.hostname) ||
      containsSensitiveSecret(parsed.host)
    ) {
      return '[redacted-url]';
    }
    const hasSecretParts =
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      INLINE_SECRET_PATTERN.test(matchedUrl) ||
      URL_COMPONENT_HEX_SECRET_PATTERN.test(parsed.pathname);
    if (hasSecretParts) {
      return parsed.hostname.length > 0 ? `${parsed.protocol}//${parsed.host}` : '[redacted-url]';
    }
    const pathname = parsed.pathname === '/' && !matchedUrl.endsWith('/') ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return '[redacted-url]';
  }
}

function redactSensitiveTextInternal(raw: string, redactStandaloneHex: boolean): string {
  if (raw.length === 0) {
    return raw;
  }
  let out = raw.replace(URL_SCHEME_RE, (matchedUrl) => redactUrlMatch(matchedUrl));
  out = out.replace(CREDENTIAL_ASSIGNMENT_RE, '$1[REDACTED]');
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b/gi, '[REDACTED]');
  out = out.replace(/[^@\s/:]+:[^@\s]+@/g, '[REDACTED]@');
  if (redactStandaloneHex && LONG_HEX_SECRET_PATTERN.test(out)) {
    out = out.replace(LONG_HEX_SECRET_GLOBAL_PATTERN, '[REDACTED]');
  }
  return out;
}

/**
 * Redacts embedded URL credentials, query strings, fragments, bearer/API tokens,
 * inline `key=value` secrets, and standalone 32+ hex secrets from a destination or business key string.
 */
export function redactSensitiveDestinationText(raw: string): string {
  return redactSensitiveTextInternal(raw, true);
}

const MAX_SANITIZE_DEPTH = 16;

function sanitizeValueForPublicView(
  value: unknown,
  parentKey: string | null,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    const isDestinationKey = parentKey !== null && DESTINATION_LIKE_KEY_RE.test(parentKey);
    return redactSensitiveTextInternal(value, isDestinationKey);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH || seen.has(value)) {
    return '[redacted-nested]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValueForPublicView(item, parentKey, depth + 1, seen));
    }
    const record = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(record)) {
      if (SECRET_OBJECT_KEY_RE.test(key) && entryVal !== null && entryVal !== undefined) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizeValueForPublicView(entryVal, key, depth + 1, seen);
      }
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a deep-sanitized copy of an outbox event payload safe for public SSE projections,
 * redacting secret keys, embedded URL credentials/query parameters/fragments, and inline tokens
 * while preserving legitimate SHA-256 hashes (e.g., `paramsHash`, `contentHash`) and UUIDs.
 */
export function sanitizeEventPayloadForPublicView(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeValueForPublicView(payload, null, 0, new WeakSet<object>()) as Record<
    string,
    unknown
  >;
}
