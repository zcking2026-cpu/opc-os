import { randomUUID } from 'node:crypto';
import { reconcileCompanyPromotedToolsFromDb } from '@opc/evolution';
import {
  buildPlaywrightBrowserMcpConfig,
  type ExternalMcpManager,
  type ExternalMcpServerConfig,
  type ExternalMcpServerView,
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type McpToolDescriptor,
  type SandboxRunnerPort,
} from '@opc/gateway';
import {
  lockCompanyGuard,
  wasDeniedAuditRecorded,
  withTransaction,
  type CommandBus,
  type DeniedAuditEntry,
  type ResolvedBearerIdentity,
} from '@opc/kernel';
import { OpcError, type CompanyId, type OpcErrorCode } from '@opc/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import { parseWithZod } from './http-utils.js';

export interface QaMcpIsolationPolicy {
  readonly reservedServerIds?: readonly string[];
  readonly denyRawStdio?: boolean;
  readonly denyPlaywrightPreset?: boolean;
  readonly allowedHttpOrigins?: readonly string[];
}

const QA_MCP_ISOLATION_POLICY_SYMBOL = Symbol.for('opc.server.qaMcpIsolationPolicy');

/**
 * Attaches an optional fixture-wide QA MCP isolation policy to a Fastify server instance
 * without altering production route wiring or defaults.
 */
export function setQaMcpIsolationPolicy(
  app: FastifyInstance,
  policy: QaMcpIsolationPolicy,
): void {
  (app as unknown as Record<symbol, QaMcpIsolationPolicy>)[QA_MCP_ISOLATION_POLICY_SYMBOL] = policy;
}

export function getQaMcpIsolationPolicy(app: FastifyInstance): QaMcpIsolationPolicy | undefined {
  return (app as unknown as Record<symbol, QaMcpIsolationPolicy | undefined>)[
    QA_MCP_ISOLATION_POLICY_SYMBOL
  ];
}

function isReservedQaServerId(
  policy: QaMcpIsolationPolicy | undefined,
  serverId: string | undefined,
): boolean {
  if (
    policy?.reservedServerIds === undefined ||
    policy.reservedServerIds.length === 0 ||
    serverId === undefined
  ) {
    return false;
  }
  const normalized = serverId.trim().toLowerCase();
  return policy.reservedServerIds.some((item) => item.trim().toLowerCase() === normalized);
}

function assertNotReservedQaServerId(
  policy: QaMcpIsolationPolicy | undefined,
  serverId: string | undefined,
  action: McpAdminAction,
): void {
  if (isReservedQaServerId(policy, serverId)) {
    throw new OpcError(
      'FORBIDDEN',
      `External MCP server "${serverId}" is reserved by QA MCP isolation policy and cannot be mutated via ${action}`,
      serverId !== undefined ? { serverId } : undefined,
    );
  }
}

function assertAllowedQaHttpOrigin(
  policy: QaMcpIsolationPolicy | undefined,
  rawUrl: string,
  serverId?: string,
): void {
  if (policy?.allowedHttpOrigins === undefined) {
    return;
  }
  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(rawUrl).origin;
  } catch {
    throw new OpcError(
      'FORBIDDEN',
      'External HTTP MCP URL is not permitted by QA MCP isolation policy',
      serverId !== undefined ? { serverId } : undefined,
    );
  }
  const allowedOrigins = new Set(
    policy.allowedHttpOrigins
      .map((entry) => {
        try {
          return new URL(entry).origin;
        } catch {
          return entry.trim();
        }
      })
      .filter((entry) => entry.length > 0),
  );
  if (!allowedOrigins.has(parsedOrigin)) {
    throw new OpcError(
      'FORBIDDEN',
      `External HTTP MCP origin "${parsedOrigin}" is not permitted by QA MCP isolation policy`,
      serverId !== undefined ? { serverId } : undefined,
    );
  }
}

export interface RegisterMcpRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly externalMcpManager?: ExternalMcpManager;
  readonly artifactStore?: LocalArtifactStore;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly trustedRawStdioCompanyId?: CompanyId;
  readonly qaMcpIsolationPolicy?: QaMcpIsolationPolicy;
}

export interface McpServersResponse {
  readonly servers: readonly ExternalMcpServerView[];
  readonly totalExternalTools: number;
  readonly browserProfilesBaseDir: string;
}

export interface McpToolsResponse {
  readonly tools: readonly McpToolDescriptor[];
}

export interface ConnectMcpServerResponse {
  readonly server: ExternalMcpServerView;
}

export interface ReconnectMcpServerResponse {
  readonly server: ExternalMcpServerView;
}

export interface DisconnectMcpServerResponse {
  readonly serverId: string;
  readonly disconnected: true;
  readonly removedToolsCount: number;
}

export interface OpenMcpBrowserLoginResponse {
  readonly serverId: string;
  readonly url: string;
  readonly toolName: string;
  readonly message: string;
}

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/i;

const SERVER_ID_SCHEMA = z
  .string()
  .trim()
  .regex(
    SERVER_ID_PATTERN,
    'serverId must be 1-32 characters starting with an alphanumeric character and containing only letters, digits, hyphens, or underscores',
  );

