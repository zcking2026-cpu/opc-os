import {
  CAPABILITY_KINDS,
  CAPABILITY_VERSION_STATUSES,
  CHANGE_DECISIONS,
  CHANGE_PROPOSAL_STATUSES,
  EPISTEMIC_TYPES,
  EVALUATION_VERDICTS,
  EXPERIMENT_STATUSES,
  LINEAGE_RELATIONS,
  MEMORY_KINDS,
  MEMORY_STATUSES,
} from '@opc/domain';
import {
  addLineageEdge,
  assignExperimentSamples,
  completeExperiment,
  createExperiment,
  decideChangeProposal,
  detectRepetitionFriction,
  evaluateExperimentReport,
  executeExperimentAssignment,
  getChangeProposal,
  getExperiment,
  listCapabilities,
  listChangeProposals,
  listExperiments,
  listMemories,
  listMemoryConflicts,
  promoteMemory,
  proposeChange,
  proposeMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  queryBiTemporalMemory,
  queryHybridRag,
  reconcileCapabilityHeadToGateway,
  recordCapabilityEvaluation,
  recordExecutionExperience,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerExperimentVariant,
  resolveMemoryConflict,
  resolvePinnedCapability,
  retrieveExecutionExperiences,
  revokeMemoryOrSource,
  runSandboxedRdTask,
  transitionCapabilityVersion,
  unbindCompanyCapabilityTools,
  verifyChangeCandidate,
  verifyMemory,
  type CapabilityScopeCeiling,
  type ExperimentArmRunnerPort,
  type ExperimentOutputEvaluatorPort,
} from '@opc/evolution';
import {
  DeterministicEmbeddingProvider,
  type EmbeddingProviderPort,
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type SandboxedCodingRuntimeAdapter,
  type SandboxRunnerPort,
} from '@opc/gateway';
import type { CommandBus } from '@opc/kernel';
import {
  OpcError,
  capabilityId,
  changeProposalId,
  evaluationId,
  experimentId,
  manifestId,
  memoryConflictId,
  memoryId,
  orgId,
  taskId,
  variantId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  BOOLEAN_QUERY_SCHEMA,
  MICRO_USD_INPUT_SCHEMA,
  SHA256_HEX_SCHEMA,
  normalizeEmptyBody,
  parseBooleanQuery,
  parseWithZod,
  positiveIntQuerySchema,
  resolveIdempotencyKey,
  sendCommandResult,
  serializeJsonSafe,
} from './http-utils.js';

export interface RegisterEvolutionRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly embeddingProvider?: EmbeddingProviderPort | null;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter;
  readonly artifactStore?: LocalArtifactStore;
  readonly experimentArmRunner?: ExperimentArmRunnerPort;
  readonly experimentOutputEvaluator?: ExperimentOutputEvaluatorPort;
}

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_RD_INPUT_KEYS = new Set(['task.json', 'constructor', 'prototype', '__proto__']);
const ALLOWED_RD_EXECUTABLES = new Set<string>(['python3', 'python', 'node', 'sh']);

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

const RD_INPUT_FILES_SCHEMA = z.record(z.string()).superRefine((files, ctx) => {
  const keys = Object.getOwnPropertyNames(files);
  if (keys.length > 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'inputFiles must contain at most 32 entries',
    });
    return;
  }
  let totalBytes = 0;
  for (const key of keys) {
    if (FORBIDDEN_RD_INPUT_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `inputFiles contains reserved key '${key}'`,
      });
      return;
    }
    if (key.length === 0 || key.length > 256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'inputFiles key must be between 1 and 256 characters',
      });
      return;
    }
    totalBytes += Buffer.byteLength(files[key] ?? '', 'utf8');
    if (totalBytes > 524_288) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'inputFiles total byte size must not exceed 524288 bytes',
      });
      return;
    }
  }
});

const MEMORY_ID_PARAM_SCHEMA = z.object({ memoryId: z.string().uuid() }).strict();
const CONFLICT_ID_PARAM_SCHEMA = z.object({ conflictId: z.string().uuid() }).strict();
const CAPABILITY_ID_PARAM_SCHEMA = z.object({ capabilityId: z.string().uuid() }).strict();
const VERSION_ID_PARAM_SCHEMA = z.object({ versionId: z.string().uuid() }).strict();
const PROPOSAL_ID_PARAM_SCHEMA = z.object({ proposalId: z.string().uuid() }).strict();
const EXPERIMENT_ID_PARAM_SCHEMA = z.object({ experimentId: z.string().uuid() }).strict();

