import type { CommandExecutionResult } from '@opc/kernel';
import { OpcError } from '@opc/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

export const UUID_PARAM_SCHEMA = z.object({
  id: z.string().uuid(),
});

export const MICRO_USD_STRING_SCHEMA = z
  .string()
  .regex(/^\d+$/, 'Micro-USD amount must be a non-negative integer string');

export const BOOLEAN_QUERY_SCHEMA = z.enum(['true', 'false', '1', '0']);

export const NON_NEG_INT_QUERY_SCHEMA = z
  .string()
  .regex(/^\d+$/, 'Must be a non-negative integer')
  .transform((value) => Number(value))
  .refine((value) => Number.isSafeInteger(value) && value >= 0, {
    message: 'Integer is out of safe range',
  });

export function parseBooleanQuery(raw: 'true' | 'false' | '1' | '0'): boolean {
  return raw === 'true' || raw === '1';
}

export function normalizeEmptyBody(body: unknown): unknown {
  return body === undefined ? {} : body;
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
  return await reply.code(execResult.replayed ? 200 : createdStatus).send({
    ...execResult.result,
    commandId: execResult.commandId,
    replayed: execResult.replayed,
  });
}
