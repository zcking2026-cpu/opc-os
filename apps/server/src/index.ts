import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDockerStagingCiVerifier,
  createDockerStagingPatchRunner,
  createRepoBaselineAndSuiteResolver,
  hydratePromotedToolsFromDb,
} from '@opc/evolution';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  ExternalMcpManager,
  HttpEmbeddingProvider,
  HttpModelGateway,
  LocalArtifactStore,
  LocalExternalMcpConfigStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  WebhookNotificationAdapter,
  buildPricingMapFromCatalog,
  createSandboxScriptTool,
  fetchOpenAiModelsCatalog,
  parseExternalMcpConfigsJson,
  resolveModelCatalogPreset,
  type EmbeddingProjectionMode,
  type EmbeddingProviderPort,
  type ModelCatalogEntry,
  type ModelExecutionTier,
  type ModelPricing,
} from '@opc/gateway';
import { CommandBus, createPgPool } from '@opc/kernel';
import type { ExternalActionAdapterPort } from '@opc/runtime';
import {
  OpcError,
  companyId as toCompanyId,
  nonNegativeMicroUsd,
  principalId as toPrincipalId,
  type PrincipalId,
} from '@opc/shared';
import {
  DEFAULT_DR_MIGRATIONS_DIR,
  FileExternalEpochAnchor,
  createEphemeralPgRestoreTarget,
  resolveDefaultDrAnchorDir,
} from '@opc/operations';
import type { Pool } from 'pg';
import {
  createOpcServer,
  hydratePersistedExternalMcpServersFromDb,
  type CreateOpcServerDeps,
} from './app.js';

export * from './app.js';
export * from './auth.js';

const DEFAULT_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3001;
const DEFAULT_MODEL_ID = 'gpt-4o-mini';
const DEFAULT_INPUT_PRICE_MICRO_USD_PER_M = 1_500_000n;
const DEFAULT_OUTPUT_PRICE_MICRO_USD_PER_M = 6_000_000n;
const DEFAULT_BACKGROUND_POLL_MS = 1_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  readonly discoveredModels?: readonly ModelCatalogEntry[];
  readonly embeddingProvider?: EmbeddingProviderPort | null;
  readonly actionAdapter?: ExternalActionAdapterPort;
  readonly coordinatorPrincipalId?: PrincipalId;
}

const ALLOWED_MODEL_TIERS: ReadonlySet<string> = new Set(['T1', 'T2', 'T3', 'T4', 'T5']);

