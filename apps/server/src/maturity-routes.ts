import {
  ASSET_CRITICALITY_LEVELS,
  ASSET_RETIREMENT_DECISIONS,
  COGNITIVE_HEALTH_DIMENSIONS,
  CONTINUITY_DRILL_KINDS,
  CONTINUITY_FAILURE_CAUSES,
  DEGRADATION_TIERS,
  FAILOVER_MODES,
  OPERATION_WINDOW_STATUSES,
  TECH_DEBT_STATUSES,
  type CognitiveHealthDimension,
} from '@opc/domain';
import type {
  ManagedMcpGateway,
  McpGatewayPort,
  ModelGatewayPort,
} from '@opc/gateway';
import type { CommandBus } from '@opc/kernel';
import {
  CONTINUITY_DRILL_VERDICTS,
  RETROSPECTIVE_VERDICTS,
  buildAssetInventoryHealth,
  captureSloObservationSnapshot,
  evaluateAssetRetirementReadiness,
  executeControlledAssetRetirement,
  executeProviderContinuityDrill,
  getCurrentDegradationState,
  listAssetRetirements,
  listContinuityDrills,
  listContinuityPlans,
  listOperationWindows,
  listRetrospectives,
  listSloSnapshots,
  listTechDebtItems,
  recordOperationalRetrospective,
  registerContinuityPlan,
  registerOperationWindow,
  registerTechDebtItem,
  restorePriorAssetVersion,
  transitionDegradationTier,
  transitionOperationWindow,
  transitionTechDebtItem,
  type CognitiveObservationInput,
  type CognitiveThresholdConfig,
  type ContinuityDrillRuntimeDeps,
  type ContinuityFallbackTarget,
  type OperationWindowObjectives,
} from '@opc/operations';
import {
  assetRetirementId,
  continuityDrillId,
  continuityPlanId,
  degradationEventId,
  operationWindowId,
  principalId,
  retrospectiveId,
  runId,
  sloSnapshotId,
  stepId,
  techDebtId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  MICRO_USD_INPUT_SCHEMA,
  normalizeEmptyBody,
  parseWithZod,
  positiveIntQuerySchema,
  resolveIdempotencyKey,
  sendCommandResult,
  serializeJsonSafe,
} from './http-utils.js';

export interface RegisterMaturityRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly modelGateway?: ModelGatewayPort | undefined;
  readonly fallbackModelGateway?: ModelGatewayPort | undefined;
  readonly mcpGateway?: ManagedMcpGateway | McpGatewayPort | undefined;
  readonly continuityDeps?: ContinuityDrillRuntimeDeps | undefined;
}

const MAX_SIGNED_INT64 = (1n << 63n) - 1n;

const M5_MICRO_USD_INPUT_SCHEMA = MICRO_USD_INPUT_SCHEMA.refine(
  (value) => value <= MAX_SIGNED_INT64,
  {
    message: 'Micro-USD amount exceeds signed 64-bit integer bounds',
  },
);

const WINDOW_ID_PARAM_SCHEMA = z.object({ windowId: z.string().uuid() }).strict();
const TECH_DEBT_ID_PARAM_SCHEMA = z.object({ techDebtId: z.string().uuid() }).strict();
const PLAN_ID_PARAM_SCHEMA = z.object({ planId: z.string().uuid() }).strict();
const EMPTY_QUERY_SCHEMA = z.object({}).strict();

const COGNITIVE_THRESHOLD_ENTRY_SCHEMA = z
  .object({
    healthyThresholdBps: z.number().int().min(0).max(10_000),
    degradedThresholdBps: z.number().int().min(0).max(10_000),
  })
  .strict();

const COGNITIVE_OBSERVATION_ENTRY_SCHEMA = z
  .object({
    sampleCount: z.number().int().nonnegative(),
    scoreBps: z.number().int().min(0).max(10_000),
  })
  .strict();

function buildCognitiveDimensionObjectSchema<T extends z.ZodTypeAny>(entrySchema: T) {
  const shape = Object.fromEntries(
    COGNITIVE_HEALTH_DIMENSIONS.map((dim) => [dim, entrySchema.optional()]),
  ) as Record<CognitiveHealthDimension, z.ZodOptional<T>>;
  return z.object(shape).strict();
}