const PROFILE_NAME_SCHEMA = z
  .string()
  .trim()
  .regex(
    PROFILE_NAME_PATTERN,
    'profileName must be 1-49 characters starting with an alphanumeric character and containing only letters, digits, hyphens, or underscores',
  );

const SAFE_STRING_RECORD_SCHEMA = z.record(z.string()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key '${key}'`,
      });
      continue;
    }
    const value = obj[key];
    if (key.includes('\0') || (typeof value === 'string' && value.includes('\0'))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Entry '${key}' must not contain NUL bytes`,
      });
    }
  }
});

const STDIO_ARG_SCHEMA = z
  .string()
  .max(1_024, 'Stdio argument must not exceed 1024 characters')
  .refine((arg) => !arg.includes('\0'), {
    message: 'Stdio argument must not contain NUL bytes',
  });

const HTTP_URL_SCHEMA = z
  .string()
  .trim()
  .max(2_048, 'URL must not exceed 2048 characters')
  .url()
  .refine(
    (raw) => {
      try {
        const parsed = new URL(raw);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use http: or https: protocol' },
  );

const SERVER_ID_PARAM_SCHEMA = z
  .object({
    id: SERVER_ID_SCHEMA,
  })
  .strict();

const PLAYWRIGHT_PRESET_BODY_SCHEMA = z
  .object({
    preset: z.literal('playwright-browser'),
    serverId: SERVER_ID_SCHEMA.optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    profileName: PROFILE_NAME_SCHEMA.optional(),
    browser: z.enum(['chrome', 'msedge']).optional(),
  })
  .strict();

const STDIO_MCP_BODY_SCHEMA = z
  .object({
    transport: z.literal('stdio'),
    serverId: SERVER_ID_SCHEMA,
    displayName: z.string().trim().min(1).max(120).optional(),
    command: z.string().trim().min(1).max(512),
    args: z.array(STDIO_ARG_SCHEMA).max(64).optional(),
    env: SAFE_STRING_RECORD_SCHEMA.optional(),
  })
  .strict();

const HTTP_MCP_BODY_SCHEMA = z
  .object({
    transport: z.literal('http'),
    serverId: SERVER_ID_SCHEMA,
    displayName: z.string().trim().min(1).max(120).optional(),
    url: HTTP_URL_SCHEMA,
    headers: SAFE_STRING_RECORD_SCHEMA.optional(),
  })
  .strict();

const CONNECT_MCP_SERVER_BODY_SCHEMA = z.union([
  PLAYWRIGHT_PRESET_BODY_SCHEMA,
  STDIO_MCP_BODY_SCHEMA,
  HTTP_MCP_BODY_SCHEMA,
]);

const RECONNECT_EXTERNAL_MCP_BODY_SCHEMA = z
  .object({
    args: z
      .array(STDIO_ARG_SCHEMA)
      .min(1, 'Reconnect stdio args override must be a non-empty array')
      .max(64, 'Reconnect stdio args override must not exceed 64 arguments')
      .optional(),
    env: SAFE_STRING_RECORD_SCHEMA.optional(),
    headers: SAFE_STRING_RECORD_SCHEMA.optional(),
    url: HTTP_URL_SCHEMA.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const hasStdioOverrides = body.args !== undefined || body.env !== undefined;
    const hasHttpOverrides = body.headers !== undefined || body.url !== undefined;
    if (hasStdioOverrides && hasHttpOverrides) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot combine stdio overrides (args/env) with HTTP overrides (headers/url)',
      });
    }
  });

const OPEN_BROWSER_LOGIN_BODY_SCHEMA = z
  .object({
    url: HTTP_URL_SCHEMA,
  })
  .strict();

