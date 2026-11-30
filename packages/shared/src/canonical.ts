import { createHash } from 'node:crypto';
import { OpcError } from './errors.js';

export const MAX_CANONICAL_JSON_DEPTH = 64;

export interface CommandDigestInput {
  readonly operation: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly payload: unknown;
}

function assertNoLoneSurrogates(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new OpcError('VALIDATION_ERROR', 'String contains lone UTF-16 high surrogate', {
          index: i,
        });
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new OpcError('VALIDATION_ERROR', 'String contains lone UTF-16 low surrogate', {
        index: i,
      });
    }
  }
}

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function serializeNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new OpcError('VALIDATION_ERROR', 'Non-finite number is not valid in canonical JSON', {
      value: String(value),
    });
  }
  if (Math.trunc(value) === value && !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', 'Unsafe integer is not valid in canonical JSON', {
      value,
    });
  }
  if (Object.is(value, -0)) {
    return '0';
  }
  return JSON.stringify(value);
}

function serializeValue(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new OpcError('VALIDATION_ERROR', 'Maximum JSON recursion depth exceeded', {
      maxDepth: MAX_CANONICAL_JSON_DEPTH,
    });
  }

  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return serializeNumber(value);
    case 'string':
      assertNoLoneSurrogates(value);
      return JSON.stringify(value);
    case 'bigint':
    case 'undefined':
    case 'function':
    case 'symbol':
      throw new OpcError(
        'VALIDATION_ERROR',
        `Unsupported value type "${typeof value}" in canonical JSON`,
      );
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let i = 0; i < value.length; i++) {
          if (!Object.hasOwn(value, i)) {
            throw new OpcError('VALIDATION_ERROR', 'Sparse array is not valid in canonical JSON', {
              index: i,
            });
          }
          items.push(serializeValue(value[i], depth + 1));
        }
        return `[${items.join(',')}]`;
      }

      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new OpcError('VALIDATION_ERROR', 'Non-plain object is not valid in canonical JSON');
      }

      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort(compareUtf16CodeUnits);
      const entries: string[] = [];
      for (const key of keys) {
        assertNoLoneSurrogates(key);
        entries.push(`${JSON.stringify(key)}:${serializeValue(record[key], depth + 1)}`);
      }
      return `{${entries.join(',')}}`;
    }
    default:
      throw new OpcError(
        'VALIDATION_ERROR',
        `Unsupported value type "${typeof value}" in canonical JSON`,
      );
  }
}

/**
 * Serializes a JSON-compatible value into strict RFC 8785 (JCS) canonical JSON.
 */
export function canonicalizeJson(value: unknown): string {
  return serializeValue(value, 0);
}

/**
 * Computes a deterministic 64-character lowercase SHA-256 hex digest over a canonical command envelope.
 */
export function computeCommandDigest(input: CommandDigestInput): string {
  const canonical = canonicalizeJson({
    operation: input.operation,
    companyId: input.companyId,
    principalId: input.principalId,
    payload: input.payload,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