function parsePrefixFilters(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseModelCatalogJson(
  raw: string,
  defaultProviderId: string,
  fallbackPricing: ModelPricing,
): readonly ModelCatalogEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid OPC_MODEL_CATALOG_JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error('OPC_MODEL_CATALOG_JSON must be a JSON array of model definitions');
  }

  const entries: ModelCatalogEntry[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('Each OPC_MODEL_CATALOG_JSON entry must be a JSON object');
    }
    const rec = item as Record<string, unknown>;
    const rawId = rec['modelId'] ?? rec['id'];
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      throw new Error('Each OPC_MODEL_CATALOG_JSON entry must define a non-empty id/modelId');
    }
    const modelId = rawId.trim();
    const displayName =
      typeof rec['displayName'] === 'string' && rec['displayName'].trim().length > 0
        ? rec['displayName'].trim()
        : modelId;
    const providerId =
      typeof rec['providerId'] === 'string' && rec['providerId'].trim().length > 0
        ? rec['providerId'].trim()
        : defaultProviderId;
    const inputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
      rec['inputMicroUsdPerMillion'] !== undefined ? String(rec['inputMicroUsdPerMillion']) : undefined,
      fallbackPricing.inputMicroUsdPerMillion,
    );
    const outputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
      rec['outputMicroUsdPerMillion'] !== undefined
        ? String(rec['outputMicroUsdPerMillion'])
        : undefined,
      fallbackPricing.outputMicroUsdPerMillion,
    );
    const rawTiers = Array.isArray(rec['supportedTiers'])
      ? rec['supportedTiers'].filter(
          (t): t is ModelExecutionTier => typeof t === 'string' && ALLOWED_MODEL_TIERS.has(t),
        )
      : (['T1', 'T2', 'T3', 'T4', 'T5'] as const);
    const supportedTiers: readonly ModelExecutionTier[] =
      rawTiers.length > 0 ? rawTiers : ['T1', 'T2', 'T3', 'T4', 'T5'];

    const rawSupportsReasoningEffort = rec['supportsReasoningEffort'];
    if (
      rawSupportsReasoningEffort !== undefined &&
      typeof rawSupportsReasoningEffort !== 'boolean'
    ) {
      throw new Error(
        `OPC_MODEL_CATALOG_JSON entry "${modelId}" has invalid supportsReasoningEffort (expected boolean)`,
      );
    }

    entries.push({
      modelId,
      displayName,
      providerId,
      pricing: { inputMicroUsdPerMillion, outputMicroUsdPerMillion },
      maxContextTokens:
        typeof rec['maxContextTokens'] === 'number' &&
        Number.isInteger(rec['maxContextTokens']) &&
        rec['maxContextTokens'] > 0
          ? rec['maxContextTokens']
          : 128_000,
      maxOutputTokens:
        typeof rec['maxOutputTokens'] === 'number' &&
        Number.isInteger(rec['maxOutputTokens']) &&
        rec['maxOutputTokens'] > 0
          ? rec['maxOutputTokens']
          : 16_384,
      supportsStreaming:
        typeof rec['supportsStreaming'] === 'boolean' ? rec['supportsStreaming'] : true,
      supportsToolCalls:
        typeof rec['supportsToolCalls'] === 'boolean' ? rec['supportsToolCalls'] : true,
      supportsJsonMode:
        typeof rec['supportsJsonMode'] === 'boolean' ? rec['supportsJsonMode'] : true,
      ...(typeof rec['supportsVision'] === 'boolean'
        ? { supportsVision: rec['supportsVision'] }
        : {}),
      ...(rawSupportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: rawSupportsReasoningEffort }
        : {}),
      supportedTiers,
      qualityScore:
        typeof rec['qualityScore'] === 'number' && Number.isFinite(rec['qualityScore'])
          ? rec['qualityScore']
          : 90,
      expectedLatencyMs:
        typeof rec['expectedLatencyMs'] === 'number' &&
        Number.isFinite(rec['expectedLatencyMs']) &&
        rec['expectedLatencyMs'] >= 0
          ? rec['expectedLatencyMs']
          : 500,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(
        parseNonNegativeBigIntEnv(
          rec['expectedModelCostMicroUsd'] !== undefined
            ? String(rec['expectedModelCostMicroUsd'])
            : undefined,
          1_000n,
        ),
      ),
    });
  }
  return entries;
}

function mergeCatalogEntries(
  ...lists: readonly (readonly ModelCatalogEntry[] | undefined)[]
): readonly ModelCatalogEntry[] {
  const byId = new Map<string, ModelCatalogEntry>();
  for (const list of lists) {
    if (list === undefined) {
      continue;
    }
    for (const entry of list) {
      byId.set(entry.modelId, entry);
    }
  }
  return [...byId.values()];
}

function createEmbeddingProviderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): EmbeddingProviderPort | null {
  const rawMode = env['OPC_EMBEDDING_PROVIDER']?.trim().toLowerCase();
  const embeddingIndexVersion = env['OPC_EMBEDDING_INDEX_VERSION']?.trim();

  if (rawMode === undefined || rawMode.length === 0 || rawMode === 'deterministic') {
    return new DeterministicEmbeddingProvider(
      embeddingIndexVersion !== undefined && embeddingIndexVersion.length > 0
        ? { indexVersion: embeddingIndexVersion }
        : undefined,
    );
  }

  if (rawMode === 'none' || rawMode === 'disabled' || rawMode === 'off') {
    return null;
  }

  if (rawMode === 'http') {
    const baseUrl = env['OPC_EMBEDDING_BASE_URL']?.trim();
    if (baseUrl === undefined || baseUrl.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'OPC_EMBEDDING_BASE_URL is required when OPC_EMBEDDING_PROVIDER=http',
      );
    }

    const model = env['OPC_EMBEDDING_MODEL']?.trim();
    if (model === undefined || model.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'OPC_EMBEDDING_MODEL is required when OPC_EMBEDDING_PROVIDER=http',
      );
    }

    const apiKey = env['OPC_EMBEDDING_API_KEY']?.trim();
    const providerId = env['OPC_EMBEDDING_PROVIDER_ID']?.trim();
    const rawTimeoutMs = env['OPC_EMBEDDING_TIMEOUT_MS']?.trim();
    let timeoutMs: number | undefined;
    if (rawTimeoutMs !== undefined && rawTimeoutMs.length > 0) {
      const parsed = Number(rawTimeoutMs);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_TIMEOUT_MS: "${rawTimeoutMs}" (must be a positive integer)`,
          { rawTimeoutMs },
        );
      }
      timeoutMs = parsed;
    }

    const rawMaxResponseBytes = env['OPC_EMBEDDING_MAX_RESPONSE_BYTES']?.trim();
    let maxResponseBytes: number | undefined;
    if (rawMaxResponseBytes !== undefined && rawMaxResponseBytes.length > 0) {
      if (!/^\d+$/.test(rawMaxResponseBytes)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_MAX_RESPONSE_BYTES: "${rawMaxResponseBytes}" (must be a positive integer)`,
          { rawMaxResponseBytes },
        );
      }
      const parsed = Number(rawMaxResponseBytes);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_MAX_RESPONSE_BYTES: "${rawMaxResponseBytes}" (must be a positive integer)`,
          { rawMaxResponseBytes },
        );
      }
      maxResponseBytes = parsed;
    }

    const rawMaxVectorLength = env['OPC_EMBEDDING_MAX_VECTOR_LENGTH']?.trim();
    let maxVectorLength: number | undefined;
    if (rawMaxVectorLength !== undefined && rawMaxVectorLength.length > 0) {
      if (!/^\d+$/.test(rawMaxVectorLength)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_MAX_VECTOR_LENGTH: "${rawMaxVectorLength}" (must be a positive integer)`,
          { rawMaxVectorLength },
        );
      }
      const parsed = Number(rawMaxVectorLength);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_MAX_VECTOR_LENGTH: "${rawMaxVectorLength}" (must be a positive integer)`,
          { rawMaxVectorLength },
        );
      }
      maxVectorLength = parsed;
    }

    const rawProjectionMode = env['OPC_EMBEDDING_PROJECTION_MODE']?.trim().toLowerCase();
    let projectionMode: EmbeddingProjectionMode | undefined;
    if (rawProjectionMode !== undefined && rawProjectionMode.length > 0) {
      if (
        rawProjectionMode !== 'strict' &&
        rawProjectionMode !== 'truncate_l2' &&
        rawProjectionMode !== 'folded_l2'
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Invalid OPC_EMBEDDING_PROJECTION_MODE: "${rawProjectionMode}" (expected strict, truncate_l2, or folded_l2)`,
          { projectionMode: rawProjectionMode },
        );
      }
      projectionMode = rawProjectionMode;
    }

    return new HttpEmbeddingProvider({
      baseUrl,
      model,
      ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
      ...(providerId !== undefined && providerId.length > 0 ? { providerId } : {}),
      ...(embeddingIndexVersion !== undefined && embeddingIndexVersion.length > 0
        ? { indexVersion: embeddingIndexVersion }
        : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(maxVectorLength !== undefined ? { maxVectorLength } : {}),
      ...(projectionMode !== undefined ? { projectionMode } : {}),
    });
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unsupported OPC_EMBEDDING_PROVIDER: "${rawMode}" (expected deterministic, http, or none)`,
    { provider: rawMode },
  );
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
  const browserProfilesBaseDir = resolve(
    env['OPC_BROWSER_PROFILE_DIR']?.trim() || resolve(baseDir, '.opc-browser-profiles'),
  );
  const externalMcpStorePath = resolve(
    env['OPC_EXTERNAL_MCP_STORE_PATH']?.trim() ||
      resolve(artifactDir, 'external-mcp-servers.json'),
  );
  const externalMcpConfigStore = new LocalExternalMcpConfigStore({
    filePath: externalMcpStorePath,
    browserProfilesBaseDir,
  });
  const externalMcpManager = new ExternalMcpManager({
    mcpGateway,
    browserProfilesBaseDir,
    configStore: externalMcpConfigStore,
  });

  const modelBaseUrl = env['OPC_MODEL_BASE_URL']?.trim();
  const modelApiKey = env['OPC_MODEL_API_KEY']?.trim();
  const catalogPresetRaw = env['OPC_MODEL_CATALOG_PRESET']?.trim();
  const catalogJsonRaw = env['OPC_MODEL_CATALOG_JSON']?.trim();
  const explicitProviderId = env['OPC_MODEL_PROVIDER_ID']?.trim();
  const inferredProviderId =
    explicitProviderId !== undefined && explicitProviderId.length > 0
      ? explicitProviderId
      : catalogPresetRaw !== undefined && catalogPresetRaw.toLowerCase().startsWith('magpie')
        ? 'magpie'
        : undefined;
  const inputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
    env['OPC_MODEL_INPUT_MICRO_USD_PER_M'],
    DEFAULT_INPUT_PRICE_MICRO_USD_PER_M,
  );
  const outputMicroUsdPerMillion = parseNonNegativeBigIntEnv(
    env['OPC_MODEL_OUTPUT_MICRO_USD_PER_M'],
    DEFAULT_OUTPUT_PRICE_MICRO_USD_PER_M,
  );
  const fallbackModelPricing: ModelPricing = {
    inputMicroUsdPerMillion,
    outputMicroUsdPerMillion,
  };

  const presetCatalog =
    catalogPresetRaw !== undefined && catalogPresetRaw.length > 0
      ? resolveModelCatalogPreset(catalogPresetRaw)
      : undefined;
  const jsonCatalog =
    catalogJsonRaw !== undefined && catalogJsonRaw.length > 0
      ? parseModelCatalogJson(
          catalogJsonRaw,
          inferredProviderId ?? 'http-openai',
          fallbackModelPricing,
        )
      : undefined;
  const mergedCatalog = mergeCatalogEntries(presetCatalog, overrides.discoveredModels, jsonCatalog);

  const explicitDefaultModel = env['OPC_MODEL_DEFAULT']?.trim();
  const defaultModel =
    explicitDefaultModel !== undefined && explicitDefaultModel.length > 0
      ? explicitDefaultModel
      : mergedCatalog.some((m) => m.modelId === 'codex/gpt-6.2-sol')
        ? 'codex/gpt-6.2-sol'
        : mergedCatalog[0]?.modelId ?? DEFAULT_MODEL_ID;

  const catalogPricing = buildPricingMapFromCatalog(mergedCatalog);
  const pricingByModel: Record<string, ModelPricing> = {
    ...catalogPricing,
    ...(!Object.hasOwn(catalogPricing, defaultModel)
      ? {
          [defaultModel]: fallbackModelPricing,
        }
      : {}),
  };

  const modelGateway =
    modelBaseUrl !== undefined && modelBaseUrl.length > 0
      ? new HttpModelGateway({
          baseUrl: modelBaseUrl,
          ...(modelApiKey !== undefined && modelApiKey.length > 0 ? { apiKey: modelApiKey } : {}),
          ...(inferredProviderId !== undefined ? { providerId: inferredProviderId } : {}),
          defaultModel,
          pricingByModel,
          ...(mergedCatalog.length > 0 ? { models: mergedCatalog } : {}),
        })
      : undefined;

  const backgroundEnabled = env['OPC_DISABLE_BACKGROUND_WORKERS']?.trim() !== '1';
  const embeddingProvider: EmbeddingProviderPort | null =
    overrides.embeddingProvider !== undefined
      ? overrides.embeddingProvider
      : createEmbeddingProviderFromEnv(env);
  const pollIntervalMs = parsePositiveIntEnv(
    env['OPC_BACKGROUND_POLL_MS'],
    DEFAULT_BACKGROUND_POLL_MS,
  );
  const mediaSandboxImage = env['OPC_MEDIA_SANDBOX_IMAGE']?.trim() || 'opc-media-sandbox:local';
  const rawMaxCompanyMediaBytes = env['OPC_MAX_COMPANY_MEDIA_BYTES']?.trim();
  const maxCompanyMediaBytes =
    rawMaxCompanyMediaBytes !== undefined && /^\d+$/.test(rawMaxCompanyMediaBytes)
      ? BigInt(rawMaxCompanyMediaBytes)
      : undefined;

  const pool = overrides.pool ?? createPgPool(databaseUrl);
  const rawCoordinatorPrincipalId = env['OPC_COORDINATOR_PRINCIPAL_ID']?.trim();
  const coordinatorPrincipalId =
    overrides.coordinatorPrincipalId !== undefined
      ? toPrincipalId(overrides.coordinatorPrincipalId)
      : rawCoordinatorPrincipalId !== undefined && rawCoordinatorPrincipalId.length > 0
        ? toPrincipalId(rawCoordinatorPrincipalId)
        : undefined;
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

  const allowRawStdioFlag = env['OPC_ALLOW_TENANT_RAW_STDIO_MCP']?.trim() === '1';
  const rawTrustedStdioCompanyId = env['OPC_RAW_STDIO_TRUSTED_COMPANY_ID']?.trim();
  const trustedRawStdioCompanyId =
    allowRawStdioFlag &&
    rawTrustedStdioCompanyId !== undefined &&
    UUID_PATTERN.test(rawTrustedStdioCompanyId)
      ? toCompanyId(rawTrustedStdioCompanyId.toLowerCase())
      : undefined;

  return {
    pool,
    bus,
    ...(notifier !== undefined ? { notifier } : {}),
    consoleDistDir,
    artifactStore,
    drDeps,
    mcpGateway,
    externalMcpConfigStore,
    externalMcpManager,
    ...(trustedRawStdioCompanyId !== undefined ? { trustedRawStdioCompanyId } : {}),
    embeddingProvider,
    ...(modelGateway !== undefined ? { modelGateway } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(codingRuntime !== undefined ? { codingRuntime } : {}),
    ...(stagingPatchRunner !== undefined ? { stagingPatchRunner } : {}),
    ...(stagingCiVerifier !== undefined ? { stagingCiVerifier } : {}),
    ...(coordinatorPrincipalId !== undefined ? { coordinatorPrincipalId } : {}),
    backgroundWorkers: {
      enabled: backgroundEnabled,
      autoStart: overrides.autoStartWorkers ?? true,
      pollIntervalMs,
      mediaSandboxImage,
      ...(maxCompanyMediaBytes !== undefined && maxCompanyMediaBytes > 0n
        ? { maxCompanyMediaBytes }
        : {}),
      ...(overrides.actionAdapter !== undefined ? { actionAdapter: overrides.actionAdapter } : {}),
    },
  };
}

export interface ConnectStartupExternalMcpResult {
  readonly connected: readonly {
    readonly serverId: string;
    readonly companyId: string;
    readonly toolCount: number;
  }[];
  readonly skipped: readonly {
    readonly serverId: string;
    readonly reason: string;
  }[];
}

/**
 * Parses and connects startup external MCP servers from `OPC_MCP_SERVERS_JSON` strictly scoped to
 * verified `opc.company` tenants (F-001 fail-closed: entries missing a valid existing `companyId`
 * are logged and skipped, never connected into global `#tools`).
 */
export async function connectStartupExternalMcpServersFromJson(params: {
  readonly pool: Pool;
  readonly externalMcpManager: ExternalMcpManager;
  readonly rawMcpServersJson: string | undefined;
  readonly writeStdout?: (chunk: string) => void;
  readonly writeStderr?: (chunk: string) => void;
}): Promise<ConnectStartupExternalMcpResult> {
  const writeStdout =
    params.writeStdout ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });
  const writeStderr =
    params.writeStderr ??
    ((chunk: string) => {
      process.stderr.write(chunk);
    });

  const trimmed = params.rawMcpServersJson?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return { connected: [], skipped: [] };
  }

  let mcpConfigs: ReturnType<typeof parseExternalMcpConfigsJson> = [];
  try {
    mcpConfigs = parseExternalMcpConfigsJson(trimmed);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    writeStderr(
      `Warning: Invalid OPC_MCP_SERVERS_JSON (${detail}); skipping startup external MCP connections\n`,
    );
    return { connected: [], skipped: [] };
  }

  const connected: Array<{
    readonly serverId: string;
    readonly companyId: string;
    readonly toolCount: number;
  }> = [];
  const skipped: Array<{ readonly serverId: string; readonly reason: string }> = [];

  for (const config of mcpConfigs) {
    const rawCompanyId = config.companyId?.trim();
    if (
      rawCompanyId === undefined ||
      rawCompanyId.length === 0 ||
      !UUID_PATTERN.test(rawCompanyId)
    ) {
      const reason =
        rawCompanyId === undefined || rawCompanyId.length === 0
          ? 'missing required companyId'
          : `malformed companyId "${rawCompanyId}" (expected UUID)`;
      writeStderr(
        `Warning: Skipping startup external MCP server "${config.serverId}" (${reason}); unscoped startup external MCP servers are not permitted\n`,
      );
      skipped.push({ serverId: config.serverId, reason });
      continue;
    }

    let canonicalCompanyId: string | undefined;
    try {
      const companyRes = await params.pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.company WHERE id = $1',
        [rawCompanyId],
      );
      canonicalCompanyId = companyRes.rows[0]?.id;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = `company lookup failed (${detail})`;
      writeStderr(
        `Warning: Skipping startup external MCP server "${config.serverId}" (${reason})\n`,
      );
      skipped.push({ serverId: config.serverId, reason });
      continue;
    }

    if (canonicalCompanyId === undefined) {
      const reason = `companyId "${rawCompanyId}" not found in opc.company`;
      writeStderr(
        `Warning: Skipping startup external MCP server "${config.serverId}" (${reason})\n`,
      );
      skipped.push({ serverId: config.serverId, reason });
      continue;
    }

    try {
      const connectedServer = await params.externalMcpManager.connectServer(
        { ...config, companyId: canonicalCompanyId },
        canonicalCompanyId,
        { persist: false },
      );
      connected.push({
        serverId: connectedServer.serverId,
        companyId: canonicalCompanyId,
        toolCount: connectedServer.toolCount,
      });
      writeStdout(
        `OPC OS External MCP connected: ${connectedServer.serverId} (company=${canonicalCompanyId}, ${connectedServer.toolCount} tools)\n`,
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = `connection failed (${detail})`;
      writeStderr(
        `Warning: External MCP server "${config.serverId}" failed to connect on startup (${detail}); continuing without it\n`,
      );
      skipped.push({ serverId: config.serverId, reason });
    }
  }

  return { connected, skipped };
}