function sanitizeHttpUrlForResponse(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    const hashIdx = rawUrl.indexOf('#');
    const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const hasSensitiveParts =
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      beforeHash.includes('?') ||
      hashIdx >= 0;
    if (!hasSensitiveParts) {
      return rawUrl;
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeExternalMcpLastErrorForHttpResponse(
  view: Pick<ExternalMcpServerView, 'status' | 'lastError'>,
): string | null {
  if (view.lastError === null) {
    return null;
  }
  switch (view.status) {
    case 'disconnected':
      return 'External MCP server disconnected unexpectedly';
    case 'error':
      return 'External MCP server transport error';
    case 'connecting':
      return 'External MCP server connection error';
    case 'connected':
      return 'External MCP server reported a prior error';
  }
}

function sanitizeExternalMcpServerViewForHttpResponse(
  view: ExternalMcpServerView,
  options: { readonly omitArgs?: boolean } = {},
): ExternalMcpServerView {
  const safeUrl = view.url !== undefined ? sanitizeHttpUrlForResponse(view.url) : undefined;
  const includeArgs =
    options.omitArgs !== true &&
    view.preset === 'playwright-browser' &&
    view.args !== undefined;
  return {
    serverId: view.serverId,
    displayName: view.displayName,
    transport: view.transport,
    preset: view.preset,
    status: view.status,
    ...(view.command !== undefined ? { command: view.command } : {}),
    ...(includeArgs ? { args: [...view.args!] } : {}),
    ...(safeUrl !== undefined ? { url: safeUrl } : {}),
    ...(view.profileDir !== undefined ? { profileDir: view.profileDir } : {}),
    toolCount: view.toolCount,
    tools: view.tools.map((tool) => ({ ...tool })),
    lastError: sanitizeExternalMcpLastErrorForHttpResponse(view),
    connectedAtIso: view.connectedAtIso,
  };
}

type McpAdminAction = 'connect' | 'disconnect' | 'reconnect' | 'open_login';

const TRUSTED_LOCAL_MCP_ERROR_CODES: ReadonlySet<OpcErrorCode> = new Set<OpcErrorCode>([
  'VALIDATION_ERROR',
  'FORBIDDEN',
  'COMPANY_STOPPED',
  'NOT_FOUND_OR_FORBIDDEN',
  'CONFLICT_CAS',
  'UNAUTHORIZED',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'FENCING_EPOCH_STALE',
  'IDEMPOTENCY_CONFLICT',
]);

const GENERIC_EXTERNAL_MCP_OPERATION_ERROR_MESSAGES: Readonly<Record<McpAdminAction, string>> = {
  connect: 'External MCP server connection failed',
  reconnect: 'External MCP server reconnect failed',
  disconnect: 'External MCP server disconnect failed',
  open_login: 'External MCP browser login navigation failed',
};

function isUpstreamMcpTransportError(err: OpcError): boolean {
  if (err.code === 'UNKNOWN_EXTERNAL_EFFECT') {
    return true;
  }
  if (err.details !== undefined && typeof err.details['statusCode'] === 'number') {
    return true;
  }
  return (
    /^MCP HTTP server returned HTTP\b/i.test(err.message) ||
    /^MCP HTTP (?:JSON-RPC|SSE|request|batch|transport)\b/i.test(err.message) ||
    /^MCP stdio (?:child process|request|transport|"[^"]+" failed)\b/i.test(err.message) ||
    /^Remote MCP\b/i.test(err.message) ||
    /\(stderr:/i.test(err.message)
  );
}

function sanitizeExternalMcpRouteError(
  err: unknown,
  operation: McpAdminAction,
  serverId?: string,
): OpcError {
  const fallbackDetails = serverId !== undefined ? { serverId } : undefined;
  const fallbackMessage = GENERIC_EXTERNAL_MCP_OPERATION_ERROR_MESSAGES[operation];

  if (!(err instanceof OpcError)) {
    return new OpcError('UNKNOWN_EXTERNAL_EFFECT', fallbackMessage, fallbackDetails);
  }

  if (isUpstreamMcpTransportError(err) || !TRUSTED_LOCAL_MCP_ERROR_CODES.has(err.code)) {
    return new OpcError('UNKNOWN_EXTERNAL_EFFECT', fallbackMessage, fallbackDetails);
  }

  const rawDetails = err.details;
  const safeServerId =
    serverId !== undefined
      ? serverId
      : rawDetails !== undefined &&
          typeof rawDetails['serverId'] === 'string' &&
          SERVER_ID_PATTERN.test(rawDetails['serverId'])
        ? rawDetails['serverId']
        : undefined;

  let safeDetails: Record<string, unknown> | undefined;
  if (err.code === 'VALIDATION_ERROR') {
    const rawRedactedKeys = rawDetails?.['redactedKeys'];
    const safeRedactedKeys = Array.isArray(rawRedactedKeys)
      ? rawRedactedKeys.filter((item): item is string => typeof item === 'string')
      : undefined;
    if (safeServerId !== undefined || safeRedactedKeys !== undefined) {
      safeDetails = {
        ...(safeServerId !== undefined ? { serverId: safeServerId } : {}),
        ...(safeRedactedKeys !== undefined ? { redactedKeys: safeRedactedKeys } : {}),
      };
    }
  } else if (safeServerId !== undefined) {
    safeDetails = { serverId: safeServerId };
  }

  return new OpcError(err.code, err.message, safeDetails);
}

const DENIED_AUDIT_ERROR_CODES: ReadonlySet<OpcErrorCode> = new Set<OpcErrorCode>([
  'FORBIDDEN',
  'COMPANY_STOPPED',
  'NOT_FOUND_OR_FORBIDDEN',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'FENCING_EPOCH_STALE',
]);

function extractOptionalAuditServerId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return undefined;
  }
  return trimmed;
}

function resolveOptionalMcpIdempotencyKey(
  request: FastifyRequest,
  action: McpAdminAction,
  auth: ResolvedBearerIdentity,
): string {
  const headerKey = request.headers['idempotency-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  return `mcp-${action}:${auth.principalId}:${randomUUID()}`;
}

interface AuthorizedMcpAdminGuardEpochs {
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

interface AuthorizeMcpAdminHumanOptions {
  readonly serverId?: string;
  readonly requiresTrustedRawStdio?: boolean;
  readonly trustedRawStdioCompanyId?: CompanyId;
}

const RAW_STDIO_DISABLED_MESSAGE =
  'Raw stdio external MCP servers are disabled for this company (host-trusted single-tenant boundary required)';

async function authorizeMcpAdminHuman(
  bus: CommandBus,
  auth: ResolvedBearerIdentity,
  request: FastifyRequest,
  action: McpAdminAction,
  options: AuthorizeMcpAdminHumanOptions = {},
): Promise<AuthorizedMcpAdminGuardEpochs> {
  const { serverId, requiresTrustedRawStdio = false, trustedRawStdioCompanyId } = options;
  const idempotencyKey = resolveOptionalMcpIdempotencyKey(request, action, auth);
  let deniedAuditRecordedByBus = false;

  try {
    const execRes = await bus.execute<AuthorizedMcpAdminGuardEpochs>({
      command: 'PublishCapability',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      deniedAuditTarget: {
        targetType: 'company',
        targetId: auth.companyId,
        metadata: {
          mcpAdminAction: action,
          ...(serverId !== undefined ? { serverId } : {}),
          ...(requiresTrustedRawStdio ? { requiresTrustedRawStdio: true } : {}),
        },
      },
      payload: {
        mcpAdminAction: action,
        ...(serverId !== undefined ? { serverId } : {}),
        ...(requiresTrustedRawStdio ? { requiresTrustedRawStdio: true } : {}),
      },
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          deniedAuditRecordedByBus = true;
          tx.recordPostRollbackDeniedAudit?.({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: tx.companyId,
            reason: 'MCP server management requires a human principal',
            metadata: {
              mcpAdminAction: action,
              ...(serverId !== undefined ? { serverId } : {}),
              actorKind: tx.actor.kind,
            },
          });
          throw new OpcError('FORBIDDEN', 'MCP server management requires a human principal');
        }

        const companyRes = await tx.client.query<{ readonly status: string }>(
          `SELECT status FROM opc.company WHERE id = $1`,
          [tx.companyId],
        );
        const companyStatus = companyRes.rows[0]?.status;
        if (companyStatus !== 'ACTIVE') {
          const reason = `Company is not ACTIVE (status=${companyStatus ?? 'MISSING'})`;
          deniedAuditRecordedByBus = true;
          tx.recordPostRollbackDeniedAudit?.({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: tx.companyId,
            reason,
            metadata: {
              mcpAdminAction: action,
              ...(serverId !== undefined ? { serverId } : {}),
              companyStatus: companyStatus ?? null,
              actorKind: tx.actor.kind,
            },
          });
          throw new OpcError('FORBIDDEN', reason);
        }

        if (
          requiresTrustedRawStdio &&
          !(trustedRawStdioCompanyId !== undefined && tx.companyId === trustedRawStdioCompanyId)
        ) {
          deniedAuditRecordedByBus = true;
          tx.recordPostRollbackDeniedAudit?.({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: tx.companyId,
            reason: RAW_STDIO_DISABLED_MESSAGE,
            metadata: {
              mcpAdminAction: action,
              ...(serverId !== undefined ? { serverId } : {}),
              requiresTrustedRawStdio: true,
              actorKind: tx.actor.kind,
            },
          });
          throw new OpcError('FORBIDDEN', RAW_STDIO_DISABLED_MESSAGE);
        }

        return {
          result: {
            stopEpoch: tx.guard.stopEpoch,
            recoveryEpoch: tx.guard.recoveryEpoch,
          },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary:
            serverId !== undefined
              ? `Authorized MCP ${action} for server ${serverId}`
              : `Authorized MCP ${action}`,
          auditMetadata: {
            mcpAdminAction: action,
            ...(serverId !== undefined ? { serverId } : {}),
            ...(requiresTrustedRawStdio ? { requiresTrustedRawStdio: true } : {}),
          },
        };
      },
    });
    return execRes.result;
  } catch (error: unknown) {
    if (
      !deniedAuditRecordedByBus &&
      !wasDeniedAuditRecorded(error) &&
      error instanceof OpcError &&
      DENIED_AUDIT_ERROR_CODES.has(error.code) &&
      error.message !==
        'Command PublishCapability is not permitted after execution capability revocation'
    ) {
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'PublishCapability',
        targetType: 'company',
        targetId: auth.companyId,
        reason: error.message,
        metadata: {
          mcpAdminAction: action,
          ...(serverId !== undefined ? { serverId } : {}),
          code: error.code,
          actorKind: auth.kind,
        },
      });
    }
    throw error;
  }
}

