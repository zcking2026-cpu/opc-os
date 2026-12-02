import {
  CALIBRATION_ACTIONS,
  COGNITIVE_STRATEGY_STATUSES,
  COGNITIVE_TIERS,
  COMPUTE_LEASE_STATES,
  COMPUTE_NODE_STATUSES,
  COMPUTE_PLACEMENTS,
  COMPUTE_POOL_STATUSES,
  DISTILLATION_CHECKPOINT_STATUSES,
  DISTILLATION_JOB_STATUSES,
  MAX_COMPUTE_ALLOCATION_CONSUMERS,
  TRAINING_DATASET_SPLITS,
  TRAINING_DATASET_STATUSES,
  WEIGHT_POLICY_MODES,
} from '@opc/domain';
import {
  ROUTING_FEEDBACK_OUTCOMES,
  WEIGHT_POLICY_OPERATIONS,
  acquireComputeLease,
  approveAndRegisterDistilledModel,
  createDistillationJob,
  createDockerComputeTerminationVerifier,
  evaluateDistillationCheckpoint,
  executeSpeculativeBranches,
  freezeOrRollbackWeightPolicy,
  listCalibrationSnapshots,
  listCognitiveStrategies,
  listComputeLeases,
  listComputeNodes,
  listComputePools,
  listComputeTerminationEvidence,
  listDistillationCheckpoints,
  listDistillationJobs,
  listRoutingFeedbackObservations,
  listSpeculativeRuns,
  listTrainingDatasets,
  listWeightPolicies,
  markComputeLeaseUnknown,
  promoteCognitiveStrategy,
  recordComputeHeartbeat,
  recordComputeTerminationEvidence,
  recordRoutingFeedbackObservation,
  recordSpeculativeExecutionRun,
  registerCognitiveStrategy,
  registerComputeNode,
  registerComputePool,
  registerTrainingDataset,
  registerWeightPolicy,
  releaseComputeLease,
  revokeTrainingSourceAndQuarantine,
  runRoutingWeightCalibration,
  selectOptimalCognitiveStrategy,
  submitDistillationCheckpoint,
  updateComputePoolObservation,
  type CognitiveStrategyRagConfig,
  type ComputeLeaseCostConsumerInput,
  type ComputeWorkerTerminationVerifierPort,
  type SpeculativeBranchExecutionInput,
  type SpeculativeExecutionRuntimeDeps,
} from '@opc/evolution';
import type { LocalArtifactStore, SandboxRunnerPort } from '@opc/gateway';
import type { CommandBus } from '@opc/kernel';
import {
  OpcError,
  cognitiveStrategyId,
  computeLeaseId,
  computeNodeId,
  computePoolId,
  distillationCheckpointId,
  distillationJobId,
  envelopeId,
  evaluationId,
  experimentId,
  leaseId,
  microUsd,
  principalId,
  runId,
  stepId,
  taskId,
  trainingDatasetId,
  weightPolicyId,
  type PrincipalId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  BOOLEAN_QUERY_SCHEMA,
  MICRO_USD_INPUT_SCHEMA,
  SHA256_HEX_SCHEMA,
  SIGNED_BIGINT_INPUT_SCHEMA,
  normalizeEmptyBody,
  parseBooleanQuery,
  parseWithZod,
  positiveIntQuerySchema,
  resolveIdempotencyKey,
  sendCommandResult,
  serializeJsonSafe,
} from './http-utils.js';

export interface RegisterOptimizationRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly computeTerminationVerifier?: ComputeWorkerTerminationVerifierPort | undefined;
  readonly speculativeBranchEvaluator?: SpeculativeExecutionRuntimeDeps['branchOutputEvaluator'] | undefined;
  readonly speculativeCostMeter?: SpeculativeExecutionRuntimeDeps['measureBranchCost'] | undefined;
  readonly speculativeSettlerPrincipalId?: PrincipalId | undefined;
  readonly speculativeTrustedVerifierPrincipalId?: PrincipalId | undefined;
}

const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
const MIN_PG_INT32 = -2_147_483_648;
const MAX_PG_INT32 = 2_147_483_647;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const M6_UNSIGNED_MICRO_USD_SCHEMA = MICRO_USD_INPUT_SCHEMA.refine(
  (value) => value <= MAX_SIGNED_INT64,
  {
    message: 'Micro-USD amount exceeds signed 64-bit integer bounds',
  },
);

const M6_POSITIVE_MICRO_USD_SCHEMA = M6_UNSIGNED_MICRO_USD_SCHEMA.refine((value) => value > 0n, {
  message: 'Micro-USD amount must be positive',
});

const M6_SIGNED_MICRO_USD_SCHEMA = SIGNED_BIGINT_INPUT_SCHEMA.transform((value) => microUsd(value));

const POLICY_ID_PARAM_SCHEMA = z.object({ policyId: z.string().uuid() }).strict();
const STRATEGY_ID_PARAM_SCHEMA = z.object({ strategyId: z.string().uuid() }).strict();
const POOL_ID_PARAM_SCHEMA = z.object({ poolId: z.string().uuid() }).strict();
const NODE_ID_PARAM_SCHEMA = z.object({ nodeId: z.string().uuid() }).strict();
const LEASE_ID_PARAM_SCHEMA = z.object({ leaseId: z.string().uuid() }).strict();
const JOB_ID_PARAM_SCHEMA = z.object({ jobId: z.string().uuid() }).strict();
const CHECKPOINT_ID_PARAM_SCHEMA = z.object({ checkpointId: z.string().uuid() }).strict();

// --- Routing Calibration, Cognitive Strategies & Speculative Execution Schemas ---

const WEIGHT_BOUNDS_SCHEMA = z
  .object({
    minWeightBps: z.number().int().min(0).max(10_000),
    maxWeightBps: z.number().int().min(0).max(10_000),
    maxStepDeltaBps: z.number().int().min(0).max(10_000),
  })
  .strict();

