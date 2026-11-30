import type { WebhookNotificationAdapter } from '@opc/gateway';
import { CommandBus } from '@opc/kernel';
import { OpcError, type OpcErrorCode } from '@opc/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { registerOpcRoutes } from './routes.js';

export type { OverviewQuotaView, OverviewResponse } from './routes.js';

export interface CreateOpcServerDeps {
  readonly pool: Pool;
  readonly bus?: CommandBus;
  readonly notifier?: WebhookNotificationAdapter;
  readonly consoleDistDir?: string;
}

const OPC_ERROR_HTTP_STATUS: Readonly<Record<OpcErrorCode, number>> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  SEPARATION_OF_DUTIES_VIOLATION: 403,
  NOT_FOUND_OR_FORBIDDEN: 404,
  VALIDATION_ERROR: 400,
  CONFLICT_CAS: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_STATE_TRANSITION: 409,
  COMPANY_STOPPED: 409,
  FENCING_EPOCH_STALE: 409,
  BUDGET_EXCEEDED: 402,
  QUOTA_EXCEEDED: 429,
  RESOURCE_BUSY: 429,
  UNKNOWN_EXTERNAL_EFFECT: 502,
};

function sanitizeForJson(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) {
    return value ?? null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForJson(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) {
      out[k] = sanitizeForJson(v, depth + 1);
    }
  }
  return out;
}

/**
 * Builds the OPC OS Phase 1 Fastify 5 monolith API + static Founder Console server.
 */
export function createOpcServer(deps: CreateOpcServerDeps): FastifyInstance {
  const bus = deps.bus ?? new CommandBus(deps.pool);
  const app = Fastify({
    logger: false,
    forceCloseConnections: true,
    routerOptions: {
      ignoreTrailingSlash: false,
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof OpcError) {
      const statusCode = OPC_ERROR_HTTP_STATUS[error.code];
      return reply.code(statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined
            ? { details: sanitizeForJson(error.details) }
            : {}),
        },
      });
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof (error as { statusCode: unknown }).statusCode === 'number'
    ) {
      const status = (error as { statusCode: number }).statusCode;
      if (status >= 400 && status < 500) {
        const message =
          error instanceof Error ? error.message : 'Invalid HTTP request';
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message,
          },
        });
      }
    }

    request.log.error({ err: error }, 'Unhandled server error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
  });

  registerOpcRoutes(app, {
    pool: deps.pool,
    bus,
    ...(deps.notifier !== undefined ? { notifier: deps.notifier } : {}),
    ...(deps.consoleDistDir !== undefined ? { consoleDistDir: deps.consoleDistDir } : {}),
  });

  return app;
}