const COGNITIVE_THRESHOLDS_SCHEMA = buildCognitiveDimensionObjectSchema(
  COGNITIVE_THRESHOLD_ENTRY_SCHEMA,
);
const COGNITIVE_OBSERVATIONS_SCHEMA = buildCognitiveDimensionObjectSchema(
  COGNITIVE_OBSERVATION_ENTRY_SCHEMA,
);

const WINDOW_OBJECTIVES_SCHEMA = z
  .object({
    minRequiredSamples: z.number().int().positive(),
    sloTargetSuccessBps: z.number().int().min(1).max(10_000),
    maxUnknownRateBps: z.number().int().min(0).max(10_000),
    maxP95Ms: z.number().int().nonnegative(),
    maxRpoMs: z.number().int().nonnegative(),
    maxRtoMs: z.number().int().nonnegative(),
    cognitiveThresholds: COGNITIVE_THRESHOLDS_SCHEMA.optional(),
  })
  .strict();

// --- Maturity & SLO Windows Schemas ---

const REGISTER_WINDOW_BODY_SCHEMA = z
  .object({
    windowId: z.string().uuid().optional(),
    name: z.string().trim().min(1),
    businessScope: z.string().trim().min(1),
    windowDays: z.number().int().positive(),
    baselineRef: z.string().trim().min(1),
    metricPolicyVersion: z.string().trim().min(1),
    objectives: WINDOW_OBJECTIVES_SCHEMA,
    ownerPrincipalId: z.string().uuid(),
    evaluatorPrincipalId: z.string().uuid(),
    startImmediately: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_WINDOWS_QUERY_SCHEMA = z
  .object({
    status: z.enum(OPERATION_WINDOW_STATUSES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const TRANSITION_WINDOW_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    nextStatus: z.enum(OPERATION_WINDOW_STATUSES),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const CAPTURE_SNAPSHOT_BODY_SCHEMA = z
  .object({
    snapshotId: z.string().uuid().optional(),
    cutoffAt: z.string().trim().min(1).optional(),
    allHardGatesPassed: z.boolean().optional(),
    extraHumanMinutes: z.number().int().nonnegative().optional(),
    cognitiveObservations: COGNITIVE_OBSERVATIONS_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_SNAPSHOTS_QUERY_SCHEMA = z
  .object({
    windowId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RECORD_RETROSPECTIVE_BODY_SCHEMA = z
  .object({
    retrospectiveId: z.string().uuid().optional(),
    snapshotId: z.string().uuid(),
    verdict: z.enum(RETROSPECTIVE_VERDICTS),
    findings: z.array(z.string().trim().min(1)).optional(),
    proposalRefs: z.array(z.string().trim().min(1)).optional(),
    evidenceRefs: z.array(z.string().trim().min(1)).optional(),
    notes: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_RETROSPECTIVES_QUERY_SCHEMA = z
  .object({
    windowId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Tech Debt, Inventory & Retirement Schemas ---

const REGISTER_TECH_DEBT_BODY_SCHEMA = z
  .object({
    techDebtId: z.string().uuid().optional(),
    assetRef: z.string().trim().min(1),
    assetKind: z.string().trim().min(1),
    criticality: z.enum(ASSET_CRITICALITY_LEVELS),
    ownerPrincipalId: z.string().uuid(),
    purpose: z.string().trim().min(1),
    maintenanceCommitment: z.string().trim().min(1),
    exitCriteria: z.string().trim().min(1),
    upkeepCostMicroUsd: M5_MICRO_USD_INPUT_SCHEMA,
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_TECH_DEBT_QUERY_SCHEMA = z
  .object({
    status: z.enum(TECH_DEBT_STATUSES).optional(),
    criticality: z.enum(ASSET_CRITICALITY_LEVELS).optional(),
    assetRef: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const TRANSITION_TECH_DEBT_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    nextStatus: z.enum(TECH_DEBT_STATUSES),
    upkeepCostMicroUsd: M5_MICRO_USD_INPUT_SCHEMA.optional(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const EVALUATE_RETIREMENT_BODY_SCHEMA = z
  .object({
    assetRef: z.string().trim().min(1),
    assetKind: z.string().trim().min(1),
    criticality: z.enum(ASSET_CRITICALITY_LEVELS),
    explicitCriticalOverrideApproval: z.boolean().optional(),
    criticalOverrideReason: z.string().nullable().optional(),
    unknownDependenciesCount: z.number().int().nonnegative().optional(),
  })
  .strict();

const EXECUTE_RETIREMENT_BODY_SCHEMA = z
  .object({
    retirementId: z.string().uuid().optional(),
    assetRef: z.string().trim().min(1),
    assetKind: z.string().trim().min(1),
    criticality: z.enum(ASSET_CRITICALITY_LEVELS),
    replacementRef: z.string().trim().min(1).nullable().optional(),
    reason: z.string().trim().min(1),
    explicitCriticalOverrideApproval: z.boolean().optional(),
    criticalOverrideReason: z.string().nullable().optional(),
    unknownDependenciesCount: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RESTORE_RETIREMENT_BODY_SCHEMA = z
  .object({
    retirementId: z.string().uuid().optional(),
    assetRef: z.string().trim().min(1),
    assetKind: z.string().trim().min(1),
    priorRef: z.string().trim().min(1),
    approvedReplacementReleaseRef: z.string().nullable(),
    reason: z.string().trim().min(1),
    criticality: z.enum(ASSET_CRITICALITY_LEVELS).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_RETIREMENTS_QUERY_SCHEMA = z
  .object({
    assetRef: z.string().trim().min(1).optional(),
    decision: z.enum(ASSET_RETIREMENT_DECISIONS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Provider Continuity & Degradation Schemas ---

const FALLBACK_TARGET_SCHEMA = z
  .object({
    targetKey: z.string().trim().min(1),
    providerKey: z.string().trim().min(1),
    accountId: z.string().trim().min(1).nullable().optional(),
    region: z.string().trim().min(1).optional(),
    maxLatencyMs: z.number().int().nonnegative().optional(),
    failoverMode: z.enum(FAILOVER_MODES),
  })
  .strict();

const REGISTER_CONTINUITY_PLAN_BODY_SCHEMA = z
  .object({
    planId: z.string().uuid().optional(),
    providerKey: z.string().trim().min(1),
    primaryAccountId: z.string().trim().min(1),
    fallbackTargets: z.array(FALLBACK_TARGET_SCHEMA).optional(),
    degradationTier: z.enum(DEGRADATION_TIERS).optional(),
    max429BackoffMs: z.number().int().nonnegative(),
    emergencyReserveSlots: z.number().int().nonnegative(),
    agingThresholdSeconds: z.number().int().positive(),
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_CONTINUITY_PLANS_QUERY_SCHEMA = z
  .object({
    providerKey: z.string().trim().min(1).optional(),
    degradationTier: z.enum(DEGRADATION_TIERS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const TRANSITION_DEGRADATION_BODY_SCHEMA = z
  .object({
    eventId: z.string().uuid().optional(),
    expectedVersion: z.number().int().positive(),
    nextTier: z.enum(DEGRADATION_TIERS),
    triggerReason: z.string().trim().min(1),
    failureCause: z.enum(CONTINUITY_FAILURE_CAUSES).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const CHECKPOINT_COUNTERS_SCHEMA = z
  .object({
    stepSeq: z.number().int().nonnegative(),
    attemptSeq: z.number().int().nonnegative(),
    budgetLedgerSeq: z.number().int().nonnegative(),
  })
  .strict();

const NATIVE_RESUME_CONTEXT_SCHEMA = z
  .object({
    sameRuntime: z.boolean(),
    sameDeployment: z.boolean(),
    sameAccount: z.boolean(),
    nativeFormatVerified: z.boolean(),
    oldWriterFenced: z.boolean(),
    liveAclAndRevocationEnforced: z.boolean(),
  })
  .strict();

const MCP_CONTEXT_SCHEMA = z
  .object({
    sourceGeneration: z.number().int().nonnegative(),
    targetGeneration: z.number().int().nonnegative(),
    reauthenticated: z.boolean(),
    schemaRediscovered: z.boolean(),
    schemaDigestChanged: z.boolean(),
    schemaApprovedIfChanged: z.boolean(),
    replayedIrreversibleAction: z.boolean(),
  })
  .strict();

const FAIR_AGING_CANDIDATE_SCHEMA = z
  .object({
    requestId: z.string().trim().min(1),
    priority: z.number().int(),
    waitSec: z.number().int().nonnegative(),
    isEmergency: z.boolean(),
  })
  .strict();

const EXECUTE_CONTINUITY_DRILL_BODY_SCHEMA = z
  .object({
    drillId: z.string().uuid().optional(),
    drillKind: z.enum(CONTINUITY_DRILL_KINDS),
    failureCause: z.enum(CONTINUITY_FAILURE_CAUSES),
    requestedFailoverMode: z.enum(FAILOVER_MODES),
    accountSwitchAttempted: z.boolean(),
    capabilityEscalationAttempted: z.boolean().optional(),
    retryUnknownAttempted: z.boolean().optional(),
    simulatedUnknownActionCount: z.number().int().nonnegative().optional(),
    sourceCounters: CHECKPOINT_COUNTERS_SCHEMA,
    targetCounters: CHECKPOINT_COUNTERS_SCHEMA,
    sourceLeaseRef: z.string().trim().min(1),
    targetLeaseRef: z.string(),
    sourceManifestRef: z.string().trim().min(1),
    targetManifestRef: z.string(),
    nativeResumeContext: NATIVE_RESUME_CONTEXT_SCHEMA.optional(),
    mcpContext: MCP_CONTEXT_SCHEMA.optional(),
    backoffMs: z.number().int().nonnegative().optional(),
    fairAgingCandidates: z.array(FAIR_AGING_CANDIDATE_SCHEMA).optional(),
    workerPrincipalId: z.string().uuid().optional(),
    drainedWorkerPrincipalId: z.string().uuid().optional(),
    drainWorker: z.boolean().optional(),
    applyDegradationTier: z.boolean().optional(),
    checkpointId: z.string().uuid().optional(),
    affectedStepId: z.string().uuid().optional(),
    affectedRunId: z.string().uuid().optional(),
    unknownAttemptId: z.string().uuid().optional(),
    previousMcpGeneration: z.number().int().nonnegative().optional(),
    currentMcpGeneration: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_CONTINUITY_DRILLS_QUERY_SCHEMA = z
  .object({
    planId: z.string().uuid().optional(),
    drillKind: z.enum(CONTINUITY_DRILL_KINDS).optional(),
    verdict: z.enum(CONTINUITY_DRILL_VERDICTS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const GET_DEGRADATION_STATE_QUERY_SCHEMA = z
  .object({
    planId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

function normalizeCognitiveThresholds(
  raw: z.infer<typeof COGNITIVE_THRESHOLDS_SCHEMA> | undefined,
): Readonly<Partial<Record<CognitiveHealthDimension, CognitiveThresholdConfig>>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const out: Partial<Record<CognitiveHealthDimension, CognitiveThresholdConfig>> = {};
  for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
    const entry = raw[dim];
    if (entry !== undefined) {
      out[dim] = {
        healthyThresholdBps: entry.healthyThresholdBps,
        degradedThresholdBps: entry.degradedThresholdBps,
      };
    }
  }
  return out;
}

function normalizeCognitiveObservations(
  raw: z.infer<typeof COGNITIVE_OBSERVATIONS_SCHEMA> | undefined,
): Readonly<Partial<Record<CognitiveHealthDimension, CognitiveObservationInput>>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const out: Partial<Record<CognitiveHealthDimension, CognitiveObservationInput>> = {};
  for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
    const entry = raw[dim];
    if (entry !== undefined) {
      out[dim] = {
        sampleCount: entry.sampleCount,
        scoreBps: entry.scoreBps,
      };
    }
  }
  return out;
}

function normalizeFallbackTargets(
  raw: readonly z.infer<typeof FALLBACK_TARGET_SCHEMA>[] | undefined,
): readonly ContinuityFallbackTarget[] {
  if (raw === undefined) {
    return [];
  }
  return raw.map((item) => ({
    targetKey: item.targetKey,
    providerKey: item.providerKey,
    failoverMode: item.failoverMode,
    ...(item.accountId !== undefined ? { accountId: item.accountId } : {}),
    ...(item.region !== undefined ? { region: item.region } : {}),
    ...(item.maxLatencyMs !== undefined ? { maxLatencyMs: item.maxLatencyMs } : {}),
  }));
}

/**
 * Registers M5 Control Plane HTTP routes (`/api/maturity/*`, `/api/debt/*`, `/api/continuity/*`).
 * Delegates 100% of reads and writes through `@opc/operations` and `@opc/kernel` `CommandBus` (zero raw SQL).
 */
export function registerMaturityRoutes(
  app: FastifyInstance,
  options: RegisterMaturityRoutesOptions,
): void {
  const { pool, bus } = options;

  // ============================================================================
  // A. Maturity & SLO Windows (/api/maturity/*)
  // ============================================================================

  app.post('/api/maturity/windows', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(REGISTER_WINDOW_BODY_SCHEMA, request.body, 'window payload');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const thresholds = normalizeCognitiveThresholds(body.objectives.cognitiveThresholds);
    const objectives: OperationWindowObjectives = {
      minRequiredSamples: body.objectives.minRequiredSamples,
      sloTargetSuccessBps: body.objectives.sloTargetSuccessBps,
      maxUnknownRateBps: body.objectives.maxUnknownRateBps,
      maxP95Ms: body.objectives.maxP95Ms,
      maxRpoMs: body.objectives.maxRpoMs,
      maxRtoMs: body.objectives.maxRtoMs,
      ...(thresholds !== undefined ? { cognitiveThresholds: thresholds } : {}),
    };

    const execResult = await registerOperationWindow(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.windowId !== undefined ? { windowId: operationWindowId(body.windowId) } : {}),
      name: body.name,
      businessScope: body.businessScope,
      windowDays: body.windowDays,
      baselineRef: body.baselineRef,
      metricPolicyVersion: body.metricPolicyVersion,
      objectives,
      ownerPrincipalId: principalId(body.ownerPrincipalId),
      evaluatorPrincipalId: principalId(body.evaluatorPrincipalId),
      ...(body.startImmediately !== undefined ? { startImmediately: body.startImmediately } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/maturity/windows', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_WINDOWS_QUERY_SCHEMA, request.query, 'window query');
    const execResult = await listOperationWindows(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ windows: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/maturity/windows/:windowId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(WINDOW_ID_PARAM_SCHEMA, request.params, 'windowId parameter');
    const body = parseWithZod(
      TRANSITION_WINDOW_BODY_SCHEMA,
      request.body,
      'window transition payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionOperationWindow(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      windowId: operationWindowId(params.windowId),
      expectedVersion: body.expectedVersion,
      nextStatus: body.nextStatus,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/maturity/windows/:windowId/snapshots', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(WINDOW_ID_PARAM_SCHEMA, request.params, 'windowId parameter');
    const body = parseWithZod(
      CAPTURE_SNAPSHOT_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'SLO snapshot capture payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const cognitiveObservations = normalizeCognitiveObservations(body.cognitiveObservations);

    const execResult = await captureSloObservationSnapshot(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      windowId: operationWindowId(params.windowId),
      ...(body.snapshotId !== undefined ? { snapshotId: sloSnapshotId(body.snapshotId) } : {}),
      ...(body.cutoffAt !== undefined ? { cutoffAt: body.cutoffAt } : {}),
      ...(body.allHardGatesPassed !== undefined
        ? { allHardGatesPassed: body.allHardGatesPassed }
        : {}),
      ...(body.extraHumanMinutes !== undefined
        ? { extraHumanMinutes: body.extraHumanMinutes }
        : {}),
      ...(cognitiveObservations !== undefined ? { cognitiveObservations } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/maturity/snapshots', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_SNAPSHOTS_QUERY_SCHEMA, request.query, 'snapshot query');
    const execResult = await listSloSnapshots(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.windowId !== undefined ? { windowId: operationWindowId(query.windowId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ snapshots: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/maturity/windows/:windowId/retrospectives', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(WINDOW_ID_PARAM_SCHEMA, request.params, 'windowId parameter');
    const body = parseWithZod(
      RECORD_RETROSPECTIVE_BODY_SCHEMA,
      request.body,
      'operational retrospective payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordOperationalRetrospective(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.retrospectiveId !== undefined
        ? { retrospectiveId: retrospectiveId(body.retrospectiveId) }
        : {}),
      windowId: operationWindowId(params.windowId),
      snapshotId: sloSnapshotId(body.snapshotId),
      verdict: body.verdict,
      findings: body.findings ?? [],
      proposalRefs: body.proposalRefs ?? [],
      evidenceRefs: body.evidenceRefs ?? [],
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/maturity/retrospectives', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_RETROSPECTIVES_QUERY_SCHEMA,
      request.query,
      'retrospective query',
    );
    const execResult = await listRetrospectives(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.windowId !== undefined ? { windowId: operationWindowId(query.windowId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ retrospectives: serializeJsonSafe(execResult.result) });
  });

  // ============================================================================
  // B. Asset Inventory, Tech Debt & Controlled Retirement (/api/debt/*)
  // ============================================================================

  app.post('/api/debt/items', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(REGISTER_TECH_DEBT_BODY_SCHEMA, request.body, 'tech debt payload');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerTechDebtItem(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.techDebtId !== undefined ? { techDebtId: techDebtId(body.techDebtId) } : {}),
      assetRef: body.assetRef,
      assetKind: body.assetKind,
      criticality: body.criticality,
      ownerPrincipalId: principalId(body.ownerPrincipalId),
      purpose: body.purpose,
      maintenanceCommitment: body.maintenanceCommitment,
      exitCriteria: body.exitCriteria,
      upkeepCostMicroUsd: body.upkeepCostMicroUsd,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/debt/items', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_TECH_DEBT_QUERY_SCHEMA, request.query, 'tech debt query');
    const execResult = await listTechDebtItems(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.criticality !== undefined ? { criticality: query.criticality } : {}),
      ...(query.assetRef !== undefined ? { assetRef: query.assetRef } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ items: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/debt/items/:techDebtId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(TECH_DEBT_ID_PARAM_SCHEMA, request.params, 'techDebtId parameter');
    const body = parseWithZod(
      TRANSITION_TECH_DEBT_BODY_SCHEMA,
      request.body,
      'tech debt transition payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionTechDebtItem(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      techDebtId: techDebtId(params.techDebtId),
      expectedVersion: body.expectedVersion,
      nextStatus: body.nextStatus,
      ...(body.upkeepCostMicroUsd !== undefined
        ? { upkeepCostMicroUsd: body.upkeepCostMicroUsd }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/debt/inventory', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    parseWithZod(EMPTY_QUERY_SCHEMA, request.query, 'asset inventory query');
    const execResult = await buildAssetInventoryHealth(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
    });
    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/debt/retirements/evaluate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      EVALUATE_RETIREMENT_BODY_SCHEMA,
      request.body,
      'retirement evaluation payload',
    );

    const execResult = await evaluateAssetRetirementReadiness(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      assetRef: body.assetRef,
      assetKind: body.assetKind,
      criticality: body.criticality,
      ...(body.explicitCriticalOverrideApproval !== undefined
        ? { explicitCriticalOverrideApproval: body.explicitCriticalOverrideApproval }
        : {}),
      ...(body.criticalOverrideReason !== undefined
        ? { criticalOverrideReason: body.criticalOverrideReason }
        : {}),
      ...(body.unknownDependenciesCount !== undefined
        ? { unknownDependenciesCount: body.unknownDependenciesCount }
        : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/debt/retirements/execute', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      EXECUTE_RETIREMENT_BODY_SCHEMA,
      request.body,
      'retirement execution payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await executeControlledAssetRetirement(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.retirementId !== undefined
        ? { retirementId: assetRetirementId(body.retirementId) }
        : {}),
      assetRef: body.assetRef,
      assetKind: body.assetKind,
      criticality: body.criticality,
      ...(body.replacementRef !== undefined ? { replacementRef: body.replacementRef } : {}),
      reason: body.reason,
      ...(body.explicitCriticalOverrideApproval !== undefined
        ? { explicitCriticalOverrideApproval: body.explicitCriticalOverrideApproval }
        : {}),
      ...(body.criticalOverrideReason !== undefined
        ? { criticalOverrideReason: body.criticalOverrideReason }
        : {}),
      ...(body.unknownDependenciesCount !== undefined
        ? { unknownDependenciesCount: body.unknownDependenciesCount }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/debt/retirements/restore', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RESTORE_RETIREMENT_BODY_SCHEMA,
      request.body,
      'retirement restore payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await restorePriorAssetVersion(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.retirementId !== undefined
        ? { retirementId: assetRetirementId(body.retirementId) }
        : {}),
      assetRef: body.assetRef,
      assetKind: body.assetKind,
      priorRef: body.priorRef,
      approvedReplacementReleaseRef: body.approvedReplacementReleaseRef,
      reason: body.reason,
      ...(body.criticality !== undefined ? { criticality: body.criticality } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/debt/retirements', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_RETIREMENTS_QUERY_SCHEMA, request.query, 'retirements query');
    const execResult = await listAssetRetirements(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.assetRef !== undefined ? { assetRef: query.assetRef } : {}),
      ...(query.decision !== undefined ? { decision: query.decision } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ retirements: serializeJsonSafe(execResult.result) });
  });

  // ============================================================================
  // C. Provider Continuity & 5-Tier Degradation (/api/continuity/*)
  // ============================================================================

  app.post('/api/continuity/plans', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_CONTINUITY_PLAN_BODY_SCHEMA,
      request.body,
      'continuity plan payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerContinuityPlan(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.planId !== undefined ? { planId: continuityPlanId(body.planId) } : {}),
      providerKey: body.providerKey,
      primaryAccountId: body.primaryAccountId,
      fallbackTargets: normalizeFallbackTargets(body.fallbackTargets),
      ...(body.degradationTier !== undefined ? { degradationTier: body.degradationTier } : {}),
      max429BackoffMs: body.max429BackoffMs,
      emergencyReserveSlots: body.emergencyReserveSlots,
      agingThresholdSeconds: body.agingThresholdSeconds,
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/continuity/plans', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_CONTINUITY_PLANS_QUERY_SCHEMA,
      request.query,
      'continuity plans query',
    );
    const execResult = await listContinuityPlans(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.providerKey !== undefined ? { providerKey: query.providerKey } : {}),
      ...(query.degradationTier !== undefined ? { degradationTier: query.degradationTier } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ plans: serializeJsonSafe(execResult.result) });
  });

  app.post('/api/continuity/plans/:planId/degradation', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PLAN_ID_PARAM_SCHEMA, request.params, 'planId parameter');
    const body = parseWithZod(
      TRANSITION_DEGRADATION_BODY_SCHEMA,
      request.body,
      'degradation transition payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionDegradationTier(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.eventId !== undefined ? { eventId: degradationEventId(body.eventId) } : {}),
      planId: continuityPlanId(params.planId),
      expectedVersion: body.expectedVersion,
      nextTier: body.nextTier,
      triggerReason: body.triggerReason,
      ...(body.failureCause !== undefined ? { failureCause: body.failureCause } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/continuity/plans/:planId/drills', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PLAN_ID_PARAM_SCHEMA, request.params, 'planId parameter');
    const body = parseWithZod(
      EXECUTE_CONTINUITY_DRILL_BODY_SCHEMA,
      request.body,
      'continuity drill payload',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    // B3 F-002: Pass primary and fallback model gateways distinctly; NEVER substitute
    // the ordinary primary modelGateway as fallbackModelGateway.
    const primaryModelGateway =
      options.continuityDeps?.primaryModelGateway ?? options.modelGateway;
    const fallbackModelGateway =
      options.continuityDeps?.fallbackModelGateway ?? options.fallbackModelGateway;
    const mcpGateway = options.continuityDeps?.mcpGateway ?? options.mcpGateway;

    const drillRuntimeDeps: ContinuityDrillRuntimeDeps | undefined =
      primaryModelGateway !== undefined ||
      fallbackModelGateway !== undefined ||
      mcpGateway !== undefined
        ? {
            ...(primaryModelGateway !== undefined ? { primaryModelGateway } : {}),
            ...(fallbackModelGateway !== undefined ? { fallbackModelGateway } : {}),
            ...(mcpGateway !== undefined ? { mcpGateway } : {}),
          }
        : undefined;

    const execResult = await executeProviderContinuityDrill(
      bus,
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        ...(body.drillId !== undefined ? { drillId: continuityDrillId(body.drillId) } : {}),
        planId: continuityPlanId(params.planId),
        drillKind: body.drillKind,
        failureCause: body.failureCause,
        requestedFailoverMode: body.requestedFailoverMode,
        accountSwitchAttempted: body.accountSwitchAttempted,
        ...(body.capabilityEscalationAttempted !== undefined
          ? { capabilityEscalationAttempted: body.capabilityEscalationAttempted }
          : {}),
        ...(body.retryUnknownAttempted !== undefined
          ? { retryUnknownAttempted: body.retryUnknownAttempted }
          : {}),
        ...(body.simulatedUnknownActionCount !== undefined
          ? { simulatedUnknownActionCount: body.simulatedUnknownActionCount }
          : {}),
        sourceCounters: body.sourceCounters,
        targetCounters: body.targetCounters,
        sourceLeaseRef: body.sourceLeaseRef,
        targetLeaseRef: body.targetLeaseRef,
        sourceManifestRef: body.sourceManifestRef,
        targetManifestRef: body.targetManifestRef,
        ...(body.nativeResumeContext !== undefined
          ? { nativeResumeContext: body.nativeResumeContext }
          : {}),
        ...(body.mcpContext !== undefined ? { mcpContext: body.mcpContext } : {}),
        ...(body.backoffMs !== undefined ? { backoffMs: body.backoffMs } : {}),
        ...(body.fairAgingCandidates !== undefined
          ? { fairAgingCandidates: body.fairAgingCandidates }
          : {}),
        ...(body.workerPrincipalId !== undefined
          ? { workerPrincipalId: principalId(body.workerPrincipalId) }
          : {}),
        ...(body.drainedWorkerPrincipalId !== undefined
          ? { drainedWorkerPrincipalId: principalId(body.drainedWorkerPrincipalId) }
          : {}),
        ...(body.drainWorker !== undefined ? { drainWorker: body.drainWorker } : {}),
        ...(body.applyDegradationTier !== undefined
          ? { applyDegradationTier: body.applyDegradationTier }
          : {}),
        ...(body.checkpointId !== undefined ? { checkpointId: body.checkpointId } : {}),
        ...(body.affectedStepId !== undefined
          ? { affectedStepId: stepId(body.affectedStepId) }
          : {}),
        ...(body.affectedRunId !== undefined
          ? { affectedRunId: runId(body.affectedRunId) }
          : {}),
        ...(body.unknownAttemptId !== undefined
          ? { unknownAttemptId: body.unknownAttemptId }
          : {}),
        ...(body.previousMcpGeneration !== undefined
          ? { previousMcpGeneration: body.previousMcpGeneration }
          : {}),
        ...(body.currentMcpGeneration !== undefined
          ? { currentMcpGeneration: body.currentMcpGeneration }
          : {}),
      },
      drillRuntimeDeps,
    );

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/continuity/drills', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_CONTINUITY_DRILLS_QUERY_SCHEMA,
      request.query,
      'continuity drills query',
    );
    const execResult = await listContinuityDrills(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.planId !== undefined ? { planId: continuityPlanId(query.planId) } : {}),
      ...(query.drillKind !== undefined ? { drillKind: query.drillKind } : {}),
      ...(query.verdict !== undefined ? { verdict: query.verdict } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send({ drills: serializeJsonSafe(execResult.result) });
  });

  app.get('/api/continuity/degradation', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      GET_DEGRADATION_STATE_QUERY_SCHEMA,
      request.query,
      'degradation state query',
    );
    const execResult = await getCurrentDegradationState(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.planId !== undefined ? { planId: continuityPlanId(query.planId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });
}