const WEIGHT_MAP_SCHEMA = z
  .record(z.number().int().min(0).max(10_000))
  .superRefine((obj, ctx) => {
    const keys = Object.getOwnPropertyNames(obj);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'fixedWeights must contain at least one profile weight',
      });
    }
    for (const key of keys) {
      if (FORBIDDEN_MAP_KEYS.has(key.toLowerCase()) || key.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid weight key '${key}'`,
        });
      }
    }
  });

const REGISTER_WEIGHT_POLICY_BODY_SCHEMA = z
  .object({
    scope: z.string().trim().min(1),
    mode: z.enum(WEIGHT_POLICY_MODES),
    bounds: WEIGHT_BOUNDS_SCHEMA,
    fixedWeights: WEIGHT_MAP_SCHEMA,
    baselineCostMicroUsd: M6_POSITIVE_MICRO_USD_SCHEMA.nullable().optional(),
    explorationCapMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    cooldownSeconds: z.number().int().min(0).max(MAX_PG_INT32),
    minSampleSize: z.number().int().min(1).max(MAX_PG_INT32),
    hysteresisMinGainBps: z.number().int().min(0).max(10_000),
    qualityFloorBps: z.number().int().min(0).max(10_000),
    approvalRef: z.string().trim().min(1),
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_WEIGHT_POLICIES_QUERY_SCHEMA = z
  .object({
    scope: z.string().trim().min(1).optional(),
    mode: z.enum(WEIGHT_POLICY_MODES).optional(),
    frozen: BOOLEAN_QUERY_SCHEMA.optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RECORD_FEEDBACK_OBSERVATION_BODY_SCHEMA = z
  .object({
    policyId: z.string().uuid(),
    profileKey: z.string().trim().min(1),
    domain: z.string().trim().min(1),
    providerAccountId: z.string().uuid(),
    stepResultId: z.string().uuid().optional(),
    baselineStepResultId: z.string().uuid().optional(),
    experimentOutcomeId: z.string().uuid().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_FEEDBACK_OBSERVATIONS_QUERY_SCHEMA = z
  .object({
    policyId: z.string().uuid().optional(),
    profileKey: z.string().trim().min(1).optional(),
    domain: z.string().trim().min(1).optional(),
    providerAccountId: z.string().uuid().optional(),
    providerVersionTag: z.string().trim().min(1).optional(),
    outcome: z.enum(ROUTING_FEEDBACK_OUTCOMES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RUN_CALIBRATION_BODY_SCHEMA = z
  .object({
    profileKey: z.string().trim().min(1),
    domain: z.string().trim().min(1),
    providerAccountId: z.string().uuid(),
    proposedWeightBps: z.number().int().min(0).max(10_000),
    providerVersionTag: z.string().trim().min(1).optional(),
    sampleSize: z.number().int().min(0).max(MAX_PG_INT32).optional(),
    observedPasses: z.number().int().min(0).max(MAX_PG_INT32).optional(),
    unknownCount: z.number().int().min(0).max(MAX_PG_INT32).optional(),
    candidateNetGainBps: z.number().int().min(MIN_PG_INT32).max(MAX_PG_INT32).optional(),
    versionDriftDetected: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const FREEZE_ROLLBACK_POLICY_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    operation: z.enum(WEIGHT_POLICY_OPERATIONS),
    reason: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_CALIBRATION_SNAPSHOTS_QUERY_SCHEMA = z
  .object({
    policyId: z.string().uuid().optional(),
    profileKey: z.string().trim().min(1).optional(),
    domain: z.string().trim().min(1).optional(),
    action: z.enum(CALIBRATION_ACTIONS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const STRATEGY_RAG_CONFIG_SCHEMA = z
  .object({
    rrfK: z.number().int().positive().optional(),
    maxRetrievalRounds: z.number().int().nonnegative().optional(),
    useReranker: z.boolean().optional(),
    contextTokenBudget: z.number().int().nonnegative().optional(),
  })
  .strict();

const STRATEGY_CAPABILITIES_SCHEMA = z
  .object({
    allowedResidencies: z.array(z.string().trim().min(1)),
    supportedModalities: z.array(z.string().trim().min(1)),
    supportsStructuredOutput: z.boolean(),
    supportsTools: z.boolean(),
    supportsReasoningEffort: z.boolean(),
    versionPinned: z.boolean(),
  })
  .strict();

const STRATEGY_COST_PROFILE_SCHEMA = z
  .object({
    inferenceCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    retrievalCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    toolCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    verificationCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    reworkProbUpperBps: z.number().int().min(0).max(10_000),
    reworkCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    delayLossMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    scarceQuotaOpportunityCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    tailLatencyMs: z.number().int().nonnegative(),
  })
  .strict();

const REGISTER_STRATEGY_BODY_SCHEMA = z
  .object({
    name: z.string().trim().min(1),
    domain: z.string().trim().min(1),
    tier: z.enum(COGNITIVE_TIERS),
    modelRef: z.string().trim().min(1).nullable().optional(),
    deterministicProgramRef: z.string().trim().min(1).nullable().optional(),
    ragConfig: STRATEGY_RAG_CONFIG_SCHEMA,
    capabilities: STRATEGY_CAPABILITIES_SCHEMA,
    costProfile: STRATEGY_COST_PROFILE_SCHEMA,
    verificationTier: z.string().trim().min(1),
    reasoningEffort: z.string().trim().min(1),
    dataResidency: z.string().trim().min(1),
    qualityLowerBoundBps: z.number().int().min(0).max(10_000),
    fitScoreBps: z.number().int().min(0).max(10_000),
    initialStatus: z.enum(['DRAFT', 'CANDIDATE']).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_STRATEGIES_QUERY_SCHEMA = z
  .object({
    domain: z.string().trim().min(1).optional(),
    status: z.enum(COGNITIVE_STRATEGY_STATUSES).optional(),
    tier: z.enum(COGNITIVE_TIERS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const PROMOTE_STRATEGY_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    nextStatus: z.enum(['CANDIDATE', 'ACTIVE', 'FROZEN', 'RETIRED']),
    experimentId: z.string().uuid().optional(),
    minHoldoutSamples: z.number().int().positive().optional(),
    qualityFloorBps: z.number().int().min(0).max(10_000).optional(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const STRATEGY_REQUIREMENTS_SCHEMA = z
  .object({
    requiredResidency: z.string().trim().min(1),
    requiredModalities: z.array(z.string().trim().min(1)),
    requiresStructuredOutput: z.boolean(),
    requiresTools: z.boolean(),
    requiresReasoningEffort: z.boolean(),
    deterministicCapable: z.boolean(),
    qualityFloorBps: z.number().int().min(0).max(10_000),
    deadlineMs: z.number().int().nonnegative(),
    maxBudgetMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
  })
  .strict();

const SELECT_STRATEGY_BODY_SCHEMA = z
  .object({
    domain: z.string().trim().min(1),
    requirements: STRATEGY_REQUIREMENTS_SCHEMA,
    includeCandidates: z.boolean().optional(),
    unavailablePoolResidencies: z.array(z.string().trim().min(1)).optional(),
    authorizedStrategyIds: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

const SPECULATIVE_BRANCH_SCHEMA = z
  .object({
    branchRef: z.string().trim().min(1),
    costMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    verifiedPassed: z.boolean(),
    qualityScoreBps: z.number().int().min(0).max(10_000),
    attemptedExternalSideEffect: z.boolean(),
  })
  .strict();

const RECORD_SPECULATIVE_RUN_BODY_SCHEMA = z
  .object({
    speculationBatchKey: z.string().trim().min(1),
    taskId: z.string().uuid(),
    stepId: z.string().uuid(),
    sandboxIsolated: z.boolean(),
    externalSideEffectsBlocked: z.boolean(),
    rootBudgetCapMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    branches: z.array(SPECULATIVE_BRANCH_SCHEMA).min(2),
    winningStepResultId: z.string().uuid().nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const SPECULATIVE_INPUT_FILES_SCHEMA = z.record(z.string()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key.toLowerCase()) || key.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid inputFiles key '${key}'`,
      });
    }
  }
});

