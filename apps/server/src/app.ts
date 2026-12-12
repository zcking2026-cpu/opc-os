import {
  hydratePromotedToolsFromDb,
  type ComputeWorkerTerminationVerifierPort,
  type ExperimentArmRunnerPort,
  type ExperimentOutputEvaluatorPort,
  type SpeculativeExecutionRuntimeDeps,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '@opc/evolution';
import {
  DeterministicEmbeddingProvider,
  ExternalMcpManager,
  type EmbeddingProviderPort,
  type ExternalMcpConfigStorePort,
  type HydratePersistedExternalMcpServersResult,
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type ModelGatewayPort,
  type SandboxRunnerPort,
  type SandboxedCodingRuntimeAdapter,
  type WebhookNotificationAdapter,
} from '@opc/gateway';
import { CommandBus, lockCompanyGuard, withTransaction } from '@opc/kernel';
import type {
  ContinuityDrillRuntimeDeps,
  DisasterRecoveryRuntimeDeps,
} from '@opc/operations';
import {
  OpcError,
  companyId as toCompanyId,
  type CompanyId,
  type OpcErrorCode,
  type PrincipalId,
} from '@opc/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import {
  OpcServerBackgroundRuntime,
  type BackgroundRuntimeOptions,
} from './background-runtime.js';
import { serializeJsonSafe } from './http-utils.js';
import { setQaMcpIsolationPolicy, type QaMcpIsolationPolicy } from './mcp-routes.js';
import { registerOpcRoutes } from './routes.js';

export type { QaMcpIsolationPolicy } from './mcp-routes.js';

export type { OverviewQuotaView, OverviewResponse } from './routes.js';
export {
  OpcServerBackgroundRuntime,
  SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
  createKernelRuntimePort,
  type BackgroundRuntimeOptions,
  type BackgroundTickSummary,
} from './background-runtime.js';

const BACKGROUND_RUNTIME_SYMBOL = Symbol.for('opc.server.backgroundRuntime');

export function getOpcServerBackgroundRuntime(
  app: FastifyInstance,
): OpcServerBackgroundRuntime | undefined {
  return (app as unknown as Record<symbol, OpcServerBackgroundRuntime | undefined>)[
    BACKGROUND_RUNTIME_SYMBOL
  ];
}

export interface CreateOpcServerDeps {
  readonly pool: Pool;
  readonly bus?: CommandBus;
  readonly notifier?: WebhookNotificationAdapter;
  readonly consoleDistDir?: string;
  readonly embeddingProvider?: EmbeddingProviderPort | null;
  readonly modelGateway?: ModelGatewayPort;
  readonly fallbackModelGateway?: ModelGatewayPort;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly externalMcpConfigStore?: ExternalMcpConfigStorePort;
  readonly externalMcpManager?: ExternalMcpManager;
  readonly trustedRawStdioCompanyId?: CompanyId;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter;
  readonly artifactStore?: LocalArtifactStore;
  readonly experimentArmRunner?: ExperimentArmRunnerPort;
  readonly experimentOutputEvaluator?: ExperimentOutputEvaluatorPort;
  readonly computeTerminationVerifier?: ComputeWorkerTerminationVerifierPort;
  readonly speculativeBranchEvaluator?: SpeculativeExecutionRuntimeDeps['branchOutputEvaluator'];
  readonly speculativeCostMeter?: SpeculativeExecutionRuntimeDeps['measureBranchCost'];
  readonly speculativeSettlerPrincipalId?: PrincipalId;
  readonly speculativeTrustedVerifierPrincipalId?: PrincipalId;
  readonly continuityDeps?: ContinuityDrillRuntimeDeps;
  readonly drDeps?: DisasterRecoveryRuntimeDeps;
  readonly stagingPatchRunner?: StagingPatchSandboxPort;
  readonly stagingCiVerifier?: StagingCiVerificationPort;
  readonly coordinatorPrincipalId?: PrincipalId;
  readonly qaMcpIsolationPolicy?: QaMcpIsolationPolicy;
  readonly backgroundWorkers?: BackgroundRuntimeOptions;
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

const EXTERNAL_MCP_COMPANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function hasBlockingContinuityTier(
  queryable: Pool | PoolClient,
  companyId: string,
): Promise<'SAFE_STOP' | 'READ_ONLY' | null> {
  const regRes = await queryable.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
  );
  if (regRes.rows[0]?.exists === null || regRes.rows[0]?.exists === undefined) {
    return null;
  }
  const tierRes = await queryable.query<{ readonly degradation_tier: string }>(
    `SELECT degradation_tier
     FROM opc.provider_continuity_plan
     WHERE company_id = $1
       AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')`,
    [companyId],
  );
  if (tierRes.rows.some((r) => r.degradation_tier === 'SAFE_STOP')) {
    return 'SAFE_STOP';
  }
  if (tierRes.rows.some((r) => r.degradation_tier === 'READ_ONLY')) {
    return 'READ_ONLY';
  }
  return null;
}

