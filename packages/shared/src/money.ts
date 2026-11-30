import { OpcError } from './errors.js';

/**
 * Branded integer monetary amount in micro-USD (1 USD = 1_000_000n).
 */
export type MicroUsd = bigint & { readonly __brand: 'MicroUsd' };

export const MICRO_USD_PER_USD = 1_000_000n;

const USD_DECIMAL_REGEX = /^(-?)(\d+)(?:\.(\d{1,6}))?$/;

/**
 * Brands an arbitrary `bigint` as `MicroUsd`.
 */
export function microUsd(value: bigint): MicroUsd {
  return value as MicroUsd;
}

/**
 * Brands a `bigint` as `MicroUsd` after asserting it is non-negative (`>= 0n`).
 */
export function nonNegativeMicroUsd(value: bigint): MicroUsd {
  if (value < 0n) {
    throw new OpcError('VALIDATION_ERROR', 'MicroUsd amount must be non-negative', {
      value: value.toString(),
    });
  }
  return microUsd(value);
}

/**
 * Parses an exact decimal USD string (up to 6 fractional digits) into `MicroUsd` without floating-point arithmetic.
 */
export function usdStringToMicroUsd(decimalStr: string): MicroUsd {
  const match = USD_DECIMAL_REGEX.exec(decimalStr);
  if (match === null) {
    throw new OpcError('VALIDATION_ERROR', 'Invalid USD decimal string', {
      input: decimalStr,
    });
  }

  const signPart = match[1];
  const wholePart = match[2];
  const fracPart = match[3] ?? '';

  if (wholePart === undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Invalid USD decimal string', {
      input: decimalStr,
    });
  }

  const whole = BigInt(wholePart);
  const frac = BigInt(fracPart.padEnd(6, '0'));
  const magnitude = whole * MICRO_USD_PER_USD + frac;

  if (signPart === '-' && magnitude !== 0n) {
    return microUsd(-magnitude);
  }
  return microUsd(magnitude);
}

/**
 * Formats a `MicroUsd` integer amount into a fixed 6-decimal USD string.
 */
export function formatMicroUsd(value: MicroUsd): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / MICRO_USD_PER_USD;
  const frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}
