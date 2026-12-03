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
import type { CommandBus, ResolvedBearerIdentity } from '@opc/kernel';
import { OpcError, type CompanyId } from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import { parseWithZod } from './http-utils.js';

export interface RegisterMcpRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly externalMcpManager?: ExternalMcpManager;
  readonly artifactStore?: LocalArtifactStore;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly trustedRawStdioCompanyId?: CompanyId;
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
    }
  }
});

const HTTP_URL_SCHEMA = z
  .string()
  .trim()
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
    args: z.array(z.string().max(1_024)).max(64).optional(),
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

const OPEN_BROWSER_LOGIN_BODY_SCHEMA = z
  .object({
    url: HTTP_URL_SCHEMA,
  })
  .strict();

async function authorizeMcpAdminHuman(
  bus: CommandBus,
  auth: ResolvedBearerIdentity,
  action: 'connect' | 'disconnect' | 'open_login',
  serverId?: string,
): Promise<void> {
  if (auth.kind !== 'human') {
    throw new OpcError('FORBIDDEN', 'MCP server management requires a human principal');
  }

  await bus.execute<true>({
    command: 'QueryAuthorizedView',
    companyId: auth.companyId,
    actorPrincipalId: auth.principalId,
    payload: {
      view: 'McpAdminAuthorization',
      action,
      ...(serverId !== undefined ? { serverId } : {}),
    },
    handler: async (tx) => {
      const grantRes = await tx.client.query<{ readonly permission: string }>(
        `SELECT permission
         FROM opc.grant_record
         WHERE company_id = $1
           AND principal_id = $2
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > clock_timestamp())
           AND permission = 'capability.publish'
         LIMIT 1`,
        [tx.companyId, auth.principalId],
      );
      if (grantRes.rows.length === 0) {
        throw new OpcError(
          'FORBIDDEN',
          'MCP server management requires an active capability.publish grant',
        );
      }

      return {
        result: true,
        targetType: 'company',
        targetId: tx.companyId,
        auditSummary:
          serverId !== undefined
            ? `Authorized MCP ${action} for server ${serverId}`
            : `Authorized MCP ${action}`,
      };
    },
  });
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

    const servers = externalMcpManager?.listServers(auth.companyId) ?? [];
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

    if (mcpGateway !== undefined && artifactStore !== undefined && sandboxRunner !== undefined) {
      try {
        await reconcileCompanyPromotedToolsFromDb({
          pool,
          companyId: auth.companyId,
          mcpGateway,
          artifactStore,
          sandboxRunner,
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

    const tools = mcpGateway !== undefined ? await mcpGateway.listToolsForCompany(auth.companyId) : [];
    const response: McpToolsResponse = { tools };
    return await reply.code(200).send(response);
  });

  // POST /api/mcp/servers — Connect preset/stdio/http External MCP server (human + capability.publish)
  app.post('/api/mcp/servers', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    await authorizeMcpAdminHuman(bus, auth, 'connect');

    const body = parseWithZod(
      CONNECT_MCP_SERVER_BODY_SCHEMA,
      request.body,
      'external MCP server connection body',
    );

    if (
      'transport' in body &&
      body.transport === 'stdio' &&
      !(trustedRawStdioCompanyId !== undefined && auth.companyId === trustedRawStdioCompanyId)
    ) {
      throw new OpcError(
        'FORBIDDEN',
        'Raw stdio external MCP servers are disabled for this company (host-trusted single-tenant boundary required)',
      );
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

    // Strictly outside any database transaction: spawn/connect external MCP server & register tools.
    const server = await externalMcpManager.connectServer(config, auth.companyId);
    const response: ConnectMcpServerResponse = { server };
    return await reply.code(201).send(response);
  });

  // POST /api/mcp/servers/:id/disconnect — Disconnect External MCP server (human + capability.publish)
  app.post('/api/mcp/servers/:id/disconnect', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    await authorizeMcpAdminHuman(bus, auth, 'disconnect');
    const params = parseWithZod(SERVER_ID_PARAM_SCHEMA, request.params, 'MCP server id param');

    if (externalMcpManager === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External MCP manager is not configured on this server',
      );
    }

    const { removedToolsCount } = await externalMcpManager.disconnectServer(
      params.id,
      auth.companyId,
    );
    const response: DisconnectMcpServerResponse = {
      serverId: params.id,
      disconnected: true,
      removedToolsCount,
    };
    return await reply.code(200).send(response);
  });

  // POST /api/mcp/servers/:id/open-login — Navigate managed browser to login URL for manual sign-in
  app.post('/api/mcp/servers/:id/open-login', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    await authorizeMcpAdminHuman(bus, auth, 'open_login');
    const params = parseWithZod(SERVER_ID_PARAM_SCHEMA, request.params, 'MCP server id param');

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

    const result = await externalMcpManager.openBrowserLoginUrl(
      params.id,
      body.url,
      auth.companyId,
    );
    const response: OpenMcpBrowserLoginResponse = {
      serverId: result.serverId,
      url: result.url,
      toolName: result.toolName,
      message: '已在托管浏览器窗口打开登录页，请在浏览器中完成登录或扫码验证。',
    };
    return await reply.code(200).send(response);
  });
}