/**
 * Hydrates persisted dynamic External MCP server configurations for active, non-stopped,
 * non-`READ_ONLY`/`SAFE_STOP` `opc.company` tenants while honoring `trustedRawStdioCompanyId`
 * and fencing post-handshake activation under `opc.company_guard FOR UPDATE`.
 */
export async function hydratePersistedExternalMcpServersFromDb(params: {
  readonly pool: Pool;
  readonly externalMcpManager: ExternalMcpManager;
  readonly trustedRawStdioCompanyId?: CompanyId;
  readonly writeStdout?: (chunk: string) => void;
  readonly writeStderr?: (chunk: string) => void;
}): Promise<HydratePersistedExternalMcpServersResult> {
  const result = await params.externalMcpManager.hydratePersistedServers({
    ...(params.trustedRawStdioCompanyId !== undefined
      ? { trustedRawStdioCompanyId: params.trustedRawStdioCompanyId }
      : {}),
    isCompanyAllowed: async (rawCompanyId: string): Promise<boolean> => {
      if (!EXTERNAL_MCP_COMPANY_UUID_PATTERN.test(rawCompanyId)) {
        return false;
      }
      const res = await params.pool.query<{ readonly id: string }>(
        `SELECT c.id
         FROM opc.company c
         JOIN opc.company_guard g ON g.company_id = c.id
         WHERE c.id = $1
           AND c.status = 'ACTIVE'
           AND g.stopped = false`,
        [rawCompanyId],
      );
      if (res.rows.length === 0) {
        return false;
      }
      const blockingTier = await hasBlockingContinuityTier(params.pool, rawCompanyId);
      return blockingTier === null;
    },
    runActivationUnderFence: async (
      rawCompanyId: string,
      _serverId: string,
      commitActivation: () => Promise<void>,
    ): Promise<void> => {
      if (!EXTERNAL_MCP_COMPANY_UUID_PATTERN.test(rawCompanyId)) {
        throw new OpcError('FORBIDDEN', 'Invalid companyId for persisted External MCP hydration');
      }
      await withTransaction(params.pool, async (client) => {
        const guard = await lockCompanyGuard(client, toCompanyId(rawCompanyId));
        const companyRes = await client.query<{ readonly status: string }>(
          `SELECT status FROM opc.company WHERE id = $1`,
          [rawCompanyId],
        );
        const companyStatus = companyRes.rows[0]?.status;
        if (companyStatus !== 'ACTIVE') {
          throw new OpcError(
            'FORBIDDEN',
            `Company is not ACTIVE (status=${companyStatus ?? 'MISSING'}); skipping external MCP activation`,
          );
        }
        if (guard.stopped) {
          throw new OpcError(
            'COMPANY_STOPPED',
            'Company is stopped; skipping external MCP activation',
          );
        }
        const blockingTier = await hasBlockingContinuityTier(client, rawCompanyId);
        if (blockingTier !== null) {
          throw new OpcError(
            'COMPANY_STOPPED',
            `Company continuity plan is in ${blockingTier} degradation tier; skipping external MCP activation`,
          );
        }
        await commitActivation();
      });
    },
  });

  for (const item of result.hydrated) {
    params.writeStdout?.(
      `OPC OS Persisted External MCP hydrated: ${item.serverId} (company=${item.companyId}, ${item.toolCount} tools)\n`,
    );
  }
  for (const item of result.skipped) {
    if (item.reason !== 'already connected') {
      params.writeStderr?.(
        `Warning: Skipping persisted External MCP server "${item.serverId}" (company=${item.companyId}): ${item.reason}\n`,
      );
    }
  }
  return result;
}

/**
 * Builds the OPC OS Phase 1-3 Fastify 5 monolith API + static Founder Console server.
 */