export async function startServerFromEnv(): Promise<void> {
  const host = process.env['HOST']?.trim() || DEFAULT_HOST;
  const port = parsePort(process.env['PORT']);

  const modelBaseUrl = process.env['OPC_MODEL_BASE_URL']?.trim();
  const discoverModels = process.env['OPC_MODEL_DISCOVER']?.trim() === '1';
  let discoveredModels: readonly ModelCatalogEntry[] | undefined;

  if (modelBaseUrl !== undefined && modelBaseUrl.length > 0 && discoverModels) {
    const modelApiKey = process.env['OPC_MODEL_API_KEY']?.trim();
    const prefixFilters = parsePrefixFilters(process.env['OPC_MODEL_FILTER_PREFIXES']);
    const providerId =
      process.env['OPC_MODEL_PROVIDER_ID']?.trim() ||
      (process.env['OPC_MODEL_CATALOG_PRESET']?.trim().toLowerCase().startsWith('magpie')
        ? 'magpie'
        : undefined);
    try {
      discoveredModels = await fetchOpenAiModelsCatalog({
        baseUrl: modelBaseUrl,
        ...(modelApiKey !== undefined && modelApiKey.length > 0 ? { apiKey: modelApiKey } : {}),
        ...(prefixFilters.length > 0 ? { prefixFilters } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Warning: OPC_MODEL_DISCOVER failed (${detail}); falling back to configured preset/default model\n`,
      );
    }
  }

  const deps = createProductionServerDepsFromEnv(
    process.env,
    discoveredModels !== undefined ? { discoveredModels } : {},
  );
  const app = createOpcServer(deps);

  if (
    deps.mcpGateway !== undefined &&
    deps.artifactStore !== undefined &&
    deps.sandboxRunner !== undefined
  ) {
    try {
      const hydrated = await hydratePromotedToolsFromDb({
        pool: deps.pool,
        mcpGateway: deps.mcpGateway,
        artifactStore: deps.artifactStore,
        sandboxRunner: deps.sandboxRunner,
      });
      if (hydrated.hydratedCount > 0 || hydrated.skippedCount > 0) {
        process.stdout.write(
          `OPC OS Promoted MCP tools hydrated: ${hydrated.hydratedCount} (skipped=${hydrated.skippedCount})\n`,
        );
      }
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Warning: Failed to hydrate promoted MCP tools on startup (${detail}); continuing\n`,
      );
    }
  }

  if (deps.externalMcpManager !== undefined && deps.externalMcpManager.hasConfigStore()) {
    try {
      const hydratedExternal = await hydratePersistedExternalMcpServersFromDb({
        pool: deps.pool,
        externalMcpManager: deps.externalMcpManager,
        ...(deps.trustedRawStdioCompanyId !== undefined
          ? { trustedRawStdioCompanyId: deps.trustedRawStdioCompanyId }
          : {}),
        writeStdout: (chunk) => {
          process.stdout.write(chunk);
        },
        writeStderr: (chunk) => {
          process.stderr.write(chunk);
        },
      });
      if (hydratedExternal.hydrated.length > 0 || hydratedExternal.skipped.length > 0) {
        process.stdout.write(
          `OPC OS Persisted External MCP servers hydrated: ${hydratedExternal.hydrated.length} (skipped=${hydratedExternal.skipped.length})\n`,
        );
      }
    } catch (error: unknown) {
      if (error instanceof OpcError && error.code === 'VALIDATION_ERROR') {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Warning: Failed to hydrate persisted External MCP servers on startup (${detail}); continuing\n`,
      );
    }
  }

  const rawMcpServersJson = process.env['OPC_MCP_SERVERS_JSON']?.trim();
  if (
    rawMcpServersJson !== undefined &&
    rawMcpServersJson.length > 0 &&
    deps.externalMcpManager !== undefined
  ) {
    await connectStartupExternalMcpServersFromJson({
      pool: deps.pool,
      externalMcpManager: deps.externalMcpManager,
      rawMcpServersJson,
    });
  }

  const shutdown = async (): Promise<void> => {
    await app.close().catch(() => undefined);
    await deps.pool.end().catch(() => undefined);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  const address = await app.listen({ host, port });
  process.stdout.write(`OPC OS Server listening at ${address}\n`);
  if (deps.modelGateway instanceof HttpModelGateway) {
    const caps = deps.modelGateway.describe();
    const catalog = deps.modelGateway.getCatalog();
    process.stdout.write(
      `OPC OS Model Gateway: ${caps.providerId} (${catalog.length} models, default=${caps.modelId})\n`,
    );
  }
}

if (isExecutedDirectly()) {
  void startServerFromEnv().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`Failed to start OPC OS Server: ${message}\n`);
    process.exit(1);
  });
}
