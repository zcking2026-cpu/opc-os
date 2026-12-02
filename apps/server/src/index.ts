import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDockerStagingCiVerifier,
  createDockerStagingPatchRunner,
  createRepoBaselineAndSuiteResolver,
} from '@opc/evolution';
import {
  DockerSandboxRunner,
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  WebhookNotificationAdapter,
  createSandboxScriptTool,
} from '@opc/gateway';
import { CommandBus, createPgPool } from '@opc/kernel';
import {
  DEFAULT_DR_MIGRATIONS_DIR,
  FileExternalEpochAnchor,
  createEphemeralPgRestoreTarget,
  resolveDefaultDrAnchorDir,
} from '@opc/operations';
import type { Pool } from 'pg';
import { createOpcServer, type CreateOpcServerDeps } from './app.js';

export * from './app.js';
export * from './auth.js';

const DEFAULT_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3001;
const DEFAULT_MODEL_ID = 'gpt-4o-mini';
const DEFAULT_INPUT_PRICE_MICRO_USD_PER_M = 1_500_000n;
const DEFAULT_OUTPUT_PRICE_MICRO_USD_PER_M = 6_000_000n;
const DEFAULT_BACKGROUND_POLL_MS = 1_000;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT environment variable: ${raw}`);
  }
  return parsed;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseNonNegativeBigIntEnv(raw: string | undefined, fallback: bigint): bigint {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  return BigInt(trimmed);
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined || argv1.length === 0) {
    return false;
  }
  const currentFile = fileURLToPath(import.meta.url);
  const entryFile = resolve(argv1);
  if (process.platform === 'win32') {
    return currentFile.toLowerCase() === entryFile.toLowerCase();
  }
  return currentFile === entryFile;
}

export interface ProductionServerEnvOverrides {
  readonly pool?: Pool;
  readonly bus?: CommandBus;
  readonly cwd?: string;
  readonly repoRoot?: string;
  readonly selfRdSuitesDir?: string;
  readonly autoStartWorkers?: boolean;
}

/**
 * Constructs the full production monolith dependency graph from environment variables:
 * - PostgreSQL pool & `CommandBus`
 * - `LocalArtifactStore`
 * - `DockerSandboxRunner`, `SandboxedCodingRuntimeAdapter`, M7 `stagingPatchRunner` & `stagingCiVerifier`
 * - `ManagedMcpGateway` (with isolated sandbox script tool)
 * - Optional `HttpModelGateway` (`OPC_MODEL_BASE_URL`) & `WebhookNotificationAdapter` (`OPC_WEBHOOK_URL`)
 * - Built-in `OpcServerBackgroundRuntime` (durable wait waker, queue promoter, outbox webhook consumer, `AgentHarness` worker)
 */
export function createProductionServerDepsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: ProductionServerEnvOverrides = {},
): CreateOpcServerDeps {
  const databaseUrl = env['OPC_DATABASE_URL']?.trim() || DEFAULT_DATABASE_URL;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const consoleDistDir =
    env['OPC_CONSOLE_DIST_DIR']?.trim() || resolve(currentDir, '../../console/dist');

  const webhookUrl = env['OPC_WEBHOOK_URL']?.trim();
  const webhookSecret = env['OPC_WEBHOOK_SECRET']?.trim();
  const notifier =
    webhookUrl !== undefined && webhookUrl.length > 0
      ? new WebhookNotificationAdapter({
          url: webhookUrl,
          ...(webhookSecret !== undefined && webhookSecret.length > 0
            ? { secret: webhookSecret }
            : {}),
        })
      : undefined;

  const baseDir = overrides.cwd ?? process.cwd();
  const artifactDir = env['OPC_ARTIFACT_DIR']?.trim() || resolve(baseDir, '.opc-artifacts');
  const artifactStore = new LocalArtifactStore(resolve(artifactDir));

  const dockerDisabled = env['OPC_DISABLE_DOCKER']?.trim() === '1';
  const dockerBinary = env['OPC_DOCKER_BINARY']?.trim();
  const sandboxImage = env['OPC_SANDBOX_IMAGE']?.trim();

  const sandboxRunner = dockerDisabled
    ? undefined
    : new DockerSandboxRunner({
        ...(dockerBinary !== undefined && dockerBinary.length > 0 ? { dockerBinary } : {}),
        ...(sandboxImage !== undefined && sandboxImage.length > 0
          ? { defaultImage: sandboxImage }
          : {}),
      });

  const codingRuntime =
    sandboxRunner !== undefined
      ? new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          ...(sandboxImage !== undefined && sandboxImage.length > 0
            ? { defaultImage: sandboxImage }
            : {}),
        })
      : undefined;

  const rawSuitesDir = overrides.selfRdSuitesDir?.trim() || env['OPC_SELF_RD_SUITES_DIR']?.trim();
  const selfRdSuitesDir =
    rawSuitesDir !== undefined && rawSuitesDir.length > 0
      ? resolve(baseDir, rawSuitesDir)
      : undefined;
  const repoRoot = resolve(baseDir, overrides.repoRoot ?? resolve(currentDir, '../../..'));
  const tsSandboxImage = env['OPC_TS_SANDBOX_IMAGE']?.trim() || 'node:22-alpine';

  const baselineAndSuiteResolver = createRepoBaselineAndSuiteResolver({
    repoRoot,
    ...(selfRdSuitesDir !== undefined ? { suitesDir: selfRdSuitesDir } : {}),
  });

  const stagingPatchRunner =
    sandboxRunner !== undefined
      ? createDockerStagingPatchRunner({
          sandboxRunner,
          ...(codingRuntime !== undefined ? { codingRuntime } : {}),
          artifactStore,
          resolveBaselineSource: baselineAndSuiteResolver.resolveBaselineSource,
          ...(sandboxImage !== undefined && sandboxImage.length > 0
            ? { defaultImage: sandboxImage }
            : {}),
        })
      : undefined;

  const stagingCiVerifier =
    sandboxRunner !== undefined
      ? createDockerStagingCiVerifier({
          sandboxRunner,
          artifactStore,
          tsSandboxImage,
          repoRootDir: repoRoot,
          resolveBaselineAndSuite: baselineAndSuiteResolver.resolveBaselineAndSuite,
          resolveCombinedSuite: baselineAndSuiteResolver.resolveCombinedSuite,
          ...(sandboxImage !== undefined && sandboxImage.length > 0
            ? { defaultImage: sandboxImage }
            : {}),
        })
      : undefined;

  const mcpGateway = new ManagedMcpGateway();
  if (sandboxRunner !== undefined) {
    mcpGateway.registerTool(createSandboxScriptTool(sandboxRunner));
  }

  const modelBaseUrl = env['OPC_MODEL_BASE_URL']?.trim();
  const modelApiKey = env['OPC_MODEL_API_KEY']?.trim();
  const defaultModel = env['OPC_MODEL_DEFAULT']?.trim() || DEFAULT_MODEL_ID;
  const inputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
    env['OPC_MODEL_INPUT_MICRO_USD_PER_M'],
    DEFAULT_INPUT_PRICE_MICRO_USD_PER_M,
  );
  const outputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
    env['OPC_MODEL_OUTPUT_MICRO_USD_PER_M'],
    DEFAULT_OUTPUT_PRICE_MICRO_USD_PER_M,
  );
  const modelGateway =
    modelBaseUrl !== undefined && modelBaseUrl.length > 0
      ? new HttpModelGateway({
          baseUrl: modelBaseUrl,
          ...(modelApiKey !== undefined && modelApiKey.length > 0 ? { apiKey: modelApiKey } : {}),
          defaultModel,
          pricingByModel: {
            [defaultModel]: {
              inputMicroUsdPerMillion,
              outputMicroUsdPerMillion,
            },
          },
        })
      : undefined;

  const backgroundEnabled = env['OPC_DISABLE_BACKGROUND_WORKERS']?.trim() !== '1';
  const pollIntervalMs = parsePositiveIntEnv(
    env['OPC_BACKGROUND_POLL_MS'],
    DEFAULT_BACKGROUND_POLL_MS,
  );

  const pool = overrides.pool ?? createPgPool(databaseUrl);
  const drAnchorDir = resolveDefaultDrAnchorDir(env, overrides.cwd);
  const drMigrationsDir = env['OPC_MIGRATIONS_DIR']?.trim() || DEFAULT_DR_MIGRATIONS_DIR;
  const drEpochAnchor = new FileExternalEpochAnchor(drAnchorDir);
  const bus = overrides.bus ?? new CommandBus(pool, { recoveryAuthority: drEpochAnchor });
  const drDeps = {
    epochAnchor: drEpochAnchor,
    createRestoreTarget: async ({ drillId }: { readonly drillId: string }) =>
      await createEphemeralPgRestoreTarget({
        sourcePool: pool,
        migrationsDir: drMigrationsDir,
        label: `opc_dr_${drillId.replace(/-/g, '').slice(0, 8)}`,
      }),
    migrationsDir: drMigrationsDir,
  };

  return {
    pool,
    bus,
    ...(notifier !== undefined ? { notifier } : {}),
    consoleDistDir,
    artifactStore,
    drDeps,
    mcpGateway,
    ...(modelGateway !== undefined ? { modelGateway } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(codingRuntime !== undefined ? { codingRuntime } : {}),
    ...(stagingPatchRunner !== undefined ? { stagingPatchRunner } : {}),
    ...(stagingCiVerifier !== undefined ? { stagingCiVerifier } : {}),
    backgroundWorkers: {
      enabled: backgroundEnabled,
      autoStart: overrides.autoStartWorkers ?? true,
      pollIntervalMs,
    },
  };
}

export async function startServerFromEnv(): Promise<void> {
  const host = process.env['HOST']?.trim() || DEFAULT_HOST;
  const port = parsePort(process.env['PORT']);

  const deps = createProductionServerDepsFromEnv(process.env);
  const app = createOpcServer(deps);

  const shutdown = async (): Promise<void> => {
    await app.close().catch(() => undefined);
    await deps.pool.end().catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  const address = await app.listen({ host, port });
  process.stdout.write(`OPC OS Server listening at ${address}\n`);
}

if (isExecutedDirectly()) {
  void startServerFromEnv().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`Failed to start OPC OS Server: ${message}\n`);
    process.exit(1);
  });
}
