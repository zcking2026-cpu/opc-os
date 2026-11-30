export type ParsedOptionalStringResult =
  | { readonly ok: true; readonly value?: string }
  | { readonly ok: false; readonly message: string };

export type ParsedRequiredStringResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string };

export type ParsedIntResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly message: string };

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * Resolves the initial `capabilityRef` text value only while the input remains untouched.
 * Once the user edits or clears the input (`touched === true`), their text (including `""`) is preserved.
 */
export function resolveInitialCapabilityRef(
  currentValue: string,
  touched: boolean,
  availableCapabilities: readonly string[],
): string {
  if (touched || currentValue.length > 0) {
    return currentValue;
  }
  return availableCapabilities[0] ?? '';
}

/**
 * Validates an optional non-negative integer micro-USD string (`/^\d+$/`).
 * Rejects decimals, signs, or non-numeric strings instead of silently dropping them.
 */
export function parseOptionalMicroUsdInput(raw: string): ParsedOptionalStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message:
        'Trial budget cap (µUSD) must be a non-negative integer string (e.g. 250000), without decimals or signs.',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a required non-negative integer micro-USD string (`/^\d+$/`).
 */
export function parseRequiredMicroUsdInput(
  raw: string,
  label: string,
): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a non-negative integer micro-USD string (e.g. 100000), without decimals or signs.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a required 64-character lowercase SHA-256 hex digest.
 */
export function parseSha256HexInput(raw: string, label: string): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  if (!SHA256_HEX_REGEX.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a 64-character lowercase hex SHA-256 digest.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates an optional UUID string.
 */
export function parseOptionalUuidInput(raw: string, label: string): ParsedOptionalStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true };
  }
  if (!UUID_REGEX.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a valid UUID.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates an optional non-negative safe integer input (empty defaults to `0`).
 */
export function parseOptionalNonNegSafeIntInput(raw: string, label: string): ParsedIntResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: 0 };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a non-negative safe integer.`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      ok: false,
      message: `${label} is out of safe integer range.`,
    };
  }
  return { ok: true, value: parsed };
}

/**
 * Validates a required positive safe integer (`>= 1`).
 */
export function parsePositiveSafeIntInput(raw: string, label: string): ParsedIntResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a positive integer.`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return {
      ok: false,
      message: `${label} must be at least 1.`,
    };
  }
  return { ok: true, value: parsed };
}

/**
 * Splits a comma-separated string into trimmed non-empty items.
 */
export function splitCsvInput(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Formats integer basis points (`10000` = `100.00%`) using exact `BigInt` math.
 */
export function formatBpsPercent(rawBps: string | number): string {
  try {
    const val = typeof rawBps === 'number' ? BigInt(Math.trunc(rawBps)) : BigInt(rawBps);
    const negative = val < 0n;
    const abs = negative ? -val : val;
    const whole = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, '0');
    return `${negative ? '-' : ''}${whole.toString()}.${frac}%`;
  } catch {
    return String(rawBps);
  }
}

/**
 * Resolves the `<select>` value for reparenting so a stale stored target ID falls back to the first valid candidate.
 */
export function resolveReparentTarget(
  storedTargetId: string | undefined,
  candidateParentIds: readonly string[],
): string {
  if (storedTargetId !== undefined && candidateParentIds.includes(storedTargetId)) {
    return storedTargetId;
  }
  return candidateParentIds[0] ?? '';
}

const MIN_SIGNED_INT64 = -(1n << 63n);
const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
const STRICT_ISO_WITH_TZ_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Validates a required signed 64-bit decimal minor-unit integer string (`/^-?\d+$/`).
 */
export function parseSignedMinorUnitInput(raw: string, label: string): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^-?\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a signed integer decimal string (e.g. 100000 or -5000), without decimals or + signs.`,
    };
  }
  const value = BigInt(trimmed);
  if (value < MIN_SIGNED_INT64 || value > MAX_SIGNED_INT64) {
    return {
      ok: false,
      message: `${label} exceeds signed 64-bit integer bounds.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates an optional signed 64-bit decimal minor-unit integer string.
 */
export function parseOptionalSignedMinorUnitInput(
  raw: string,
  label: string,
): ParsedOptionalStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true };
  }
  return parseSignedMinorUnitInput(trimmed, label);
}

/**
 * Validates a required non-negative 64-bit integer string (`/^\d+$/`, `<= 2^63 - 1`) for deterministic integer weights.
 */
export function parseNonNegativeBigIntInput(raw: string, label: string): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a non-negative integer decimal string (without decimals or signs).`,
    };
  }
  const value = BigInt(trimmed);
  if (value > MAX_SIGNED_INT64) {
    return {
      ok: false,
      message: `${label} exceeds signed 64-bit integer bounds.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a 3-letter uppercase ISO currency code (`/^[A-Z]{3}$/`).
 */
export function parseCurrencyCodeInput(raw: string): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  if (!/^[A-Z]{3}$/.test(trimmed)) {
    return {
      ok: false,
      message: 'Currency must be a 3-letter uppercase ISO currency code (e.g. USD, EUR, JPY).',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a currency exponent integer (`0..9`).
 */
export function parseCurrencyExponentInput(raw: string): ParsedIntResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: 'Currency exponent must be an integer between 0 and 9.',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 9) {
    return {
      ok: false,
      message: 'Currency exponent must be an integer between 0 and 9.',
    };
  }
  return { ok: true, value: parsed };
}

