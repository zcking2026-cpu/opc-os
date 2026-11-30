import type { CommandExecutionResult } from '@opc/kernel';
import { OpcError, nonNegativeMicroUsd } from '@opc/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

export const UUID_PARAM_SCHEMA = z.object({
  id: z.string().uuid(),
});

export const MICRO_USD_STRING_SCHEMA = z
  .string()
  .regex(/^\d+$/, 'Micro-USD amount must be a non-negative integer string');

/**
 * Parses a Micro-USD monetary input strictly as a non-negative integer decimal string (`/^\d+$/`)
 * or a non-negative safe integer (`BigInt`), rejecting floats and negative numbers.
 */
export const MICRO_USD_INPUT_SCHEMA = z
  .union([
    MICRO_USD_STRING_SCHEMA,
    z
      .number()
      .int('Micro-USD amount must be an integer')
      .nonnegative('Micro-USD amount must be non-negative')
      .refine((value) => Number.isSafeInteger(value), {
        message: 'Micro-USD integer is out of safe range',
      }),
  ])
  .transform((value) => nonNegativeMicroUsd(BigInt(value)));

export const SIGNED_BIGINT_STRING_SCHEMA = z
  .string()
  .regex(/^-?\d+$/, 'Signed minor integer must be a decimal integer string');

const MIN_SIGNED_INT64 = -(1n << 63n);
const MAX_SIGNED_INT64 = (1n << 63n) - 1n;

/**
 * Parses a signed 64-bit minor-unit integer input strictly as a decimal string (`/^-?\d+$/`)
 * or a safe integer (`BigInt`), rejecting floats, explicit `+` signs, and out-of-range numbers.
 */
export const SIGNED_BIGINT_INPUT_SCHEMA = z
  .union([
    SIGNED_BIGINT_STRING_SCHEMA,
    z
      .number()
      .int('Signed minor integer must be an integer')
      .refine((value) => Number.isSafeInteger(value), {
        message: 'Signed minor integer is out of safe range',
      }),
  ])
  .transform((value) => BigInt(value))
  .refine((value) => value >= MIN_SIGNED_INT64 && value <= MAX_SIGNED_INT64, {
    message: 'Signed minor integer exceeds signed 64-bit integer bounds',
  });

export const SHA256_HEX_SCHEMA = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Digest must be a 64-character lowercase hex SHA-256');

export const BOOLEAN_QUERY_SCHEMA = z.enum(['true', 'false', '1', '0']);

export const NON_NEG_INT_QUERY_SCHEMA = z
  .string()
  .regex(/^\d+$/, 'Must be a non-negative integer')
  .transform((value) => Number(value))
  .refine((value) => Number.isSafeInteger(value) && value >= 0, {
    message: 'Integer is out of safe range',
  });

export function positiveIntQuerySchema(max: number) {
  return z
    .string()
    .regex(/^[1-9]\d*$/, 'Must be a positive integer')
    .transform((value) => Number(value))
    .refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= max, {
      message: `Integer must be between 1 and ${max}`,
    });
}

export function parseBooleanQuery(raw: 'true' | 'false' | '1' | '0'): boolean {
  return raw === 'true' || raw === '1';
}

export function normalizeEmptyBody(body: unknown): unknown {
  return body === undefined ? {} : body;
}

const FORBIDDEN_JSON_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively converts `bigint` values to decimal strings and `Date` values to ISO strings
 * so Fastify JSON serialization never fails on `BigInt` micro-USD or basis-point counters.
 * Protects against cycles (`[Circular]`), deep nesting (`[MaxDepth]`), and prototype pollution keys.
 */
export function serializeJsonSafe(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (depth > 32) {
    return '[MaxDepth]';
  }
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => serializeJsonSafe(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined && !FORBIDDEN_JSON_OBJECT_KEYS.has(k)) {
        out[k] = serializeJsonSafe(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function parseWithZod<T extends z.ZodTypeAny>(
  schema: T,
  input: unknown,
  label: string,
): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${label}`, {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

export function resolveIdempotencyKey(
  bodyKey: string | undefined,
  request: FastifyRequest,
): string {
  const headerKey = request.headers['idempotency-key'];
  const raw = bodyKey ?? (typeof headerKey === 'string' ? headerKey : undefined);
  if (raw === undefined || raw.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'idempotencyKey is required');
  }
  return raw.trim();
}

export async function sendCommandResult<T extends object>(
  reply: FastifyReply,
  execResult: CommandExecutionResult<T>,
  createdStatus: 200 | 201 = 200,
): Promise<FastifyReply> {
  return await reply.code(execResult.replayed ? 200 : createdStatus).send(
    serializeJsonSafe({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    }),
  );
}