export function createOpcServer(deps: CreateOpcServerDeps): FastifyInstance {
  const bus =
    deps.bus ??
    new CommandBus(
      deps.pool,
      deps.drDeps?.epochAnchor !== undefined
        ? { recoveryAuthority: deps.drDeps.epochAnchor }
        : undefined,
    );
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
            ? { details: serializeJsonSafe(error.details) }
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

  const externalMcpManager =
    deps.externalMcpManager ??
    (deps.mcpGateway !== undefined
      ? new ExternalMcpManager({
          mcpGateway: deps.mcpGateway,
          ...(deps.externalMcpConfigStore !== undefined
            ? { configStore: deps.externalMcpConfigStore }
            : {}),
        })
      : undefined);

  app.addHook('onClose', async () => {
    await externalMcpManager?.closeAll().catch(() => undefined);
  });

  if (
    deps.mcpGateway !== undefined &&
    deps.artifactStore !== undefined &&
    deps.sandboxRunner !== undefined
  ) {
    const mcpGateway = deps.mcpGateway;
    const artifactStore = deps.artifactStore;
    const sandboxRunner = deps.sandboxRunner;
    app.addHook('onReady', async () => {
      try {
        await hydratePromotedToolsFromDb({
          pool: deps.pool,
          mcpGateway,
          artifactStore,
          sandboxRunner,
        });
      } catch (error: unknown) {
        const pgCode =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (pgCode === '42P01' || pgCode === '3F000') {
          return;
        }
        throw error;
      }
    });
  }

  if (externalMcpManager !== undefined && externalMcpManager.hasConfigStore()) {
    const manager = externalMcpManager;
    app.addHook('onReady', async () => {
      await hydratePersistedExternalMcpServersFromDb({
        pool: deps.pool,
        externalMcpManager: manager,
        ...(deps.trustedRawStdioCompanyId !== undefined
          ? { trustedRawStdioCompanyId: deps.trustedRawStdioCompanyId }
          : {}),
      });
    });
  }

  const resolvedEmbeddingProvider: EmbeddingProviderPort | null =
    deps.embeddingProvider === null
      ? null
      : (deps.embeddingProvider ?? new DeterministicEmbeddingProvider());

  if (deps.qaMcpIsolationPolicy !== undefined) {
    setQaMcpIsolationPolicy(app, deps.qaMcpIsolationPolicy);
  }

  registerOpcRoutes(app, {
    pool: deps.pool,
    bus,
    ...(deps.notifier !== undefined ? { notifier: deps.notifier } : {}),
    ...(deps.consoleDistDir !== undefined ? { consoleDistDir: deps.consoleDistDir } : {}),
    embeddingProvider: resolvedEmbeddingProvider,
    ...(deps.modelGateway !== undefined ? { modelGateway: deps.modelGateway } : {}),
    ...(deps.fallbackModelGateway !== undefined
      ? { fallbackModelGateway: deps.fallbackModelGateway }
      : {}),
    ...(deps.mcpGateway !== undefined ? { mcpGateway: deps.mcpGateway } : {}),
    ...(externalMcpManager !== undefined ? { externalMcpManager } : {}),
    ...(deps.trustedRawStdioCompanyId !== undefined
      ? { trustedRawStdioCompanyId: deps.trustedRawStdioCompanyId }
      : {}),
    ...(deps.sandboxRunner !== undefined ? { sandboxRunner: deps.sandboxRunner } : {}),
    ...(deps.codingRuntime !== undefined ? { codingRuntime: deps.codingRuntime } : {}),
    ...(deps.artifactStore !== undefined ? { artifactStore: deps.artifactStore } : {}),
    ...(deps.experimentArmRunner !== undefined
      ? { experimentArmRunner: deps.experimentArmRunner }
      : {}),
    ...(deps.experimentOutputEvaluator !== undefined
      ? { experimentOutputEvaluator: deps.experimentOutputEvaluator }
      : {}),
    ...(deps.computeTerminationVerifier !== undefined
      ? { computeTerminationVerifier: deps.computeTerminationVerifier }
      : {}),
    ...(deps.speculativeBranchEvaluator !== undefined
      ? { speculativeBranchEvaluator: deps.speculativeBranchEvaluator }
      : {}),
    ...(deps.speculativeCostMeter !== undefined
      ? { speculativeCostMeter: deps.speculativeCostMeter }
      : {}),
    ...(deps.speculativeSettlerPrincipalId !== undefined
      ? { speculativeSettlerPrincipalId: deps.speculativeSettlerPrincipalId }
      : {}),
    ...(deps.speculativeTrustedVerifierPrincipalId !== undefined
      ? { speculativeTrustedVerifierPrincipalId: deps.speculativeTrustedVerifierPrincipalId }
      : {}),
    ...(deps.continuityDeps !== undefined ? { continuityDeps: deps.continuityDeps } : {}),
    ...(deps.drDeps !== undefined ? { drDeps: deps.drDeps } : {}),
    ...(deps.stagingPatchRunner !== undefined
      ? { stagingPatchRunner: deps.stagingPatchRunner }
      : {}),
    ...(deps.stagingCiVerifier !== undefined
      ? { stagingCiVerifier: deps.stagingCiVerifier }
      : {}),
    ...(deps.coordinatorPrincipalId !== undefined
      ? { coordinatorPrincipalId: deps.coordinatorPrincipalId }
      : {}),
  });

  if (deps.backgroundWorkers?.enabled === true) {
    const runtime = new OpcServerBackgroundRuntime({
      pool: deps.pool,
      bus,
      ...(deps.artifactStore !== undefined ? { artifactStore: deps.artifactStore } : {}),
      ...(resolvedEmbeddingProvider !== null
        ? { embeddingProvider: resolvedEmbeddingProvider }
        : {}),
      ...(deps.modelGateway !== undefined ? { modelGateway: deps.modelGateway } : {}),
      ...(deps.mcpGateway !== undefined ? { mcpGateway: deps.mcpGateway } : {}),
      ...(deps.notifier !== undefined ? { notifier: deps.notifier } : {}),
      ...(deps.sandboxRunner !== undefined ? { sandboxRunner: deps.sandboxRunner } : {}),
      options: deps.backgroundWorkers,
    });
    (app as unknown as Record<symbol, OpcServerBackgroundRuntime>)[BACKGROUND_RUNTIME_SYMBOL] =
      runtime;
    if (deps.backgroundWorkers.autoStart !== false) {
      app.addHook('onReady', async () => {
        runtime.start();
      });
    }
    app.addHook('onClose', async () => {
      await runtime.stop();
    });
  }

  return app;
}