function createMcpActivationFence(params: {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly auth: ResolvedBearerIdentity;
  readonly authEpochs: AuthorizedMcpAdminGuardEpochs;
  readonly action: 'connect' | 'reconnect';
  readonly serverId: string;
}): (commitActivation: () => Promise<void>) => Promise<void> {
  return async (commitActivation: () => Promise<void>): Promise<void> => {
    let deniedAudit: DeniedAuditEntry | null = null;
    try {
      await withTransaction(params.pool, async (client) => {
        const guard = await lockCompanyGuard(client, params.auth.companyId);

        const companyRes = await client.query<{ readonly status: string }>(
          `SELECT status FROM opc.company WHERE id = $1`,
          [params.auth.companyId],
        );
        const companyStatus = companyRes.rows[0]?.status;
        if (companyStatus !== 'ACTIVE') {
          const reason = `Company is not ACTIVE (status=${companyStatus ?? 'MISSING'}); external MCP ${params.action} activation aborted`;
          deniedAudit = {
            companyId: params.auth.companyId,
            principalId: params.auth.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: params.auth.companyId,
            reason,
            metadata: {
              mcpAdminAction: params.action,
              serverId: params.serverId,
              stage: 'post_handshake_activation_fence',
              code: 'FORBIDDEN',
              companyStatus: companyStatus ?? null,
            },
          };
          throw new OpcError('FORBIDDEN', reason);
        }

        if (guard.stopped) {
          const reason = `Company is stopped; external MCP ${params.action} activation aborted`;
          deniedAudit = {
            companyId: params.auth.companyId,
            principalId: params.auth.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: params.auth.companyId,
            reason,
            metadata: {
              mcpAdminAction: params.action,
              serverId: params.serverId,
              stage: 'post_handshake_activation_fence',
              code: 'COMPANY_STOPPED',
              stopEpoch: guard.stopEpoch,
              expectedStopEpoch: params.authEpochs.stopEpoch,
            },
          };
          throw new OpcError('COMPANY_STOPPED', reason);
        }

        if (
          guard.stopEpoch !== params.authEpochs.stopEpoch ||
          guard.recoveryEpoch !== params.authEpochs.recoveryEpoch
        ) {
          const reason = `Company guard epoch changed during external MCP ${params.action} handshake; activation aborted`;
          deniedAudit = {
            companyId: params.auth.companyId,
            principalId: params.auth.principalId,
            operation: 'PublishCapability',
            targetType: 'company',
            targetId: params.auth.companyId,
            reason,
            metadata: {
              mcpAdminAction: params.action,
              serverId: params.serverId,
              stage: 'post_handshake_activation_fence',
              code: 'COMPANY_STOPPED',
              stopEpoch: guard.stopEpoch,
              expectedStopEpoch: params.authEpochs.stopEpoch,
              recoveryEpoch: guard.recoveryEpoch,
              expectedRecoveryEpoch: params.authEpochs.recoveryEpoch,
            },
          };
          throw new OpcError('COMPANY_STOPPED', reason);
        }

        const regRes = await client.query<{ readonly exists: string | null }>(
          `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
        );
        if (regRes.rows[0]?.exists !== null && regRes.rows[0]?.exists !== undefined) {
          const tierRes = await client.query<{ readonly degradation_tier: string }>(
            `SELECT degradation_tier
             FROM opc.provider_continuity_plan
             WHERE company_id = $1
               AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')`,
            [params.auth.companyId],
          );
          const blockingTier = tierRes.rows.some((r) => r.degradation_tier === 'SAFE_STOP')
            ? 'SAFE_STOP'
            : tierRes.rows.some((r) => r.degradation_tier === 'READ_ONLY')
              ? 'READ_ONLY'
              : null;
          if (blockingTier !== null) {
            const reason = `Company continuity plan is in ${blockingTier} degradation tier; external MCP ${params.action} activation aborted`;
            deniedAudit = {
              companyId: params.auth.companyId,
              principalId: params.auth.principalId,
              operation: 'PublishCapability',
              targetType: 'company',
              targetId: params.auth.companyId,
              reason,
              metadata: {
                mcpAdminAction: params.action,
                serverId: params.serverId,
                stage: 'post_handshake_activation_fence',
                code: 'COMPANY_STOPPED',
                degradationTier: blockingTier,
              },
            };
            throw new OpcError('COMPANY_STOPPED', reason);
          }
        }

        // Hold opc.company_guard FOR UPDATE lock across tool activation & persistence so
        // activation is strictly serialized against concurrent StopCompany / READ_ONLY transitions.
        await commitActivation();
      });
    } catch (error: unknown) {
      if (deniedAudit !== null) {
        await params.bus.recordDeniedAudit(deniedAudit);
      }
      throw error;
    }
  };
}