/**
 * Formats an exact `BigInt` minor-unit amount for a given currency and exponent (`0..9`).
 */
export function formatMinorUnitAmount(
  rawMinor: string,
  currency: string,
  exponent: number,
): string {
  try {
    const val = BigInt(rawMinor);
    const negative = val < 0n;
    const abs = negative ? -val : val;
    const prefix = negative ? `-${currency}` : currency;
    if (exponent <= 0) {
      return `${prefix} ${abs.toString()}`;
    }
    const divisor = 10n ** BigInt(exponent);
    const whole = abs / divisor;
    const frac = (abs % divisor).toString().padStart(exponent, '0');
    return `${prefix} ${whole.toString()}.${frac}`;
  } catch {
    return `${currency} ${rawMinor}`;
  }
}

/**
 * Validates a strict ISO-8601 timestamp containing an explicit timezone (`Z` or `±HH:MM`)
 * and returns its normalized UTC ISO string.
 */
export function parseStrictIsoWithTzInput(raw: string, label: string): ParsedRequiredStringResult {
  const trimmed = raw.trim();
  const match = STRICT_ISO_WITH_TZ_REGEX.exec(trimmed);
  if (match === null) {
    return {
      ok: false,
      message: `${label} must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-01T10:00:00Z).`,
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day ||
    utcCheck.getUTCHours() !== hour ||
    utcCheck.getUTCMinutes() !== minute ||
    utcCheck.getUTCSeconds() !== second
  ) {
    return {
      ok: false,
      message: `${label} is not a valid calendar timestamp.`,
    };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return {
      ok: false,
      message: `${label} is not a valid timestamp.`,
    };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

export type SilenceablePriorityDto = 'P1' | 'P2' | 'P3';

/**
 * Validates silenceable attention priorities (`P1 | P2 | P3`), explicitly rejecting `P0`.
 */
export function parseSilencePrioritiesInput(
  priorities: readonly string[],
):
  | { readonly ok: true; readonly value: readonly SilenceablePriorityDto[] }
  | { readonly ok: false; readonly message: string } {
  const rank: Readonly<Record<SilenceablePriorityDto, number>> = { P1: 1, P2: 2, P3: 3 };
  const set = new Set<SilenceablePriorityDto>();
  for (const item of priorities) {
    const clean = item.trim();
    if (clean.toUpperCase() === 'P0') {
      return {
        ok: false,
        message: 'P0 critical alerts cannot be silenced (critical alert immunity).',
      };
    }
    if (clean !== 'P1' && clean !== 'P2' && clean !== 'P3') {
      return {
        ok: false,
        message: `Invalid silenceable priority "${item}"; allowed values are P1, P2, P3.`,
      };
    }
    set.add(clean);
  }
  return {
    ok: true,
    value: [...set].sort((a, b) => rank[a] - rank[b]),
  };
}

export interface ParsedReplayTraceCallInput {
  readonly tick: number;
  readonly key: string;
  readonly operation: string;
  readonly target: string;
  readonly requestHash: string;
  readonly outcome: 'OBSERVED' | 'UNKNOWN' | 'REJECTED';
  readonly resultHash?: string;
}

/**
 * Parses an optional JSON array of `ReplayTraceCall` fixture items without `any`.
 */
export function parseJsonTraceCallsInput(
  raw: string,
  label: string,
):
  | { readonly ok: true; readonly value?: readonly ParsedReplayTraceCallInput[] }
  | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { ok: false, message: `${label} must be valid JSON.` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, message: `${label} must be a JSON array of trace calls.` };
  }
  const out: ParsedReplayTraceCallInput[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry: unknown = parsed[i];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, message: `${label}[${i}] must be a trace call object.` };
    }
    const rec = entry as Record<string, unknown>;
    const tick = rec['tick'];
    const key = rec['key'];
    const operation = rec['operation'];
    const target = rec['target'];
    const requestHash = rec['requestHash'];
    const outcome = rec['outcome'];
    const resultHash = rec['resultHash'];
    if (typeof tick !== 'number' || !Number.isSafeInteger(tick) || tick < 0) {
      return { ok: false, message: `${label}[${i}].tick must be a non-negative integer.` };
    }
    if (
      typeof key !== 'string' ||
      key.trim().length === 0 ||
      typeof operation !== 'string' ||
      operation.trim().length === 0 ||
      typeof target !== 'string' ||
      target.trim().length === 0 ||
      typeof requestHash !== 'string' ||
      requestHash.trim().length === 0
    ) {
      return {
        ok: false,
        message: `${label}[${i}] requires non-empty key, operation, target, and requestHash.`,
      };
    }
    if (outcome !== 'OBSERVED' && outcome !== 'UNKNOWN' && outcome !== 'REJECTED') {
      return {
        ok: false,
        message: `${label}[${i}].outcome must be OBSERVED, UNKNOWN, or REJECTED.`,
      };
    }
    if (resultHash !== undefined && (typeof resultHash !== 'string' || resultHash.trim().length === 0)) {
      return {
        ok: false,
        message: `${label}[${i}].resultHash must be a non-empty string when provided.`,
      };
    }
    out.push({
      tick,
      key: key.trim(),
      operation: operation.trim(),
      target: target.trim(),
      requestHash: requestHash.trim(),
      outcome,
      ...(typeof resultHash === 'string' ? { resultHash: resultHash.trim() } : {}),
    });
  }
  return { ok: true, value: out };
}
