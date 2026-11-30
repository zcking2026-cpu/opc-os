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