const EXECUTE_SPECULATIVE_BRANCH_SCHEMA = z
  .object({
    branchRef: z.string().trim().min(1),
    reservedMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    command: z.array(z.string()).min(1).optional(),
    scriptSource: z.string().trim().min(1).optional(),
    image: z.string().trim().min(1).optional(),
    inputFiles: SPECULATIVE_INPUT_FILES_SCHEMA.optional(),
    outputFilePath: z.string().trim().min(1),
    timeoutMs: z.number().int().positive().max(MAX_PG_INT32),
    memoryMb: z.number().int().min(16).max(16_384).optional(),
    cpus: z.number().finite().positive().max(64).optional(),
    qualityScoreBps: z.number().int().min(0).max(10_000).optional(),
    providerAccount: z.string().trim().min(1).optional(),
  })
  .strict();

const EXECUTE_SPECULATIVE_BRANCHES_BODY_SCHEMA = z
  .object({
    speculationBatchKey: z.string().trim().min(1),
    taskId: z.string().uuid(),
    stepId: z.string().uuid(),
    envelopeId: z.string().uuid(),
    rootBudgetCapMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    producerPrincipalId: z.string().uuid(),
    runId: z.string().uuid().optional(),
    leaseId: z.string().uuid().optional(),
    fencingEpoch: z.number().int().positive().optional(),
    branches: z.array(EXECUTE_SPECULATIVE_BRANCH_SCHEMA).min(2),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_SPECULATIVE_RUNS_QUERY_SCHEMA = z
  .object({
    taskId: z.string().uuid().optional(),
    stepId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Heterogeneous Compute, Nodes & GPU Leases Schemas ---

const REGISTER_COMPUTE_POOL_BODY_SCHEMA = z
  .object({
    poolKey: z.string().trim().min(1),
    placement: z.enum(COMPUTE_PLACEMENTS),
    region: z.string().trim().min(1),
    dataResidencyPolicy: z.string().trim().min(1),
    isolationLevel: z.string().trim().min(1),
    vramCapacityMb: z.number().int().min(0).max(MAX_PG_INT32),
    slotCapacity: z.number().int().min(0).max(MAX_PG_INT32),
    emergencyReserveSlots: z.number().int().min(0).max(MAX_PG_INT32),
    maxTempCelsius: z.number().int().min(1).max(150),
    maxObservationAgeSec: z.number().int().min(1).max(MAX_PG_INT32),
    hwAmortizationMicroUsdPerHour: M6_UNSIGNED_MICRO_USD_SCHEMA,
    energyMicroUsdPerHour: M6_UNSIGNED_MICRO_USD_SCHEMA,
    status: z.enum(COMPUTE_POOL_STATUSES).optional(),
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COMPUTE_POOLS_QUERY_SCHEMA = z
  .object({
    placement: z.enum(COMPUTE_PLACEMENTS).optional(),
    status: z.enum(COMPUTE_POOL_STATUSES).optional(),
    region: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const UPDATE_POOL_OBSERVATION_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    observedVramMb: z.number().int().min(0).max(MAX_PG_INT32).nullable(),
    observedSlots: z.number().int().min(0).max(MAX_PG_INT32).nullable(),
    observedTempCelsius: z.number().int().min(-50).max(200).nullable(),
    capacityEvidenceRef: z.string().trim().min(1),
    observedAtIso: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const REGISTER_COMPUTE_NODE_BODY_SCHEMA = z
  .object({
    poolId: z.string().uuid(),
    servicePrincipalId: z.string().uuid(),
    deploymentVersion: z.string().trim().min(1),
    failureDomain: z.string().trim().min(1),
    bootNonce: z.string().trim().min(1),
    activeSessionRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COMPUTE_NODES_QUERY_SCHEMA = z
  .object({
    poolId: z.string().uuid().optional(),
    status: z.enum(COMPUTE_NODE_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RECORD_COMPUTE_HEARTBEAT_BODY_SCHEMA = z
  .object({
    bootNonce: z.string().trim().min(1),
    activeSessionRef: z.string().trim().min(1),
    nextStatus: z.enum(COMPUTE_NODE_STATUSES).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const ACQUIRE_LEASE_FALLBACK_SCHEMA = z
  .object({
    targetPoolId: z.string().uuid(),
    contextRebuilt: z.boolean(),
    tokenizerRecalculated: z.boolean(),
    qualityFloorVerified: z.boolean(),
    remoteResidencyAllowed: z.boolean().optional(),
  })
  .strict();

const ACQUIRE_COMPUTE_LEASE_BODY_SCHEMA = z
  .object({
    poolId: z.string().uuid(),
    nodeId: z.string().uuid().nullable().optional(),
    workloadRef: z.string().trim().min(1).nullable().optional(),
    holderPrincipalId: z.string().uuid(),
    taskId: z.string().uuid().nullable().optional(),
    stepId: z.string().uuid().nullable().optional(),
    requiredVramMb: z.number().int().min(0).max(MAX_PG_INT32),
    requiredSlots: z.number().int().min(0).max(MAX_PG_INT32),
    isEmergency: z.boolean(),
    requiredResidency: z.string().trim().min(1),
    allowRemoteFallback: z.boolean(),
    remoteResidencyAllowed: z.boolean().optional(),
    fallback: ACQUIRE_LEASE_FALLBACK_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const MARK_LEASE_UNKNOWN_BODY_SCHEMA = z
  .object({
    reason: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LEASE_COST_CONSUMER_SCHEMA = z
  .object({
    consumerId: z.string().trim().min(1),
    weight: M6_UNSIGNED_MICRO_USD_SCHEMA,
  })
  .strict();

const RELEASE_COMPUTE_LEASE_BODY_SCHEMA = z
  .object({
    releaseEvidenceRef: z.string().trim().min(1),
    durationMsOverride: z.number().int().nonnegative().optional(),
    consumers: z
      .array(LEASE_COST_CONSUMER_SCHEMA)
      .max(MAX_COMPUTE_ALLOCATION_CONSUMERS)
      .optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COMPUTE_LEASES_QUERY_SCHEMA = z
  .object({
    poolId: z.string().uuid().optional(),
    state: z.enum(COMPUTE_LEASE_STATES).optional(),
    holderPrincipalId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RECORD_TERMINATION_EVIDENCE_BODY_SCHEMA = z
  .object({
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_TERMINATION_EVIDENCE_QUERY_SCHEMA = z
  .object({
    leaseId: z.string().uuid().optional(),
    nodeId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Vertical Model Distillation Research Schemas ---

const REGISTER_TRAINING_DATASET_BODY_SCHEMA = z
  .object({
    name: z.string().trim().min(1),
    split: z.string().trim().min(1),
    rightsRef: z.string(),
    providerTosAllowsDistillation: z.boolean(),
    piiCleared: z.boolean(),
    residencyRegion: z.string().trim().min(1),
    sourceRefs: z.array(z.string().trim().min(1)),
    expiresAtIso: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_TRAINING_DATASETS_QUERY_SCHEMA = z
  .object({
    split: z.enum(TRAINING_DATASET_SPLITS).optional(),
    status: z.enum(TRAINING_DATASET_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const CREATE_DISTILLATION_JOB_BODY_SCHEMA = z
  .object({
    datasetId: z.string().uuid(),
    teacherModelRef: z.string().trim().min(1),
    studentBaseRef: z.string().trim().min(1),
    baselineComparisonRef: z.string().trim().min(1),
    researchBudgetCapMicroUsd: M6_POSITIVE_MICRO_USD_SCHEMA,
    ownerPrincipalId: z.string().uuid(),
    evaluatorPrincipalId: z.string().uuid(),
    actualCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_DISTILLATION_JOBS_QUERY_SCHEMA = z
  .object({
    datasetId: z.string().uuid().optional(),
    status: z.enum(DISTILLATION_JOB_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const SUBMIT_CHECKPOINT_BODY_SCHEMA = z
  .object({
    artifactDigest: SHA256_HEX_SCHEMA,
    actualCostMicroUsd: M6_UNSIGNED_MICRO_USD_SCHEMA,
    netEconomicGainEstimateMicroUsd: M6_SIGNED_MICRO_USD_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const EVALUATE_CHECKPOINT_BODY_SCHEMA = z
  .object({
    holdoutEvalId: z.string().uuid(),
    holdoutNonInferior: z.boolean(),
    holdoutSampleSize: z.number().int().nonnegative(),
    holdoutUnknownCount: z.number().int().nonnegative(),
    minHoldoutSamples: z.number().int().positive(),
    netEconomicGainMicroUsd: M6_SIGNED_MICRO_USD_SCHEMA,
    notes: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const APPROVE_DISTILLED_MODEL_BODY_SCHEMA = z
  .object({
    capabilitySlug: z.string().trim().min(1),
    capabilityTitle: z.string().trim().min(1),
    versionLabel: z.string().trim().min(1),
    artifactRef: z.string().trim().min(1),
    reason: z.string().trim().min(1),
    minHoldoutSamples: z.number().int().positive().optional(),
    holdoutSampleSize: z.number().int().nonnegative().optional(),
    holdoutUnknownCount: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_DISTILLATION_CHECKPOINTS_QUERY_SCHEMA = z
  .object({
    jobId: z.string().uuid().optional(),
    datasetId: z.string().uuid().optional(),
    status: z.enum(DISTILLATION_CHECKPOINT_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const REVOKE_TRAINING_SOURCE_BODY_SCHEMA = z
  .object({
    revokedSourceRef: z.string().trim().min(1),
    reason: z.string().trim().min(1),
    maxLineageNodes: z.number().int().positive().max(4096).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

function normalizeRagConfigInput(
  raw: z.infer<typeof STRATEGY_RAG_CONFIG_SCHEMA>,
): CognitiveStrategyRagConfig {
  return {
    ...(raw.rrfK !== undefined ? { rrfK: raw.rrfK } : {}),
    ...(raw.maxRetrievalRounds !== undefined ? { maxRetrievalRounds: raw.maxRetrievalRounds } : {}),
    ...(raw.useReranker !== undefined ? { useReranker: raw.useReranker } : {}),
    ...(raw.contextTokenBudget !== undefined ? { contextTokenBudget: raw.contextTokenBudget } : {}),
  };
}

/**
 * Registers M6 Control Plane HTTP routes (`/api/optimize/*`, `/api/compute/*`, `/api/distill/*`).
 * Delegates 100% of reads and writes through `@opc/evolution` and `@opc/kernel` `CommandBus` (zero raw SQL).
 */
export function registerOptimizationRoutes(
  app: FastifyInstance,
  options: RegisterOptimizationRoutesOptions,
): void {
  const {
    pool,
    bus,
    sandboxRunner,
    artifactStore,
    speculativeBranchEvaluator,
    speculativeCostMeter,
    speculativeSettlerPrincipalId,
    speculativeTrustedVerifierPrincipalId,
  } = options;
  const computeTerminationVerifier =
    options.computeTerminationVerifier ?? createDockerComputeTerminationVerifier();

  // ============================================================================
  // A. Routing Calibration, Cognitive Strategies & Speculative Execution (/api/optimize/*)
  // ============================================================================

  app.post('/api/optimize/weight-policies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_WEIGHT_POLICY_BODY_SCHEMA,
      request.body,
      'weight policy payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerWeightPolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      scope: body.scope,
      mode: body.mode,
      bounds: body.bounds,
      fixedWeights: body.fixedWeights,
      ...(body.baselineCostMicroUsd !== undefined
        ? { baselineCostMicroUsd: body.baselineCostMicroUsd }
        : {}),
      explorationCapMicroUsd: body.explorationCapMicroUsd,
      cooldownSeconds: body.cooldownSeconds,
      minSampleSize: body.minSampleSize,
      hysteresisMinGainBps: body.hysteresisMinGainBps,
      qualityFloorBps: body.qualityFloorBps,
      approvalRef: body.approvalRef,
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/optimize/weight-policies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_WEIGHT_POLICIES_QUERY_SCHEMA,
      request.query,
      'weight policies query',
    );

    const execResult = await listWeightPolicies(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.scope !== undefined ? { scope: query.scope } : {}),
      ...(query.mode !== undefined ? { mode: query.mode } : {}),
      ...(query.frozen !== undefined ? { frozen: parseBooleanQuery(query.frozen) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ policies: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/optimize/feedback-observations', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RECORD_FEEDBACK_OBSERVATION_BODY_SCHEMA,
      request.body,
      'routing feedback observation payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordRoutingFeedbackObservation(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      policyId: weightPolicyId(body.policyId),
      profileKey: body.profileKey,
      domain: body.domain,
      providerAccountId: body.providerAccountId,
      ...(body.stepResultId !== undefined ? { stepResultId: body.stepResultId } : {}),
      ...(body.baselineStepResultId !== undefined
        ? { baselineStepResultId: body.baselineStepResultId }
        : {}),
      ...(body.experimentOutcomeId !== undefined
        ? { experimentOutcomeId: body.experimentOutcomeId }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/optimize/feedback-observations', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_FEEDBACK_OBSERVATIONS_QUERY_SCHEMA,
      request.query,
      'routing feedback observations query',
    );

    const execResult = await listRoutingFeedbackObservations(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.policyId !== undefined ? { policyId: weightPolicyId(query.policyId) } : {}),
      ...(query.profileKey !== undefined ? { profileKey: query.profileKey } : {}),
      ...(query.domain !== undefined ? { domain: query.domain } : {}),
      ...(query.providerAccountId !== undefined
        ? { providerAccountId: query.providerAccountId }
        : {}),
      ...(query.providerVersionTag !== undefined
        ? { providerVersionTag: query.providerVersionTag }
        : {}),
      ...(query.outcome !== undefined ? { outcome: query.outcome } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ observations: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/optimize/weight-policies/:policyId/calibrate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(POLICY_ID_PARAM_SCHEMA, request.params, 'policyId parameter');
    const body = parseWithZod(
      RUN_CALIBRATION_BODY_SCHEMA,
      request.body,
      'weight calibration payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await runRoutingWeightCalibration(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      policyId: weightPolicyId(params.policyId),
      profileKey: body.profileKey,
      domain: body.domain,
      providerAccountId: body.providerAccountId,
      proposedWeightBps: body.proposedWeightBps,
      ...(body.providerVersionTag !== undefined
        ? { providerVersionTag: body.providerVersionTag }
        : {}),
      ...(body.sampleSize !== undefined ? { sampleSize: body.sampleSize } : {}),
      ...(body.observedPasses !== undefined ? { observedPasses: body.observedPasses } : {}),
      ...(body.unknownCount !== undefined ? { unknownCount: body.unknownCount } : {}),
      ...(body.candidateNetGainBps !== undefined
        ? { candidateNetGainBps: body.candidateNetGainBps }
        : {}),
      ...(body.versionDriftDetected !== undefined
        ? { versionDriftDetected: body.versionDriftDetected }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/optimize/weight-policies/:policyId/freeze-rollback', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(POLICY_ID_PARAM_SCHEMA, request.params, 'policyId parameter');
    const body = parseWithZod(
      FREEZE_ROLLBACK_POLICY_BODY_SCHEMA,
      request.body,
      'weight policy freeze-rollback payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await freezeOrRollbackWeightPolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      policyId: weightPolicyId(params.policyId),
      expectedVersion: body.expectedVersion,
      operation: body.operation,
      reason: body.reason,
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/optimize/calibration-snapshots', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_CALIBRATION_SNAPSHOTS_QUERY_SCHEMA,
      request.query,
      'calibration snapshots query',
    );

    const execResult = await listCalibrationSnapshots(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.policyId !== undefined ? { policyId: weightPolicyId(query.policyId) } : {}),
      ...(query.profileKey !== undefined ? { profileKey: query.profileKey } : {}),
      ...(query.domain !== undefined ? { domain: query.domain } : {}),
      ...(query.action !== undefined ? { action: query.action } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ snapshots: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/optimize/strategies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_STRATEGY_BODY_SCHEMA,
      request.body,
      'cognitive strategy payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerCognitiveStrategy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      name: body.name,
      domain: body.domain,
      tier: body.tier,
      ...(body.modelRef !== undefined ? { modelRef: body.modelRef } : {}),
      ...(body.deterministicProgramRef !== undefined
        ? { deterministicProgramRef: body.deterministicProgramRef }
        : {}),
      ragConfig: normalizeRagConfigInput(body.ragConfig),
      capabilities: body.capabilities,
      costProfile: body.costProfile,
      verificationTier: body.verificationTier,
      reasoningEffort: body.reasoningEffort,
      dataResidency: body.dataResidency,
      qualityLowerBoundBps: body.qualityLowerBoundBps,
      fitScoreBps: body.fitScoreBps,
      ...(body.initialStatus !== undefined ? { initialStatus: body.initialStatus } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/optimize/strategies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_STRATEGIES_QUERY_SCHEMA,
      request.query,
      'cognitive strategies query',
    );

    const execResult = await listCognitiveStrategies(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.domain !== undefined ? { domain: query.domain } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.tier !== undefined ? { tier: query.tier } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ strategies: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/optimize/strategies/:strategyId/promote', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(STRATEGY_ID_PARAM_SCHEMA, request.params, 'strategyId parameter');
    const body = parseWithZod(
      PROMOTE_STRATEGY_BODY_SCHEMA,
      request.body,
      'cognitive strategy promotion payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await promoteCognitiveStrategy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      strategyId: cognitiveStrategyId(params.strategyId),
      expectedVersion: body.expectedVersion,
      nextStatus: body.nextStatus,
      ...(body.experimentId !== undefined ? { experimentId: experimentId(body.experimentId) } : {}),
      ...(body.minHoldoutSamples !== undefined
        ? { minHoldoutSamples: body.minHoldoutSamples }
        : {}),
      ...(body.qualityFloorBps !== undefined ? { qualityFloorBps: body.qualityFloorBps } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/optimize/strategies/select', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      SELECT_STRATEGY_BODY_SCHEMA,
      request.body,
      'cognitive strategy select payload',
    );

    const execResult = await selectOptimalCognitiveStrategy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      domain: body.domain,
      requirements: body.requirements,
      ...(body.includeCandidates !== undefined
        ? { includeCandidates: body.includeCandidates }
        : {}),
      ...(body.unavailablePoolResidencies !== undefined
        ? { unavailablePoolResidencies: body.unavailablePoolResidencies }
        : {}),
      ...(body.authorizedStrategyIds !== undefined
        ? { authorizedStrategyIds: body.authorizedStrategyIds }
        : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/optimize/speculative-runs', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RECORD_SPECULATIVE_RUN_BODY_SCHEMA,
      request.body,
      'speculative execution run payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordSpeculativeExecutionRun(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      speculationBatchKey: body.speculationBatchKey,
      taskId: taskId(body.taskId),
      stepId: stepId(body.stepId),
      sandboxIsolated: body.sandboxIsolated,
      externalSideEffectsBlocked: body.externalSideEffectsBlocked,
      rootBudgetCapMicroUsd: body.rootBudgetCapMicroUsd,
      branches: body.branches,
      ...(body.winningStepResultId !== undefined
        ? { winningStepResultId: body.winningStepResultId }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/optimize/speculative-runs/execute', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      EXECUTE_SPECULATIVE_BRANCHES_BODY_SCHEMA,
      request.body,
      'speculative branch execution payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (sandboxRunner === undefined || artifactStore === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Speculative execution runtime (sandboxRunner and artifactStore) is not configured',
      );
    }

    const branches: readonly SpeculativeBranchExecutionInput[] = body.branches.map((branch) => ({
      branchRef: branch.branchRef,
      reservedMicroUsd: branch.reservedMicroUsd,
      outputFilePath: branch.outputFilePath,
      timeoutMs: branch.timeoutMs,
      ...(branch.command !== undefined ? { command: branch.command } : {}),
      ...(branch.scriptSource !== undefined ? { scriptSource: branch.scriptSource } : {}),
      ...(branch.image !== undefined ? { image: branch.image } : {}),
      ...(branch.inputFiles !== undefined ? { inputFiles: branch.inputFiles } : {}),
      ...(branch.memoryMb !== undefined ? { memoryMb: branch.memoryMb } : {}),
      ...(branch.cpus !== undefined ? { cpus: branch.cpus } : {}),
      ...(branch.qualityScoreBps !== undefined ? { qualityScoreBps: branch.qualityScoreBps } : {}),
      ...(branch.providerAccount !== undefined ? { providerAccount: branch.providerAccount } : {}),
    }));

    const execResult = await executeSpeculativeBranches(
      bus,
      {
        sandboxRunner,
        artifactStore,
        ...(speculativeBranchEvaluator !== undefined
          ? { branchOutputEvaluator: speculativeBranchEvaluator }
          : {}),
        ...(speculativeCostMeter !== undefined
          ? { measureBranchCost: speculativeCostMeter }
          : {}),
        ...(speculativeSettlerPrincipalId !== undefined
          ? { settlerPrincipalId: speculativeSettlerPrincipalId }
          : {}),
        ...(speculativeTrustedVerifierPrincipalId !== undefined
          ? { trustedVerifierPrincipalId: speculativeTrustedVerifierPrincipalId }
          : {}),
      },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        speculationBatchKey: body.speculationBatchKey,
        taskId: taskId(body.taskId),
        stepId: stepId(body.stepId),
        envelopeId: envelopeId(body.envelopeId),
        rootBudgetCapMicroUsd: body.rootBudgetCapMicroUsd,
        producerPrincipalId: principalId(body.producerPrincipalId),
        ...(body.runId !== undefined ? { runId: runId(body.runId) } : {}),
        ...(body.leaseId !== undefined ? { leaseId: leaseId(body.leaseId) } : {}),
        ...(body.fencingEpoch !== undefined ? { fencingEpoch: body.fencingEpoch } : {}),
        branches,
      },
    );

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/optimize/speculative-runs', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_SPECULATIVE_RUNS_QUERY_SCHEMA,
      request.query,
      'speculative runs query',
    );

    const execResult = await listSpeculativeRuns(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.taskId !== undefined ? { taskId: taskId(query.taskId) } : {}),
      ...(query.stepId !== undefined ? { stepId: stepId(query.stepId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ runs: serializeJsonSafe(execResult.result) });
  });

  // ============================================================================
  // B. Heterogeneous Compute, Nodes & GPU Leases (/api/compute/*)
  // ============================================================================

  app.post('/api/compute/pools', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_COMPUTE_POOL_BODY_SCHEMA,
      request.body,
      'compute pool payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerComputePool(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      poolKey: body.poolKey,
      placement: body.placement,
      region: body.region,
      dataResidencyPolicy: body.dataResidencyPolicy,
      isolationLevel: body.isolationLevel,
      vramCapacityMb: body.vramCapacityMb,
      slotCapacity: body.slotCapacity,
      emergencyReserveSlots: body.emergencyReserveSlots,
      maxTempCelsius: body.maxTempCelsius,
      maxObservationAgeSec: body.maxObservationAgeSec,
      hwAmortizationMicroUsdPerHour: body.hwAmortizationMicroUsdPerHour,
      energyMicroUsdPerHour: body.energyMicroUsdPerHour,
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/compute/pools', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_COMPUTE_POOLS_QUERY_SCHEMA, request.query, 'compute pools query');

    const execResult = await listComputePools(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.placement !== undefined ? { placement: query.placement } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.region !== undefined ? { region: query.region } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ pools: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/compute/pools/:poolId/observation', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(POOL_ID_PARAM_SCHEMA, request.params, 'poolId parameter');
    const body = parseWithZod(
      UPDATE_POOL_OBSERVATION_BODY_SCHEMA,
      request.body,
      'compute pool observation payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await updateComputePoolObservation(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      poolId: computePoolId(params.poolId),
      expectedVersion: body.expectedVersion,
      observedVramMb: body.observedVramMb,
      observedSlots: body.observedSlots,
      observedTempCelsius: body.observedTempCelsius,
      capacityEvidenceRef: body.capacityEvidenceRef,
      ...(body.observedAtIso !== undefined ? { observedAtIso: body.observedAtIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/compute/nodes', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_COMPUTE_NODE_BODY_SCHEMA,
      request.body,
      'compute node payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerComputeNode(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      poolId: computePoolId(body.poolId),
      servicePrincipalId: principalId(body.servicePrincipalId),
      deploymentVersion: body.deploymentVersion,
      failureDomain: body.failureDomain,
      bootNonce: body.bootNonce,
      activeSessionRef: body.activeSessionRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/compute/nodes', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_COMPUTE_NODES_QUERY_SCHEMA, request.query, 'compute nodes query');

    const execResult = await listComputeNodes(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.poolId !== undefined ? { poolId: computePoolId(query.poolId) } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ nodes: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/compute/nodes/:nodeId/heartbeat', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(NODE_ID_PARAM_SCHEMA, request.params, 'nodeId parameter');
    const body = parseWithZod(
      RECORD_COMPUTE_HEARTBEAT_BODY_SCHEMA,
      request.body,
      'compute node heartbeat payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordComputeHeartbeat(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      nodeId: computeNodeId(params.nodeId),
      bootNonce: body.bootNonce,
      activeSessionRef: body.activeSessionRef,
      ...(body.nextStatus !== undefined ? { nextStatus: body.nextStatus } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/compute/leases/acquire', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      ACQUIRE_COMPUTE_LEASE_BODY_SCHEMA,
      request.body,
      'acquire compute lease payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await acquireComputeLease(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      poolId: computePoolId(body.poolId),
      ...(body.nodeId !== undefined
        ? { nodeId: body.nodeId !== null ? computeNodeId(body.nodeId) : null }
        : {}),
      ...(body.workloadRef !== undefined ? { workloadRef: body.workloadRef } : {}),
      holderPrincipalId: principalId(body.holderPrincipalId),
      ...(body.taskId !== undefined
        ? { taskId: body.taskId !== null ? taskId(body.taskId) : null }
        : {}),
      ...(body.stepId !== undefined
        ? { stepId: body.stepId !== null ? stepId(body.stepId) : null }
        : {}),
      requiredVramMb: body.requiredVramMb,
      requiredSlots: body.requiredSlots,
      isEmergency: body.isEmergency,
      requiredResidency: body.requiredResidency,
      allowRemoteFallback: body.allowRemoteFallback,
      ...(body.remoteResidencyAllowed !== undefined
        ? { remoteResidencyAllowed: body.remoteResidencyAllowed }
        : {}),
      ...(body.fallback !== undefined
        ? {
            fallback: {
              targetPoolId: computePoolId(body.fallback.targetPoolId),
              contextRebuilt: body.fallback.contextRebuilt,
              tokenizerRecalculated: body.fallback.tokenizerRecalculated,
              qualityFloorVerified: body.fallback.qualityFloorVerified,
              ...(body.fallback.remoteResidencyAllowed !== undefined
                ? { remoteResidencyAllowed: body.fallback.remoteResidencyAllowed }
                : {}),
            },
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/compute/leases/:leaseId/mark-unknown', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(LEASE_ID_PARAM_SCHEMA, request.params, 'leaseId parameter');
    const body = parseWithZod(
      MARK_LEASE_UNKNOWN_BODY_SCHEMA,
      request.body,
      'mark compute lease unknown payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await markComputeLeaseUnknown(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      leaseId: computeLeaseId(params.leaseId),
      reason: body.reason,
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/compute/leases/:leaseId/release', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(LEASE_ID_PARAM_SCHEMA, request.params, 'leaseId parameter');
    const body = parseWithZod(
      RELEASE_COMPUTE_LEASE_BODY_SCHEMA,
      request.body,
      'release compute lease payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const consumers: readonly ComputeLeaseCostConsumerInput[] | undefined =
      body.consumers?.map((c) => ({
        consumerId: c.consumerId,
        weight: c.weight,
      }));

    const execResult = await releaseComputeLease(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      leaseId: computeLeaseId(params.leaseId),
      releaseEvidenceRef: body.releaseEvidenceRef,
      ...(body.durationMsOverride !== undefined
        ? { durationMsOverride: body.durationMsOverride }
        : {}),
      ...(consumers !== undefined ? { consumers } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/compute/leases', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_COMPUTE_LEASES_QUERY_SCHEMA,
      request.query,
      'compute leases query',
    );

    const execResult = await listComputeLeases(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.poolId !== undefined ? { poolId: computePoolId(query.poolId) } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.holderPrincipalId !== undefined
        ? { holderPrincipalId: principalId(query.holderPrincipalId) }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ leases: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/compute/leases/:leaseId/termination-evidence', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(LEASE_ID_PARAM_SCHEMA, request.params, 'leaseId parameter');
    const body = parseWithZod(
      RECORD_TERMINATION_EVIDENCE_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'compute termination evidence payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordComputeTerminationEvidence(bus, computeTerminationVerifier, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      leaseId: computeLeaseId(params.leaseId),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/compute/termination-evidence', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_TERMINATION_EVIDENCE_QUERY_SCHEMA,
      request.query,
      'compute termination evidence query',
    );

    const execResult = await listComputeTerminationEvidence(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.leaseId !== undefined ? { leaseId: computeLeaseId(query.leaseId) } : {}),
      ...(query.nodeId !== undefined ? { nodeId: computeNodeId(query.nodeId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ evidence: serializeJsonSafe(execResult.result) });
  });

  // ============================================================================
  // C. Vertical Model Distillation Research (/api/distill/*)
  // ============================================================================

  app.post('/api/distill/datasets', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_TRAINING_DATASET_BODY_SCHEMA,
      request.body,
      'training dataset payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerTrainingDataset(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      name: body.name,
      split: body.split,
      rightsRef: body.rightsRef,
      providerTosAllowsDistillation: body.providerTosAllowsDistillation,
      piiCleared: body.piiCleared,
      residencyRegion: body.residencyRegion,
      sourceRefs: body.sourceRefs,
      expiresAtIso: body.expiresAtIso,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/distill/datasets', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_TRAINING_DATASETS_QUERY_SCHEMA,
      request.query,
      'training datasets query',
    );

    const execResult = await listTrainingDatasets(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.split !== undefined ? { split: query.split } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ datasets: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/distill/jobs', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      CREATE_DISTILLATION_JOB_BODY_SCHEMA,
      request.body,
      'distillation job payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createDistillationJob(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      datasetId: trainingDatasetId(body.datasetId),
      teacherModelRef: body.teacherModelRef,
      studentBaseRef: body.studentBaseRef,
      baselineComparisonRef: body.baselineComparisonRef,
      researchBudgetCapMicroUsd: body.researchBudgetCapMicroUsd,
      ownerPrincipalId: principalId(body.ownerPrincipalId),
      evaluatorPrincipalId: principalId(body.evaluatorPrincipalId),
      ...(body.actualCostMicroUsd !== undefined
        ? { actualCostMicroUsd: body.actualCostMicroUsd }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/distill/jobs', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_DISTILLATION_JOBS_QUERY_SCHEMA,
      request.query,
      'distillation jobs query',
    );

    const execResult = await listDistillationJobs(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.datasetId !== undefined ? { datasetId: trainingDatasetId(query.datasetId) } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ jobs: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/distill/jobs/:jobId/checkpoints', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(JOB_ID_PARAM_SCHEMA, request.params, 'jobId parameter');
    const body = parseWithZod(
      SUBMIT_CHECKPOINT_BODY_SCHEMA,
      request.body,
      'submit distillation checkpoint payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await submitDistillationCheckpoint(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      jobId: distillationJobId(params.jobId),
      artifactDigest: body.artifactDigest,
      actualCostMicroUsd: body.actualCostMicroUsd,
      ...(body.netEconomicGainEstimateMicroUsd !== undefined
        ? { netEconomicGainEstimateMicroUsd: body.netEconomicGainEstimateMicroUsd }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/distill/checkpoints/:checkpointId/evaluate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(
      CHECKPOINT_ID_PARAM_SCHEMA,
      request.params,
      'checkpointId parameter',
    );
    const body = parseWithZod(
      EVALUATE_CHECKPOINT_BODY_SCHEMA,
      request.body,
      'evaluate distillation checkpoint payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await evaluateDistillationCheckpoint(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      checkpointId: distillationCheckpointId(params.checkpointId),
      holdoutEvalId: evaluationId(body.holdoutEvalId),
      holdoutNonInferior: body.holdoutNonInferior,
      holdoutSampleSize: body.holdoutSampleSize,
      holdoutUnknownCount: body.holdoutUnknownCount,
      minHoldoutSamples: body.minHoldoutSamples,
      netEconomicGainMicroUsd: body.netEconomicGainMicroUsd,
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/distill/checkpoints/:checkpointId/approve-register', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(
      CHECKPOINT_ID_PARAM_SCHEMA,
      request.params,
      'checkpointId parameter',
    );
    const body = parseWithZod(
      APPROVE_DISTILLED_MODEL_BODY_SCHEMA,
      request.body,
      'approve distilled model payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await approveAndRegisterDistilledModel(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      checkpointId: distillationCheckpointId(params.checkpointId),
      capabilitySlug: body.capabilitySlug,
      capabilityTitle: body.capabilityTitle,
      versionLabel: body.versionLabel,
      artifactRef: body.artifactRef,
      reason: body.reason,
      ...(body.minHoldoutSamples !== undefined
        ? { minHoldoutSamples: body.minHoldoutSamples }
        : {}),
      ...(body.holdoutSampleSize !== undefined
        ? { holdoutSampleSize: body.holdoutSampleSize }
        : {}),
      ...(body.holdoutUnknownCount !== undefined
        ? { holdoutUnknownCount: body.holdoutUnknownCount }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/distill/checkpoints', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_DISTILLATION_CHECKPOINTS_QUERY_SCHEMA,
      request.query,
      'distillation checkpoints query',
    );

    const execResult = await listDistillationCheckpoints(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.jobId !== undefined ? { jobId: distillationJobId(query.jobId) } : {}),
      ...(query.datasetId !== undefined ? { datasetId: trainingDatasetId(query.datasetId) } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send({ checkpoints: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/distill/revoke-source', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REVOKE_TRAINING_SOURCE_BODY_SCHEMA,
      request.body,
      'revoke training source payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await revokeTrainingSourceAndQuarantine(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      revokedSourceRef: body.revokedSourceRef,
      reason: body.reason,
      ...(body.maxLineageNodes !== undefined ? { maxLineageNodes: body.maxLineageNodes } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });
}
