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
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type ModelGatewayPort,
  type SandboxRunnerPort,
  type SandboxedCodingRuntimeAdapter,
  type WebhookNotificationAdapter,
} from '@opc/gateway';
import { CommandBus } from '@opc/kernel';
import type {
  ContinuityDrillRuntimeDeps,
  DisasterRecoveryRuntimeDeps,
} from '@opc/operations';
import { OpcError, type CompanyId, type OpcErrorCode, type PrincipalId } from '@opc/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  OpcServerBackgroundRuntime,
  type BackgroundRuntimeOptions,
} from './background-runtime.js';
import { serializeJsonSafe } from './http-utils.js';
import { registerOpcRoutes } from './routes.js';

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
      ? new ExternalMcpManager({ mcpGateway: deps.mcpGateway })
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

  const resolvedEmbeddingProvider: EmbeddingProviderPort | null =
    deps.embeddingProvider === null
      ? null
      : (deps.embeddingProvider ?? new DeterministicEmbeddingProvider());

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