async function reconcilePromotedToolsIfConfigured(params: {
  readonly pool: Pool;
  readonly companyId: CompanyId;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly artifactStore?: LocalArtifactStore;
  readonly sandboxRunner?: SandboxRunnerPort;
}): Promise<void> {
  if (
    params.mcpGateway === undefined ||
    params.artifactStore === undefined ||
    params.sandboxRunner === undefined
  ) {
    return;
  }

  try {
    await reconcileCompanyPromotedToolsFromDb({
      pool: params.pool,
      companyId: params.companyId,
      mcpGateway: params.mcpGateway,
      artifactStore: params.artifactStore,
      sandboxRunner: params.sandboxRunner,
    });
  } catch (error: unknown) {
    const pgCode =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (pgCode !== '42P01' && pgCode !== '3F000') {
      throw error;
    }
  }
}

/**
 * Registers AI Ops External MCP server management & live tool inspection routes.
 */
export function registerMcpRoutes(app: FastifyInstance, options: RegisterMcpRoutesOptions): void {
  const {
    pool,
    bus,
    mcpGateway,
    externalMcpManager,
    artifactStore,
    sandboxRunner,
    trustedRawStdioCompanyId,
  } = options;
  const resolveQaPolicy = (): QaMcpIsolationPolicy | undefined =>
    options.qaMcpIsolationPolicy ?? getQaMcpIsolationPolicy(app);

  // GET /api/mcp/servers — Live external MCP server connections (authorized view)
  app.get('/api/mcp/servers', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);

    await bus.execute<true>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'McpServers' },
      handler: async (tx) => ({
        result: true,
        targetType: 'company',
        targetId: tx.companyId,
        auditSummary: 'Read external MCP server connections',
      }),
    });

    const servers = (externalMcpManager?.listServers(auth.companyId) ?? []).map((server) =>
      sanitizeExternalMcpServerViewForHttpResponse(server),
    );
    const totalExternalTools = servers.reduce((sum, item) => sum + item.toolCount, 0);
    const browserProfilesBaseDir = externalMcpManager?.getBrowserProfilesBaseDir() ?? '';

    const response: McpServersResponse = {
      servers,
      totalExternalTools,
      browserProfilesBaseDir,
    };
    return await reply.code(200).send(response);
  });

  // GET /api/mcp/tools — Live MCP tool descriptors registered in ManagedMcpGateway
  app.get('/api/mcp/tools', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);

    await bus.execute<true>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'McpTools' },
      handler: async (tx) => ({
        result: true,
        targetType: 'company',
        targetId: tx.companyId,
        auditSummary: 'Read live MCP tool catalog',
      }),
    });

    await reconcilePromotedToolsIfConfigured({
      pool,
      companyId: auth.companyId,
      ...(mcpGateway !== undefined ? { mcpGateway } : {}),
      ...(artifactStore !== undefined ? { artifactStore } : {}),
      ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    });

    const tools = mcpGateway !== undefined ? await mcpGateway.listToolsForCompany(auth.companyId) : [];
    const response: McpToolsResponse = { tools };
    return await reply.code(200).send(response);
  });

  // POST /api/mcp/servers — Connect preset/stdio/http External MCP server (human + capability.publish)
  app.post('/api/mcp/servers', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const rawBodyObj =
      typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : undefined;
    const rawBodyServerId = extractOptionalAuditServerId(rawBodyObj?.['serverId']);
    const requiresTrustedRawStdio = rawBodyObj?.['transport'] === 'stdio';

    const authEpochs = await authorizeMcpAdminHuman(bus, auth, request, 'connect', {
      ...(rawBodyServerId !== undefined ? { serverId: rawBodyServerId } : {}),
      requiresTrustedRawStdio,
      ...(trustedRawStdioCompanyId !== undefined ? { trustedRawStdioCompanyId } : {}),
    });

    const body = parseWithZod(
      CONNECT_MCP_SERVER_BODY_SCHEMA,
      request.body,
      'external MCP server connection body',
    );

    const qaPolicy = resolveQaPolicy();
    const effectiveTargetServerId = 'preset' in body ? (body.serverId ?? 'browser') : body.serverId;
    assertNotReservedQaServerId(qaPolicy, effectiveTargetServerId, 'connect');
    if (
      'preset' in body &&
      body.preset === 'playwright-browser' &&
      qaPolicy?.denyPlaywrightPreset === true
    ) {
      throw new OpcError(
        'FORBIDDEN',
        'Playwright browser preset MCP servers are disabled by QA MCP isolation policy',
        { serverId: effectiveTargetServerId },
      );
    }
    if ('transport' in body && body.transport === 'stdio' && qaPolicy?.denyRawStdio === true) {
      throw new OpcError(
        'FORBIDDEN',
        'Raw stdio external MCP servers are disabled by QA MCP isolation policy',
        { serverId: effectiveTargetServerId },
      );
    }
    if ('transport' in body && body.transport === 'http') {
      assertAllowedQaHttpOrigin(qaPolicy, body.url, effectiveTargetServerId);
    }

    if (
      'transport' in body &&
      body.transport === 'stdio' &&
      !(trustedRawStdioCompanyId !== undefined && auth.companyId === trustedRawStdioCompanyId)
    ) {
      throw new OpcError('FORBIDDEN', RAW_STDIO_DISABLED_MESSAGE);
    }

    if (externalMcpManager === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External MCP manager is not configured on this server',
      );
    }

    let config: ExternalMcpServerConfig;
    if ('preset' in body) {
      config = buildPlaywrightBrowserMcpConfig({
        baseProfilesDir: externalMcpManager.getBrowserProfilesBaseDir(),
        companyId: auth.companyId,
        ...(body.serverId !== undefined ? { serverId: body.serverId } : {}),
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.profileName !== undefined ? { profileName: body.profileName } : {}),
        ...(body.browser !== undefined ? { browser: body.browser } : {}),
      });
    } else if (body.transport === 'stdio') {
      config = {
        transport: 'stdio',
        serverId: body.serverId,
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        command: body.command,
        ...(body.args !== undefined ? { args: body.args } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
      };
    } else {
      config = {
        transport: 'http',
        serverId: body.serverId,
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        url: body.url,
        ...(body.headers !== undefined ? { headers: body.headers } : {}),
      };
    }

    // Perform handshake outside DB tx, then serialize tool activation & persistence under opc.company_guard FOR UPDATE.
    let server: ExternalMcpServerView;
    try {
      server = await externalMcpManager.connectServer(config, auth.companyId, {
        runActivationUnderFence: createMcpActivationFence({
          pool,
          bus,
          auth,
          authEpochs,
          action: 'connect',
          serverId: config.serverId,
        }),
      });
    } catch (err: unknown) {
      throw sanitizeExternalMcpRouteError(err, 'connect', config.serverId);
    }
    const response: ConnectMcpServerResponse = {
      server: sanitizeExternalMcpServerViewForHttpResponse(server),
    };
    return await reply.code(201).send(response);
  });

  const handleDisconnectServer = async (
    request: FastifyRequest,
  ): Promise<DisconnectMcpServerResponse> => {
    const auth = await authenticateBearerRequest(pool, request);
    const rawParamId =
      typeof request.params === 'object' && request.params !== null
        ? extractOptionalAuditServerId((request.params as Record<string, unknown>)['id'])
        : undefined;
    await authorizeMcpAdminHuman(bus, auth, request, 'disconnect', {
      ...(rawParamId !== undefined ? { serverId: rawParamId } : {}),
    });
    const params = parseWithZod(SERVER_ID_PARAM_SCHEMA, request.params, 'MCP server id param');
    assertNotReservedQaServerId(resolveQaPolicy(), params.id, 'disconnect');

    if (externalMcpManager === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External MCP manager is not configured on this server',
      );
    }

    let removedToolsCount: number;
    try {
      ({ removedToolsCount } = await externalMcpManager.disconnectServer(
        params.id,
        auth.companyId,
      ));
    } catch (err: unknown) {
      throw sanitizeExternalMcpRouteError(err, 'disconnect', params.id);
    }
    return {
      serverId: params.id,
      disconnected: true,
      removedToolsCount,
    };
  };

  // POST /api/mcp/servers/:id/disconnect — Disconnect External MCP server (human + capability.publish)
  app.post('/api/mcp/servers/:id/disconnect', async (request, reply) => {
    const response = await handleDisconnectServer(request);
    return await reply.code(200).send(response);
  });

  // DELETE /api/mcp/servers/:id — Disconnect & purge persisted External MCP server (human + capability.publish)
  app.delete('/api/mcp/servers/:id', async (request, reply) => {
    const response = await handleDisconnectServer(request);
    return await reply.code(200).send(response);
  });

  // POST /api/mcp/servers/:id/reconnect — Reconnect tenant-owned External MCP server & rotate bindingToken
  app.post('/api/mcp/servers/:id/reconnect', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const rawParamId =
      typeof request.params === 'object' && request.params !== null
        ? extractOptionalAuditServerId((request.params as Record<string, unknown>)['id'])
        : undefined;

    const parsedParams = SERVER_ID_PARAM_SCHEMA.safeParse(request.params);
    if (externalMcpManager === undefined || !parsedParams.success) {
      await authorizeMcpAdminHuman(bus, auth, request, 'reconnect', {
        ...(rawParamId !== undefined ? { serverId: rawParamId } : {}),
      });
      parseWithZod(SERVER_ID_PARAM_SCHEMA, request.params, 'MCP server id param');
      throw new OpcError(
        'VALIDATION_ERROR',
        'External MCP manager is not configured on this server',
      );
    }

    const params = parsedParams.data;
    const qaPolicy = resolveQaPolicy();
    assertNotReservedQaServerId(qaPolicy, params.id, 'reconnect');
    const rawReconnectBody =
      request.body === undefined || request.body === null ? {} : request.body;
    const parsedBody = RECONNECT_EXTERNAL_MCP_BODY_SCHEMA.safeParse(rawReconnectBody);
    if (parsedBody.success && parsedBody.data.url !== undefined) {
      assertAllowedQaHttpOrigin(qaPolicy, parsedBody.data.url, params.id);
    }
    const resupplyOptions = parsedBody.success
      ? {
          ...(parsedBody.data.args !== undefined ? { args: parsedBody.data.args } : {}),
          ...(parsedBody.data.env !== undefined ? { env: parsedBody.data.env } : {}),
          ...(parsedBody.data.headers !== undefined ? { headers: parsedBody.data.headers } : {}),
          ...(parsedBody.data.url !== undefined ? { url: parsedBody.data.url } : {}),
        }
      : {};
    let authEpochs: AuthorizedMcpAdminGuardEpochs | undefined;

    // Resolve the actual live/persisted target, authorize raw stdio policy, validate any optional
    // operator resupply body, reconcile promoted tools, and run activation all under the single
    // per-server reconnect lifecycle lock.
    let server: ExternalMcpServerView;
    try {
      server = await externalMcpManager.reconnectServer(params.id, auth.companyId, {
        enforceRawStdioGuard: true,
        ...(trustedRawStdioCompanyId !== undefined ? { trustedRawStdioCompanyId } : {}),
        ...resupplyOptions,
        authorizeResolvedTarget: async (resolved) => {
          assertNotReservedQaServerId(qaPolicy, params.id, 'reconnect');
          if (qaPolicy?.denyRawStdio === true && resolved.requiresRawStdio) {
            throw new OpcError(
              'FORBIDDEN',
              'Raw stdio external MCP servers are disabled by QA MCP isolation policy',
              { serverId: params.id },
            );
          }
          authEpochs = await authorizeMcpAdminHuman(bus, auth, request, 'reconnect', {
            serverId: params.id,
            requiresTrustedRawStdio: resolved.requiresRawStdio,
            ...(trustedRawStdioCompanyId !== undefined ? { trustedRawStdioCompanyId } : {}),
          });

          if (!parsedBody.success) {
            parseWithZod(
              RECONNECT_EXTERNAL_MCP_BODY_SCHEMA,
              rawReconnectBody,
              'external MCP server reconnect body',
            );
          }

          if (resolved.exists) {
            // Verify promoted tool capability-version bindings before reconnecting so external tools
            // can never collide with or displace active DB-promoted capabilities.
            await reconcilePromotedToolsIfConfigured({
              pool,
              companyId: auth.companyId,
              ...(mcpGateway !== undefined ? { mcpGateway } : {}),
              ...(artifactStore !== undefined ? { artifactStore } : {}),
              ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
            });
          }
        },
        runActivationUnderFence: async (commitActivation) => {
          if (authEpochs === undefined) {
            throw new OpcError(
              'FORBIDDEN',
              'External MCP reconnect authorization epochs missing before activation fence',
            );
          }
          const fence = createMcpActivationFence({
            pool,
            bus,
            auth,
            authEpochs,
            action: 'reconnect',
            serverId: params.id,
          });
          await fence(commitActivation);
        },
      });
    } catch (err: unknown) {
      throw sanitizeExternalMcpRouteError(err, 'reconnect', params.id);
    }

    // Best-effort post-commit reconciliation of promoted tool bindings: reconnect has already
    // committed under the activation fence, so a transient failure here must never turn a
    // committed reconnect into a 500 error.
    try {
      await reconcilePromotedToolsIfConfigured({
        pool,
        companyId: auth.companyId,
        ...(mcpGateway !== undefined ? { mcpGateway } : {}),
        ...(artifactStore !== undefined ? { artifactStore } : {}),
        ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
      });
    } catch (reconcileError: unknown) {
      request.log.warn(
        {
          companyId: auth.companyId,
          serverId: params.id,
          errorCode:
            reconcileError instanceof OpcError
              ? reconcileError.code
              : typeof reconcileError === 'object' &&
                  reconcileError !== null &&
                  'code' in reconcileError &&
                  typeof (reconcileError as { code?: unknown }).code === 'string'
                ? (reconcileError as { code: string }).code
                : 'RECONCILE_FAILED',
        },
        'Post-commit promoted tool reconciliation failed after external MCP reconnect',
      );
    }

    const response: ReconnectMcpServerResponse = {
      server: sanitizeExternalMcpServerViewForHttpResponse(server, {
        omitArgs: parsedBody.success && parsedBody.data.args !== undefined,
      }),
    };
    return await reply.code(200).send(response);
  });

  // POST /api/mcp/servers/:id/open-login — Navigate managed browser to login URL for manual sign-in
  app.post('/api/mcp/servers/:id/open-login', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const rawParamId =
      typeof request.params === 'object' && request.params !== null
        ? extractOptionalAuditServerId((request.params as Record<string, unknown>)['id'])
        : undefined;
    await authorizeMcpAdminHuman(bus, auth, request, 'open_login', {
      ...(rawParamId !== undefined ? { serverId: rawParamId } : {}),
    });
    const params = parseWithZod(SERVER_ID_PARAM_SCHEMA, request.params, 'MCP server id param');
    assertNotReservedQaServerId(resolveQaPolicy(), params.id, 'open_login');

    const body = parseWithZod(
      OPEN_BROWSER_LOGIN_BODY_SCHEMA,
      request.body,
      'external MCP browser login body',
    );

    if (externalMcpManager === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External MCP manager is not configured on this server',
      );
    }

    let result: { readonly serverId: string; readonly url: string; readonly toolName: string };
    try {
      result = await externalMcpManager.openBrowserLoginUrl(
        params.id,
        body.url,
        auth.companyId,
      );
    } catch (err: unknown) {
      throw sanitizeExternalMcpRouteError(err, 'open_login', params.id);
    }
    const response: OpenMcpBrowserLoginResponse = {
      serverId: result.serverId,
      url: result.url,
      toolName: result.toolName,
      message: '已在托管浏览器窗口打开登录页，请在浏览器中完成登录或扫码验证。',
    };
    return await reply.code(200).send(response);
  });
}