const LIST_MEMORIES_QUERY_SCHEMA = z
  .object({
    scopeRef: z.string().trim().min(1).optional(),
    factKey: z.string().trim().min(1).optional(),
    purpose: z.string().trim().min(1).optional(),
    rightsRef: z.string().trim().min(1).optional(),
    kind: z.enum(MEMORY_KINDS).optional(),
    epistemicType: z.enum(EPISTEMIC_TYPES).optional(),
    status: z.enum(MEMORY_STATUSES).optional(),
    stale: BOOLEAN_QUERY_SCHEMA.optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const LIST_MEMORY_CONFLICTS_QUERY_SCHEMA = z
  .object({
    status: z.enum(['OPEN', 'RESOLVED']).optional(),
    scopeRef: z.string().trim().min(1).optional(),
    factKey: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const PROPOSE_MEMORY_BODY_SCHEMA = z
  .object({
    memoryId: z.string().uuid().optional(),
    orgId: z.string().uuid().nullable().optional(),
    scopeRef: z.string().trim().min(1),
    factKey: z.string().trim().min(1).nullable().optional(),
    purpose: z.string().trim().min(1),
    rightsRef: z.string().trim().min(1).default('internal'),
    kind: z.enum(MEMORY_KINDS),
    epistemicType: z.enum(EPISTEMIC_TYPES),
    title: z.string().trim().min(1),
    contentText: z.string().trim().min(1),
    contentRef: z.string().trim().min(1).nullable().optional(),
    sourceRef: z.string().trim().min(1),
    evidenceRefs: z.array(z.string().trim().min(1)).optional(),
    validFromIso: z.string().trim().min(1).optional(),
    validUntilIso: z.string().trim().min(1).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const VERIFY_MEMORY_BODY_SCHEMA = z
  .object({
    version: z.number().int().positive().optional(),
    verdict: z.enum(EVALUATION_VERDICTS),
    evidenceRefs: z.array(z.string().trim().min(1)).optional(),
    notes: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const PROMOTE_MEMORY_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RESOLVE_CONFLICT_BODY_SCHEMA = z
  .object({
    winningMemoryId: z.string().uuid().nullable().optional(),
    resolutionNote: z.string().trim().min(1).optional(),
    supersedeLosing: z.boolean().optional(),
    losingStatus: z.enum(['ARCHIVED', 'INVALIDATED']).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const ADD_LINEAGE_BODY_SCHEMA = z
  .object({
    sourceRef: z.string().trim().min(1),
    targetRef: z.string().trim().min(1),
    relation: z.enum(LINEAGE_RELATIONS),
    metadata: z.record(z.unknown()).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const REVOKE_MEMORY_BODY_SCHEMA = z
  .object({
    memoryId: z.string().uuid().optional(),
    sourceRef: z.string().trim().min(1).optional(),
    reason: z.string().trim().min(1),
    maxLineageNodes: z.number().int().positive().max(4096).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const QUERY_BITEMPORAL_BODY_SCHEMA = z
  .object({
    asKnownAtIso: z.string().trim().min(1).optional(),
    effectiveAtIso: z.string().trim().min(1).optional(),
    scopeRef: z.string().trim().min(1).optional(),
    factKey: z.string().trim().min(1).optional(),
    purpose: z.string().trim().min(1).optional(),
    rightsRef: z.string().trim().min(1).optional(),
    kind: z.enum(MEMORY_KINDS).optional(),
    includeOpenConflicts: z.boolean().optional(),
    limit: z.number().int().positive().max(1000).optional(),
  })
  .strict();

const QUERY_HYBRID_RAG_BODY_SCHEMA = z
  .object({
    queryText: z.string().trim().min(1),
    asKnownAtIso: z.string().trim().min(1).optional(),
    effectiveAtIso: z.string().trim().min(1).optional(),
    scopeRef: z.string().trim().min(1).optional(),
    factKey: z.string().trim().min(1).optional(),
    purpose: z.string().trim().min(1).optional(),
    rightsRef: z.string().trim().min(1).optional(),
    kind: z.enum(MEMORY_KINDS).optional(),
    limit: z.number().int().positive().max(100).optional(),
    candidateLimit: z.number().int().positive().max(200).optional(),
    rrfK: z.number().int().positive().optional(),
  })
  .strict();

const LIST_CAPABILITIES_QUERY_SCHEMA = z
  .object({
    kind: z.enum(CAPABILITY_KINDS).optional(),
    enabledOnly: BOOLEAN_QUERY_SCHEMA.optional(),
    includeQuarantined: BOOLEAN_QUERY_SCHEMA.optional(),
    slugPrefix: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const CAPABILITY_SCOPE_CEILING_SCHEMA = z
  .object({
    allowedPermissions: z.array(z.string().trim().min(1)).optional(),
    allowedScopes: z.array(z.string().trim().min(1)).optional(),
    maxCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    networkMode: z.enum(['none', 'restricted']).optional(),
  })
  .strict();

const CAPABILITY_COMPOSITION_SCHEMA = z
  .object({
    nodes: z.array(
      z
        .object({
          id: z.string().trim().min(1),
          kind: z.enum(CAPABILITY_KINDS),
          inputType: z.string().trim().min(1),
          outputType: z.string().trim().min(1),
          worstCaseCostMicroUsd: MICRO_USD_INPUT_SCHEMA,
        })
        .strict(),
    ),
    edges: z.array(
      z
        .object({
          fromNodeId: z.string().trim().min(1),
          toNodeId: z.string().trim().min(1),
        })
        .strict(),
    ),
    budgetCeilingMicroUsd: MICRO_USD_INPUT_SCHEMA,
  })
  .strict();

const REGISTER_CAPABILITY_VERSION_BODY_SCHEMA = z
  .object({
    slug: z.string().trim().min(1),
    kind: z.enum(CAPABILITY_KINDS),
    ownerOrgId: z.string().uuid().nullable().optional(),
    description: z.string().optional(),
    contentHash: SHA256_HEX_SCHEMA,
    artifactRef: z.string().trim().min(1).nullable().optional(),
    spec: z.record(z.unknown()).optional(),
    scopeCeiling: CAPABILITY_SCOPE_CEILING_SCHEMA.optional(),
    upperScopeCeiling: CAPABILITY_SCOPE_CEILING_SCHEMA.optional(),
    dependencies: z.array(z.string().uuid()).optional(),
    sourceMemoryRefs: z.array(z.string().trim().min(1)).optional(),
    worstCaseCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    composition: CAPABILITY_COMPOSITION_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECORD_EVALUATION_BODY_SCHEMA = z
  .object({
    datasetRef: z.string().trim().min(1),
    datasetHash: SHA256_HEX_SCHEMA,
    rubricHash: SHA256_HEX_SCHEMA,
    verdict: z.enum(EVALUATION_VERDICTS),
    evidenceRef: z.string().trim().min(1).nullable().optional(),
    report: z.record(z.unknown()).optional(),
    profileMetrics: z
      .object({
        sampleSize: z.number().int().nonnegative(),
        observedPasses: z.number().int().nonnegative(),
        unknownCount: z.number().int().nonnegative(),
        p95LatencyMs: z.number().int().nonnegative().optional(),
        avgCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
      })
      .strict()
      .optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TRANSITION_CAPABILITY_BODY_SCHEMA = z
  .object({
    targetStatus: z.enum(CAPABILITY_VERSION_STATUSES),
    reason: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const PUBLISH_CAPABILITY_BODY_SCHEMA = z
  .object({
    capabilityVersionId: z.string().uuid(),
    targetStatus: z.enum(['CANARY', 'ACTIVE']).optional(),
    expectedHeadCasVersion: z.number().int().positive().optional(),
    budgetCeilingMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    reason: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const QUARANTINE_CAPABILITY_BODY_SCHEMA = z
  .object({
    versionId: z.string().uuid().optional(),
    action: z.enum(['QUARANTINE', 'REVOKE']).default('QUARANTINE'),
    reason: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RESOLVE_CAPABILITY_QUERY_SCHEMA = z
  .object({
    slug: z.string().trim().min(1).optional(),
    pinnedVersionId: z.string().uuid().optional(),
    requireDispatchable: BOOLEAN_QUERY_SCHEMA.optional(),
  })
  .strict();

const DETECT_FRICTION_BODY_SCHEMA = z
  .object({
    orgId: z.string().uuid().optional(),
    scopeRef: z.string().trim().min(1).optional(),
    purpose: z.string().trim().min(1).optional(),
    minOccurrences: z.number().int().positive().optional(),
    minAvgCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict();

const LIST_PROPOSALS_QUERY_SCHEMA = z
  .object({
    status: z.enum(CHANGE_PROPOSAL_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const PROPOSE_CHANGE_BODY_SCHEMA = z
  .object({
    title: z.string().trim().min(1),
    targetCapabilitySlug: z.string().trim().min(1),
    baselineHash: SHA256_HEX_SCHEMA.optional(),
    touchedPaths: z.array(z.string()),
    diffText: z.string().optional(),
    lineageTargetRefs: z.array(z.string()).optional(),
    agentSelfReportedDomains: z.array(z.string()).optional(),
    trafficCapBps: z.number().int().min(0).max(10_000).optional(),
    costCapMicroUsd: MICRO_USD_INPUT_SCHEMA,
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RUN_RD_TASK_BODY_SCHEMA = z
  .object({
    rdClientRequestKey: z.string().trim().min(1),
    capabilityKind: z.enum(CAPABILITY_KINDS).optional(),
    workspacePath: z.string().trim().min(1).optional(),
    prompt: z.string().optional(),
    command: z
      .array(z.string())
      .min(1)
      .max(16)
      .refine(
        (cmd) => cmd[0] !== undefined && ALLOWED_RD_EXECUTABLES.has(cmd[0]),
        'command[0] must be one of python3, python, node, sh',
      )
      .optional(),
    inputFiles: RD_INPUT_FILES_SCHEMA.optional(),
    outputFilePaths: z.array(z.string()).optional(),
    entryScriptPath: z.string().trim().min(1).optional(),
    toolName: z.string().trim().min(1).optional(),
    agentSelfReportedDomains: z.array(z.string()).optional(),
    rdCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    worstCaseCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    env: SAFE_STRING_RECORD_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const VERIFY_CHANGE_CANDIDATE_BODY_SCHEMA = z
  .object({
    datasetId: z.literal('HOLDOUT_NEWS_BATCH_V1').optional(),
    rubricHash: SHA256_HEX_SCHEMA.optional(),
    evalCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const DECIDE_PROPOSAL_BODY_SCHEMA = z
  .object({
    decision: z.enum(CHANGE_DECISIONS),
    currentBaselineHash: SHA256_HEX_SCHEMA.optional(),
    evaluationId: z.string().uuid().optional(),
    diffText: z.string().optional(),
    toolName: z.string().trim().min(1).optional(),
    revokeAction: z.enum(['QUARANTINE', 'REVOKE']).optional(),
    reason: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECORD_EXECUTION_EXPERIENCE_BODY_SCHEMA = z
  .object({
    orgId: z.string().uuid().nullable().optional(),
    taskId: z.string().uuid().nullable().optional(),
    capabilityId: z.string().uuid().nullable().optional(),
    capabilityVersionId: z.string().uuid().nullable().optional(),
    manifestId: z.string().uuid().nullable().optional(),
    scopeRef: z.string().trim().min(1),
    purpose: z.string().trim().min(1),
    rightsRef: z.string().trim().min(1).default('internal'),
    outcomeKind: z.enum(['SUCCESS', 'FAILURE']),
    summaryText: z.string().trim().min(1),
    sanitizedPayload: z.record(z.unknown()).optional(),
    costMicroUsd: MICRO_USD_INPUT_SCHEMA,
    durationMs: z.number().int().nonnegative(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const QUERY_EXECUTION_RAG_BODY_SCHEMA = z
  .object({
    queryText: z.string().trim().min(1),
    scopeRef: z.string().trim().min(1).optional(),
    purpose: z.string().trim().min(1).optional(),
    rightsRef: z.string().trim().min(1).optional(),
    outcomeKind: z.enum(['SUCCESS', 'FAILURE']).optional(),
    capabilityId: z.string().uuid().optional(),
    limit: z.number().int().positive().max(100).optional(),
    candidateLimit: z.number().int().positive().max(200).optional(),
    rrfK: z.number().int().positive().optional(),
  })
  .strict();

const LIST_EXPERIMENTS_QUERY_SCHEMA = z
  .object({
    status: z.enum(EXPERIMENT_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const CREATE_EXPERIMENT_BODY_SCHEMA = z
  .object({
    name: z.string().trim().min(1),
    protocolHash: SHA256_HEX_SCHEMA,
    datasetRef: z.string().trim().min(1),
    holdoutHash: SHA256_HEX_SCHEMA,
    rubricHash: SHA256_HEX_SCHEMA,
    maxAllowedRegressionBps: z.number().int().min(0).max(10_000).optional(),
    amortizationRuns: z.number().int().positive().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const REGISTER_VARIANT_BODY_SCHEMA = z
  .object({
    armCode: z.string().trim().min(1),
    role: z.enum(['BASELINE', 'VARIANT']),
    namespaceKey: z.string().trim().min(1),
    capabilityId: z.string().uuid().nullable().optional(),
    capabilityVersionId: z.string().uuid().nullable().optional(),
    rdCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    maintenanceCostMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const ASSIGN_SAMPLES_BODY_SCHEMA = z
  .object({
    sampleKeys: z.array(z.string().trim().min(1)).min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const EXECUTE_ASSIGNMENT_PARAMS_SCHEMA = z
  .object({
    experimentId: z.string().uuid(),
    assignmentId: z.string().uuid(),
  })
  .strict();

const EXECUTE_ASSIGNMENT_BODY_SCHEMA = z
  .object({
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECORD_OUTCOME_BODY_SCHEMA = z
  .object({
    variantId: z.string().uuid(),
    assignmentId: z.string().uuid(),
    executionId: z.string().uuid(),
    namespaceKey: z.string().trim().min(1),
    verdict: z.enum(EVALUATION_VERDICTS),
    outputSha256: SHA256_HEX_SCHEMA.nullable().optional(),
    directInferenceMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    embeddingMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    toolSandboxMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    retryFailureMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    verificationMicroUsd: MICRO_USD_INPUT_SCHEMA.optional(),
    durationMs: z.number().int().nonnegative().optional(),
    humanMinutes: z.number().int().nonnegative().optional(),
    evidenceRef: z.string().trim().min(1).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const COMPLETE_EXPERIMENT_BODY_SCHEMA = z
  .object({
    targetStatus: z.enum(['COMPLETED', 'ABORTED']).optional(),
    reason: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

function mapScopeCeiling(
  raw: z.output<typeof CAPABILITY_SCOPE_CEILING_SCHEMA> | undefined,
): CapabilityScopeCeiling | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return {
    ...(raw.allowedPermissions !== undefined ? { allowedPermissions: raw.allowedPermissions } : {}),
    ...(raw.allowedScopes !== undefined ? { allowedScopes: raw.allowedScopes } : {}),
    ...(raw.maxCostMicroUsd !== undefined ? { maxCostMicroUsd: raw.maxCostMicroUsd } : {}),
    ...(raw.networkMode !== undefined ? { networkMode: raw.networkMode } : {}),
  };
}

/**
 * Registers all Phase 3 M3 HTTP endpoints (`/api/memory/*`, `/api/capabilities/*`,
 * `/api/evolution/*`, `/api/execution-rag/*`, `/api/experiments/*`) backed strictly
 * by `@opc/evolution` services with zero duplicated SQL.
 */
export function registerEvolutionRoutes(
  app: FastifyInstance,
  options: RegisterEvolutionRoutesOptions,
): void {
  const {
    pool,
    bus,
    mcpGateway,
    sandboxRunner,
    codingRuntime,
    artifactStore,
    experimentArmRunner,
    experimentOutputEvaluator,
  } = options;
  const embeddingProvider: EmbeddingProviderPort | null =
    options.embeddingProvider === null
      ? null
      : (options.embeddingProvider ?? new DeterministicEmbeddingProvider());
  const requireEmbeddingProvider = (): EmbeddingProviderPort => {
    if (embeddingProvider === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Embedding provider is explicitly disabled (OPC_EMBEDDING_PROVIDER=none)',
      );
    }
    return embeddingProvider;
  };

  // --- Memory & Bi-Temporal Hybrid RAG ---

  app.get('/api/memory', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_MEMORIES_QUERY_SCHEMA, request.query, 'memories query');

    const execResult = await listMemories(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.scopeRef !== undefined ? { scopeRef: query.scopeRef } : {}),
      ...(query.factKey !== undefined ? { factKey: query.factKey } : {}),
      ...(query.purpose !== undefined ? { purpose: query.purpose } : {}),
      ...(query.rightsRef !== undefined ? { rightsRef: query.rightsRef } : {}),
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.epistemicType !== undefined ? { epistemicType: query.epistemicType } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.stale !== undefined ? { stale: parseBooleanQuery(query.stale) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ memories: execResult.result }));
  });

  app.get('/api/memory/conflicts', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_MEMORY_CONFLICTS_QUERY_SCHEMA,
      request.query,
      'memory conflicts query',
    );

    const execResult = await listMemoryConflicts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.scopeRef !== undefined ? { scopeRef: query.scopeRef } : {}),
      ...(query.factKey !== undefined ? { factKey: query.factKey } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ conflicts: execResult.result }));
  });

  app.post('/api/memory/propose', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(PROPOSE_MEMORY_BODY_SCHEMA, request.body, 'propose memory body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await proposeMemory(bus, requireEmbeddingProvider(), {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.memoryId !== undefined ? { memoryId: memoryId(body.memoryId) } : {}),
      ...(body.orgId !== undefined
        ? { orgId: body.orgId !== null ? orgId(body.orgId) : null }
        : {}),
      scopeRef: body.scopeRef,
      ...(body.factKey !== undefined ? { factKey: body.factKey } : {}),
      purpose: body.purpose,
      rightsRef: body.rightsRef,
      kind: body.kind,
      epistemicType: body.epistemicType,
      title: body.title,
      contentText: body.contentText,
      ...(body.contentRef !== undefined ? { contentRef: body.contentRef } : {}),
      sourceRef: body.sourceRef,
      ...(body.evidenceRefs !== undefined ? { evidenceRefs: body.evidenceRefs } : {}),
      ...(body.validFromIso !== undefined ? { validFromIso: body.validFromIso } : {}),
      ...(body.validUntilIso !== undefined ? { validUntilIso: body.validUntilIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/memory/:memoryId/verify', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MEMORY_ID_PARAM_SCHEMA, request.params, 'memoryId param');
    const body = parseWithZod(VERIFY_MEMORY_BODY_SCHEMA, request.body, 'verify memory body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await verifyMemory(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      memoryId: memoryId(params.memoryId),
      ...(body.version !== undefined ? { version: body.version } : {}),
      verdict: body.verdict,
      ...(body.evidenceRefs !== undefined ? { evidenceRefs: body.evidenceRefs } : {}),
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/memory/:memoryId/promote', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MEMORY_ID_PARAM_SCHEMA, request.params, 'memoryId param');
    const body = parseWithZod(
      PROMOTE_MEMORY_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'promote memory body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await promoteMemory(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      memoryId: memoryId(params.memoryId),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/memory/conflicts/:conflictId/resolve', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(CONFLICT_ID_PARAM_SCHEMA, request.params, 'conflictId param');
    const body = parseWithZod(
      RESOLVE_CONFLICT_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'resolve memory conflict body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await resolveMemoryConflict(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      conflictId: memoryConflictId(params.conflictId),
      ...(body.winningMemoryId !== undefined
        ? {
            winningMemoryId:
              body.winningMemoryId !== null ? memoryId(body.winningMemoryId) : null,
          }
        : {}),
      ...(body.resolutionNote !== undefined ? { resolutionNote: body.resolutionNote } : {}),
      ...(body.supersedeLosing !== undefined ? { supersedeLosing: body.supersedeLosing } : {}),
      ...(body.losingStatus !== undefined ? { losingStatus: body.losingStatus } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/memory/lineage', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(ADD_LINEAGE_BODY_SCHEMA, request.body, 'add lineage edge body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await addLineageEdge(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      sourceRef: body.sourceRef,
      targetRef: body.targetRef,
      relation: body.relation,
      ...(body.metadata !== undefined ? { metadata: body.metadata } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/memory/revoke', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(REVOKE_MEMORY_BODY_SCHEMA, request.body, 'revoke memory body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await revokeMemoryOrSource(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.memoryId !== undefined ? { memoryId: memoryId(body.memoryId) } : {}),
      ...(body.sourceRef !== undefined ? { sourceRef: body.sourceRef } : {}),
      reason: body.reason,
      ...(body.maxLineageNodes !== undefined ? { maxLineageNodes: body.maxLineageNodes } : {}),
      ...(mcpGateway !== undefined
        ? {
            onDisabled: (disabledToolNames: readonly string[]) => {
              unbindCompanyCapabilityTools(
                mcpGateway,
                auth.companyId,
                undefined,
                disabledToolNames,
              );
            },
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/memory/query', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      QUERY_BITEMPORAL_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'bi-temporal memory query body',
    );

    const execResult = await queryBiTemporalMemory(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(body.asKnownAtIso !== undefined ? { asKnownAtIso: body.asKnownAtIso } : {}),
      ...(body.effectiveAtIso !== undefined ? { effectiveAtIso: body.effectiveAtIso } : {}),
      ...(body.scopeRef !== undefined ? { scopeRef: body.scopeRef } : {}),
      ...(body.factKey !== undefined ? { factKey: body.factKey } : {}),
      ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
      ...(body.rightsRef !== undefined ? { rightsRef: body.rightsRef } : {}),
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
      ...(body.includeOpenConflicts !== undefined
        ? { includeOpenConflicts: body.includeOpenConflicts }
        : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/memory/rag', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(QUERY_HYBRID_RAG_BODY_SCHEMA, request.body, 'hybrid rag query body');

    const execResult = await queryHybridRag(bus, requireEmbeddingProvider(), {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      queryText: body.queryText,
      ...(body.asKnownAtIso !== undefined ? { asKnownAtIso: body.asKnownAtIso } : {}),
      ...(body.effectiveAtIso !== undefined ? { effectiveAtIso: body.effectiveAtIso } : {}),
      ...(body.scopeRef !== undefined ? { scopeRef: body.scopeRef } : {}),
      ...(body.factKey !== undefined ? { factKey: body.factKey } : {}),
      ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
      ...(body.rightsRef !== undefined ? { rightsRef: body.rightsRef } : {}),
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.candidateLimit !== undefined ? { candidateLimit: body.candidateLimit } : {}),
      ...(body.rrfK !== undefined ? { rrfK: body.rrfK } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  // --- Unified 8-Kind Capability Registry ---

  app.get('/api/capabilities', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_CAPABILITIES_QUERY_SCHEMA, request.query, 'capabilities query');

    const execResult = await listCapabilities(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.enabledOnly !== undefined
        ? { enabledOnly: parseBooleanQuery(query.enabledOnly) }
        : {}),
      ...(query.includeQuarantined !== undefined
        ? { includeQuarantined: parseBooleanQuery(query.includeQuarantined) }
        : {}),
      ...(query.slugPrefix !== undefined ? { slugPrefix: query.slugPrefix } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ capabilities: execResult.result }));
  });

  app.post('/api/capabilities/versions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_CAPABILITY_VERSION_BODY_SCHEMA,
      request.body,
      'register capability version body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const localCeiling = mapScopeCeiling(body.scopeCeiling);
    const upperCeiling = mapScopeCeiling(body.upperScopeCeiling);

    const execResult = await registerCapabilityVersion(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      slug: body.slug,
      kind: body.kind,
      ...(body.ownerOrgId !== undefined
        ? { ownerOrgId: body.ownerOrgId !== null ? orgId(body.ownerOrgId) : null }
        : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      contentHash: body.contentHash,
      ...(body.artifactRef !== undefined ? { artifactRef: body.artifactRef } : {}),
      ...(body.spec !== undefined ? { spec: body.spec } : {}),
      ...(localCeiling !== undefined ? { scopeCeiling: localCeiling } : {}),
      ...(upperCeiling !== undefined ? { upperScopeCeiling: upperCeiling } : {}),
      ...(body.dependencies !== undefined
        ? { dependencies: body.dependencies.map((id) => capabilityId(id)) }
        : {}),
      ...(body.sourceMemoryRefs !== undefined ? { sourceMemoryRefs: body.sourceMemoryRefs } : {}),
      ...(body.worstCaseCostMicroUsd !== undefined
        ? { worstCaseCostMicroUsd: body.worstCaseCostMicroUsd }
        : {}),
      ...(body.composition !== undefined
        ? {
            composition: {
              nodes: body.composition.nodes,
              edges: body.composition.edges,
              budgetCeilingMicroUsd: body.composition.budgetCeilingMicroUsd,
            },
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/capabilities/versions/:versionId/evaluate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(VERSION_ID_PARAM_SCHEMA, request.params, 'versionId param');
    const body = parseWithZod(
      RECORD_EVALUATION_BODY_SCHEMA,
      request.body,
      'record capability evaluation body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordCapabilityEvaluation(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      capabilityVersionId: params.versionId,
      datasetRef: body.datasetRef,
      datasetHash: body.datasetHash,
      rubricHash: body.rubricHash,
      verdict: body.verdict,
      ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
      ...(body.report !== undefined ? { report: body.report } : {}),
      ...(body.profileMetrics !== undefined
        ? {
            profileMetrics: {
              sampleSize: body.profileMetrics.sampleSize,
              observedPasses: body.profileMetrics.observedPasses,
              unknownCount: body.profileMetrics.unknownCount,
              ...(body.profileMetrics.p95LatencyMs !== undefined
                ? { p95LatencyMs: body.profileMetrics.p95LatencyMs }
                : {}),
              ...(body.profileMetrics.avgCostMicroUsd !== undefined
                ? { avgCostMicroUsd: body.profileMetrics.avgCostMicroUsd }
                : {}),
            },
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/capabilities/versions/:versionId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(VERSION_ID_PARAM_SCHEMA, request.params, 'versionId param');
    const body = parseWithZod(
      TRANSITION_CAPABILITY_BODY_SCHEMA,
      request.body,
      'transition capability version body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionCapabilityVersion(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      capabilityVersionId: params.versionId,
      targetStatus: body.targetStatus,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    if (!execResult.replayed && mcpGateway !== undefined) {
      const { capability, version, head } = execResult.result;
      if (artifactStore !== undefined && sandboxRunner !== undefined) {
        try {
          await reconcileCapabilityHeadToGateway({
            pool,
            companyId: auth.companyId,
            capabilityId: capability.capabilityId,
            mcpGateway,
            artifactStore,
            sandboxRunner,
          });
        } catch (err: unknown) {
          request.log.warn({ err }, 'Post-transition tool capability sync to MCP gateway failed');
        }
      } else if (
        !head.enabled ||
        head.quarantined ||
        (head.activeVersionId === version.versionId &&
          version.status !== 'ACTIVE' &&
          version.status !== 'CANARY')
      ) {
        unbindCompanyCapabilityTools(mcpGateway, auth.companyId, capability.capabilityId);
      }
    }

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/capabilities/:capabilityId/publish', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(CAPABILITY_ID_PARAM_SCHEMA, request.params, 'capabilityId param');
    const body = parseWithZod(
      PUBLISH_CAPABILITY_BODY_SCHEMA,
      request.body,
      'publish capability body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await publishCapability(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      capabilityId: capabilityId(params.capabilityId),
      capabilityVersionId: body.capabilityVersionId,
      ...(body.targetStatus !== undefined ? { targetStatus: body.targetStatus } : {}),
      ...(body.expectedHeadCasVersion !== undefined
        ? { expectedHeadCasVersion: body.expectedHeadCasVersion }
        : {}),
      ...(body.budgetCeilingMicroUsd !== undefined
        ? { budgetCeilingMicroUsd: body.budgetCeilingMicroUsd }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    if (!execResult.replayed && mcpGateway !== undefined) {
      const { capability, head } = execResult.result;
      if (artifactStore !== undefined && sandboxRunner !== undefined) {
        try {
          await reconcileCapabilityHeadToGateway({
            pool,
            companyId: auth.companyId,
            capabilityId: capability.capabilityId,
            mcpGateway,
            artifactStore,
            sandboxRunner,
          });
        } catch (err: unknown) {
          request.log.warn({ err }, 'Post-publish tool capability sync to MCP gateway failed');
        }
      } else if (!head.enabled || head.quarantined) {
        unbindCompanyCapabilityTools(mcpGateway, auth.companyId, capability.capabilityId);
      }
    }

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/capabilities/:capabilityId/quarantine', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(CAPABILITY_ID_PARAM_SCHEMA, request.params, 'capabilityId param');
    const body = parseWithZod(
      QUARANTINE_CAPABILITY_BODY_SCHEMA,
      request.body,
      'quarantine capability body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await quarantineOrRevokeCapability(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      capabilityId: capabilityId(params.capabilityId),
      ...(body.versionId !== undefined ? { versionId: body.versionId } : {}),
      action: body.action,
      reason: body.reason,
      ...(mcpGateway !== undefined
        ? {
            onDisabled: () => {
              unbindCompanyCapabilityTools(
                mcpGateway,
                auth.companyId,
                capabilityId(params.capabilityId),
              );
            },
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/capabilities/:capabilityId/resolve', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(CAPABILITY_ID_PARAM_SCHEMA, request.params, 'capabilityId param');
    const query = parseWithZod(
      RESOLVE_CAPABILITY_QUERY_SCHEMA,
      request.query,
      'resolve capability query',
    );

    const execResult = await resolvePinnedCapability(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      capabilityId: capabilityId(params.capabilityId),
      ...(query.slug !== undefined ? { slug: query.slug } : {}),
      ...(query.pinnedVersionId !== undefined ? { pinnedVersionId: query.pinnedVersionId } : {}),
      ...(query.requireDispatchable !== undefined
        ? { requireDispatchable: parseBooleanQuery(query.requireDispatchable) }
        : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  // --- Autonomous R&D & Trusted Evolution Firewall ---

  app.post('/api/evolution/friction', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      DETECT_FRICTION_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'detect friction body',
    );

    const execResult = await detectRepetitionFriction(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(body.orgId !== undefined ? { orgId: orgId(body.orgId) } : {}),
      ...(body.scopeRef !== undefined ? { scopeRef: body.scopeRef } : {}),
      ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
      ...(body.minOccurrences !== undefined ? { minOccurrences: body.minOccurrences } : {}),
      ...(body.minAvgCostMicroUsd !== undefined
        ? { minAvgCostMicroUsd: body.minAvgCostMicroUsd }
        : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.get('/api/evolution/proposals', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_PROPOSALS_QUERY_SCHEMA, request.query, 'proposals query');

    const execResult = await listChangeProposals(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ proposals: execResult.result }));
  });

  app.get('/api/evolution/proposals/:proposalId', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');

    const execResult = await getChangeProposal(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      proposalId: changeProposalId(params.proposalId),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/evolution/proposals', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(PROPOSE_CHANGE_BODY_SCHEMA, request.body, 'propose change body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await proposeChange(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      title: body.title,
      targetCapabilitySlug: body.targetCapabilitySlug,
      ...(body.baselineHash !== undefined ? { baselineHash: body.baselineHash } : {}),
      touchedPaths: body.touchedPaths,
      ...(body.diffText !== undefined ? { diffText: body.diffText } : {}),
      ...(body.lineageTargetRefs !== undefined
        ? { lineageTargetRefs: body.lineageTargetRefs }
        : {}),
      ...(body.agentSelfReportedDomains !== undefined
        ? { agentSelfReportedDomains: body.agentSelfReportedDomains }
        : {}),
      ...(body.trafficCapBps !== undefined ? { trafficCapBps: body.trafficCapBps } : {}),
      costCapMicroUsd: body.costCapMicroUsd,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/evolution/proposals/:proposalId/rd', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(RUN_RD_TASK_BODY_SCHEMA, request.body, 'run sandboxed rd task body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (codingRuntime === undefined || artifactStore === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandboxed R&D/verification runtime dependencies are not configured on this server',
      );
    }

    const execResult = await runSandboxedRdTask(
      bus,
      { codingRuntime, artifactStore },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: changeProposalId(params.proposalId),
        rdClientRequestKey: body.rdClientRequestKey,
        ...(body.capabilityKind !== undefined ? { capabilityKind: body.capabilityKind } : {}),
        ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
        ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
        ...(body.command !== undefined ? { command: body.command } : {}),
        ...(body.inputFiles !== undefined ? { inputFiles: body.inputFiles } : {}),
        ...(body.outputFilePaths !== undefined ? { outputFilePaths: body.outputFilePaths } : {}),
        ...(body.entryScriptPath !== undefined ? { entryScriptPath: body.entryScriptPath } : {}),
        ...(body.toolName !== undefined ? { toolName: body.toolName } : {}),
        ...(body.agentSelfReportedDomains !== undefined
          ? { agentSelfReportedDomains: body.agentSelfReportedDomains }
          : {}),
        ...(body.rdCostMicroUsd !== undefined ? { rdCostMicroUsd: body.rdCostMicroUsd } : {}),
        ...(body.worstCaseCostMicroUsd !== undefined
          ? { worstCaseCostMicroUsd: body.worstCaseCostMicroUsd }
          : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
      },
    );

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/evolution/proposals/:proposalId/verify', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(
      VERIFY_CHANGE_CANDIDATE_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'verify change candidate body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (sandboxRunner === undefined || artifactStore === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Sandboxed R&D/verification runtime dependencies are not configured on this server',
      );
    }

    const execResult = await verifyChangeCandidate(
      bus,
      { sandboxRunner, artifactStore },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: changeProposalId(params.proposalId),
        ...(body.datasetId !== undefined ? { datasetId: body.datasetId } : {}),
        ...(body.rubricHash !== undefined ? { rubricHash: body.rubricHash } : {}),
        ...(body.evalCostMicroUsd !== undefined ? { evalCostMicroUsd: body.evalCostMicroUsd } : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      },
    );

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/evolution/proposals/:proposalId/decide', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(
      DECIDE_PROPOSAL_BODY_SCHEMA,
      request.body,
      'decide change proposal body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await decideChangeProposal(
      bus,
      {
        pool,
        ...(mcpGateway !== undefined ? { mcpGateway } : {}),
        ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
        ...(artifactStore !== undefined ? { artifactStore } : {}),
      },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: changeProposalId(params.proposalId),
        decision: body.decision,
        ...(body.currentBaselineHash !== undefined
          ? { currentBaselineHash: body.currentBaselineHash }
          : {}),
        ...(body.evaluationId !== undefined ? { evaluationId: evaluationId(body.evaluationId) } : {}),
        ...(body.diffText !== undefined ? { diffText: body.diffText } : {}),
        ...(body.toolName !== undefined ? { toolName: body.toolName } : {}),
        ...(body.revokeAction !== undefined ? { revokeAction: body.revokeAction } : {}),
        reason: body.reason,
      },
    );

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- Execution RAG & Controlled A/B/C Experiments ---

  app.post('/api/execution-rag/experiences', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RECORD_EXECUTION_EXPERIENCE_BODY_SCHEMA,
      request.body,
      'record execution experience body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordExecutionExperience(bus, requireEmbeddingProvider(), {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.orgId !== undefined
        ? { orgId: body.orgId !== null ? orgId(body.orgId) : null }
        : {}),
      ...(body.taskId !== undefined
        ? { taskId: body.taskId !== null ? taskId(body.taskId) : null }
        : {}),
      ...(body.capabilityId !== undefined
        ? { capabilityId: body.capabilityId !== null ? capabilityId(body.capabilityId) : null }
        : {}),
      ...(body.capabilityVersionId !== undefined
        ? { capabilityVersionId: body.capabilityVersionId }
        : {}),
      ...(body.manifestId !== undefined
        ? { manifestId: body.manifestId !== null ? manifestId(body.manifestId) : null }
        : {}),
      scopeRef: body.scopeRef,
      purpose: body.purpose,
      rightsRef: body.rightsRef,
      outcomeKind: body.outcomeKind,
      summaryText: body.summaryText,
      ...(body.sanitizedPayload !== undefined ? { sanitizedPayload: body.sanitizedPayload } : {}),
      costMicroUsd: body.costMicroUsd,
      durationMs: body.durationMs,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/execution-rag/query', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      QUERY_EXECUTION_RAG_BODY_SCHEMA,
      request.body,
      'execution rag query body',
    );

    const execResult = await retrieveExecutionExperiences(bus, requireEmbeddingProvider(), {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      queryText: body.queryText,
      ...(body.scopeRef !== undefined ? { scopeRef: body.scopeRef } : {}),
      ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
      ...(body.rightsRef !== undefined ? { rightsRef: body.rightsRef } : {}),
      ...(body.outcomeKind !== undefined ? { outcomeKind: body.outcomeKind } : {}),
      ...(body.capabilityId !== undefined ? { capabilityId: capabilityId(body.capabilityId) } : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.candidateLimit !== undefined ? { candidateLimit: body.candidateLimit } : {}),
      ...(body.rrfK !== undefined ? { rrfK: body.rrfK } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.get('/api/experiments', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_EXPERIMENTS_QUERY_SCHEMA, request.query, 'experiments query');

    const execResult = await listExperiments(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ experiments: execResult.result }));
  });

  app.get('/api/experiments/:experimentId', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');

    const execResult = await getExperiment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      experimentId: experimentId(params.experimentId),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/experiments', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(CREATE_EXPERIMENT_BODY_SCHEMA, request.body, 'create experiment body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createExperiment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      name: body.name,
      protocolHash: body.protocolHash,
      datasetRef: body.datasetRef,
      holdoutHash: body.holdoutHash,
      rubricHash: body.rubricHash,
      ...(body.maxAllowedRegressionBps !== undefined
        ? { maxAllowedRegressionBps: body.maxAllowedRegressionBps }
        : {}),
      ...(body.amortizationRuns !== undefined ? { amortizationRuns: body.amortizationRuns } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/experiments/:experimentId/variants', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');
    const body = parseWithZod(
      REGISTER_VARIANT_BODY_SCHEMA,
      request.body,
      'register experiment variant body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerExperimentVariant(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      experimentId: experimentId(params.experimentId),
      armCode: body.armCode,
      role: body.role,
      namespaceKey: body.namespaceKey,
      ...(body.capabilityId !== undefined
        ? { capabilityId: body.capabilityId !== null ? capabilityId(body.capabilityId) : null }
        : {}),
      ...(body.capabilityVersionId !== undefined
        ? { capabilityVersionId: body.capabilityVersionId }
        : {}),
      ...(body.rdCostMicroUsd !== undefined ? { rdCostMicroUsd: body.rdCostMicroUsd } : {}),
      ...(body.maintenanceCostMicroUsd !== undefined
        ? { maintenanceCostMicroUsd: body.maintenanceCostMicroUsd }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/experiments/:experimentId/assign', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');
    const body = parseWithZod(
      ASSIGN_SAMPLES_BODY_SCHEMA,
      request.body,
      'assign experiment samples body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await assignExperimentSamples(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      experimentId: experimentId(params.experimentId),
      sampleKeys: body.sampleKeys,
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/experiments/:experimentId/assignments/:assignmentId/execute', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(
      EXECUTE_ASSIGNMENT_PARAMS_SCHEMA,
      request.params,
      'execute experiment assignment params',
    );
    const body = parseWithZod(
      EXECUTE_ASSIGNMENT_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'execute experiment assignment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await executeExperimentAssignment(
      bus,
      {
        ...(experimentArmRunner !== undefined ? { armRunner: experimentArmRunner } : {}),
        ...(experimentOutputEvaluator !== undefined
          ? { outputEvaluator: experimentOutputEvaluator }
          : {}),
        ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
        ...(artifactStore !== undefined ? { artifactStore } : {}),
      },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        experimentId: experimentId(params.experimentId),
        assignmentId: params.assignmentId,
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      },
    );

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/experiments/:experimentId/outcomes', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');
    const body = parseWithZod(
      RECORD_OUTCOME_BODY_SCHEMA,
      request.body,
      'record experiment outcome body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordExperimentOutcome(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      experimentId: experimentId(params.experimentId),
      variantId: variantId(body.variantId),
      assignmentId: body.assignmentId,
      executionId: body.executionId,
      namespaceKey: body.namespaceKey,
      verdict: body.verdict,
      ...(body.outputSha256 !== undefined ? { outputSha256: body.outputSha256 } : {}),
      ...(body.directInferenceMicroUsd !== undefined
        ? { directInferenceMicroUsd: body.directInferenceMicroUsd }
        : {}),
      ...(body.embeddingMicroUsd !== undefined
        ? { embeddingMicroUsd: body.embeddingMicroUsd }
        : {}),
      ...(body.toolSandboxMicroUsd !== undefined
        ? { toolSandboxMicroUsd: body.toolSandboxMicroUsd }
        : {}),
      ...(body.retryFailureMicroUsd !== undefined
        ? { retryFailureMicroUsd: body.retryFailureMicroUsd }
        : {}),
      ...(body.verificationMicroUsd !== undefined
        ? { verificationMicroUsd: body.verificationMicroUsd }
        : {}),
      ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
      ...(body.humanMinutes !== undefined ? { humanMinutes: body.humanMinutes } : {}),
      ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/experiments/:experimentId/complete', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');
    const body = parseWithZod(
      COMPLETE_EXPERIMENT_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'complete experiment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await completeExperiment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      experimentId: experimentId(params.experimentId),
      ...(body.targetStatus !== undefined ? { targetStatus: body.targetStatus } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/experiments/:experimentId/report', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(EXPERIMENT_ID_PARAM_SCHEMA, request.params, 'experimentId param');

    const execResult = await evaluateExperimentReport(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      experimentId: experimentId(params.experimentId),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });
}
