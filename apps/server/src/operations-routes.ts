import {
  ATTENTION_ITEM_STATUSES,
  ATTENTION_PRIORITIES,
  BREAKPOINT_POINTS,
  COHORT_OUTCOME_STATUSES,
  COMMERCIAL_FACT_KINDS,
  COMMITMENT_STATUSES,
  FULFILLMENT_VERDICTS,
  PROACTIVE_MISFIRE_POLICIES,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  RECONCILIATION_STATUSES,
  REPLAY_CALL_OUTCOMES,
  REPLAY_MODES,
  SUPPORT_CASE_STATUSES,
  type DrReconciliationFeed,
  type NonCorrectionFactKind,
  type RecoveryGuards,
  type ReplayTraceCall,
} from '@opc/domain';
import type { LocalArtifactStore } from '@opc/gateway';
import type { CommandBus } from '@opc/kernel';
import {
  acceptFulfillment,
  authorizeCustomerCommitment,
  createProduct,
  createProject,
  createVerifiedBackupSnapshot,
  enqueueAttentionItem,
  evaluateArtifactGcPlan,
  executeDisasterRecoveryDrill,
  getAttentionInbox,
  getPerformanceAttributionView,
  getRevenueFiveStateSummary,
  listBackupSnapshots,
  listCommercialFacts,
  listCustomerCommitments,
  listInitiativeMissions,
  listProducts,
  listProjects,
  listRecoveryDrills,
  listSupportCases,
  markAttentionItemState,
  observeOrderRef,
  openSupportCase,
  proposeEstimatedRevenue,
  publishInitiativePolicy,
  publishProductVersion,
  reconcileCommercialFact,
  recordCommercialFact,
  recordFulfillment,
  recordProactiveEventOccurrence,
  registerCustomerRef,
  runOfflineReplayDebug,
  scanProactiveUtcSlot,
  toggleInitiativeHead,
  transitionCustomerCommitment,
  transitionProduct,
  transitionProject,
  transitionSupportCase,
  updateAttentionSilencePolicy,
  bindInitiativeTask,
  type ReconciledFeedCutInput,
  type ReplayBreakpointInput,
} from '@opc/operations';
import {
  OpcError,
  attentionItemId,
  backupSnapshotId,
  commercialFactId,
  commercialReconciliationId,
  commitmentId,
  customerRefId,
  envelopeId,
  fulfillmentAcceptanceId,
  fulfillmentId,
  memoryId,
  missionId,
  orderRefId,
  orgId,
  principalId,
  productId,
  projectId,
  recoveryDrillId,
  supportCaseId,
  taskId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  BOOLEAN_QUERY_SCHEMA,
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

export interface RegisterOperationsRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore;
}

const CURRENCY_CODE_SCHEMA = z
  .string()
  .regex(/^[A-Z]{3}$/, 'currency must be a 3-letter uppercase ISO currency code');

const NON_CORRECTION_FACT_KINDS = [
  'ESTIMATED',
  'ORDER',
  'REVENUE',
  'CASH_IN',
  'CASH_OUT',
  'COST',
  'REFUND',
  'RECEIVABLE',
  'PAYABLE',
] as const satisfies readonly NonCorrectionFactKind[];

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_UNKNOWN_RECORD_SCHEMA = z.record(z.unknown()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key '${key}'`,
      });
    }
  }
});

const SAFE_GENERATION_MAP_SCHEMA = z
  .record(z.number().int().positive())
  .superRefine((obj, ctx) => {
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (FORBIDDEN_MAP_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Forbidden reserved key '${key}'`,
        });
      }
      if (!z.string().uuid().safeParse(key).success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `expectedGenerationByArtifactId key '${key}' must be a UUID`,
        });
      }
    }
  });

const PROJECT_ID_PARAM_SCHEMA = z.object({ projectId: z.string().uuid() }).strict();
const PRODUCT_ID_PARAM_SCHEMA = z.object({ productId: z.string().uuid() }).strict();
const COMMITMENT_ID_PARAM_SCHEMA = z.object({ commitmentId: z.string().uuid() }).strict();
const FULFILLMENT_ID_PARAM_SCHEMA = z.object({ fulfillmentId: z.string().uuid() }).strict();
const CASE_ID_PARAM_SCHEMA = z.object({ caseId: z.string().uuid() }).strict();
const FACT_ID_PARAM_SCHEMA = z.object({ factId: z.string().uuid() }).strict();
const MISSION_ID_PARAM_SCHEMA = z.object({ missionId: z.string().uuid() }).strict();
const ITEM_ID_PARAM_SCHEMA = z.object({ itemId: z.string().uuid() }).strict();

// --- Commercial Schemas ---

const LIST_PROJECTS_QUERY_SCHEMA = z
  .object({
    state: z.enum(PROJECT_STATUSES).optional(),
    ownerPrincipalId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const CREATE_PROJECT_BODY_SCHEMA = z
  .object({
    projectId: z.string().uuid().optional(),
    ownerPrincipalId: z.string().uuid().optional(),
    name: z.string().trim().min(1),
    goalRef: z.string().trim().min(1),
    acceptanceRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TRANSITION_PROJECT_BODY_SCHEMA = z
  .object({
    targetState: z.enum(PROJECT_STATUSES),
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_PRODUCTS_QUERY_SCHEMA = z
  .object({
    state: z.enum(PRODUCT_STATUSES).optional(),
    ownerPrincipalId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const CREATE_PRODUCT_BODY_SCHEMA = z
  .object({
    productId: z.string().uuid().optional(),
    ownerPrincipalId: z.string().uuid().optional(),
    name: z.string().trim().min(1),
    maintenanceRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const PUBLISH_PRODUCT_VERSION_BODY_SCHEMA = z
  .object({
    artifactVersionId: z.string().uuid().nullable().optional(),
    releaseDecisionRef: z.string().trim().min(1),
    verificationRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TRANSITION_PRODUCT_BODY_SCHEMA = z
  .object({
    targetState: z.enum(PRODUCT_STATUSES),
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const REGISTER_CUSTOMER_BODY_SCHEMA = z
  .object({
    customerId: z.string().uuid().optional(),
    provider: z.string().trim().min(1),
    providerAccount: z.string().trim().min(1),
    externalKey: z.string().trim().min(1),
    displayName: z.string().trim().min(1),
    rightsRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const OBSERVE_ORDER_BODY_SCHEMA = z
  .object({
    orderId: z.string().uuid().optional(),
    customerId: z.string().uuid(),
    provider: z.string().trim().min(1),
    providerAccount: z.string().trim().min(1),
    externalKey: z.string().trim().min(1),
    currency: CURRENCY_CODE_SCHEMA,
    currencyExponent: z.number().int().min(0).max(9).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COMMITMENTS_QUERY_SCHEMA = z
  .object({
    customerId: z.string().uuid().optional(),
    productId: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
    state: z.enum(COMMITMENT_STATUSES).optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const AUTHORIZE_COMMITMENT_BODY_SCHEMA = z
  .object({
    commitmentId: z.string().uuid().optional(),
    customerId: z.string().uuid(),
    orderId: z.string().uuid(),
    productId: z.string().uuid(),
    productVersion: z.number().int().positive(),
    ownerPrincipalId: z.string().uuid().optional(),
    scopeRef: z.string().trim().min(1),
    requiredScopeParts: z.array(z.string().trim().min(1)).optional(),
    acceptanceRef: z.string().trim().min(1),
    authorizationRef: z.string().trim().min(1),
    deadlineIso: z.string().trim().min(1).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TRANSITION_COMMITMENT_BODY_SCHEMA = z
  .object({
    targetState: z.enum(COMMITMENT_STATUSES),
    expectedVersion: z.number().int().positive(),
    successorCommitmentId: z.string().uuid().nullable().optional(),
    transferEvidenceRef: z.string().trim().min(1).nullable().optional(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECORD_FULFILLMENT_BODY_SCHEMA = z
  .object({
    fulfillmentId: z.string().uuid().optional(),
    artifactVersionId: z.string().uuid().nullable().optional(),
    evidenceRef: z.string().trim().min(1),
    scopePartRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const ACCEPT_FULFILLMENT_BODY_SCHEMA = z
  .object({
    acceptanceId: z.string().uuid().optional(),
    commitmentId: z.string().uuid().optional(),
    verdict: z.enum(FULFILLMENT_VERDICTS),
    evidenceRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_SUPPORT_CASES_QUERY_SCHEMA = z
  .object({
    customerId: z.string().uuid().optional(),
    commitmentId: z.string().uuid().optional(),
    state: z.enum(SUPPORT_CASE_STATUSES).optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const OPEN_SUPPORT_CASE_BODY_SCHEMA = z
  .object({
    caseId: z.string().uuid().optional(),
    customerId: z.string().uuid(),
    commitmentId: z.string().uuid(),
    ownerPrincipalId: z.string().uuid().optional(),
    summary: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TRANSITION_SUPPORT_CASE_BODY_SCHEMA = z
  .object({
    targetState: z.enum(SUPPORT_CASE_STATUSES),
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

// --- Revenue & Attribution Schemas ---

const PROPOSE_ESTIMATE_BODY_SCHEMA = z
  .object({
    factId: z.string().uuid().optional(),
    provider: z.string().trim().min(1),
    providerAccount: z.string().trim().min(1),
    eventKey: z.string().trim().min(1),
    amountMinor: SIGNED_BIGINT_INPUT_SCHEMA,
    currency: CURRENCY_CODE_SCHEMA,
    currencyExponent: z.number().int().min(0).max(9).optional(),
    orderId: z.string().uuid().nullable().optional(),
    evidenceRef: z.string().trim().min(1),
    occurredAtIso: z.string().trim().min(1).optional(),
    payloadHash: SHA256_HEX_SCHEMA.optional(),
    payload: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COMMERCIAL_FACTS_QUERY_SCHEMA = z
  .object({
    kind: z.enum(COMMERCIAL_FACT_KINDS).optional(),
    currency: CURRENCY_CODE_SCHEMA.optional(),
    orderId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const RECORD_COMMERCIAL_FACT_BODY_SCHEMA = z
  .object({
    factId: z.string().uuid().optional(),
    provider: z.string().trim().min(1),
    providerAccount: z.string().trim().min(1),
    eventKey: z.string().trim().min(1),
    kind: z.enum(COMMERCIAL_FACT_KINDS),
    amountMinor: SIGNED_BIGINT_INPUT_SCHEMA,
    currency: CURRENCY_CODE_SCHEMA,
    currencyExponent: z.number().int().min(0).max(9).optional(),
    orderId: z.string().uuid().nullable().optional(),
    correctsId: z.string().uuid().nullable().optional(),
    targetKind: z.enum(NON_CORRECTION_FACT_KINDS).nullable().optional(),
    evidenceRef: z.string().trim().min(1),
    occurredAtIso: z.string().trim().min(1).optional(),
    payloadHash: SHA256_HEX_SCHEMA.optional(),
    payload: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    enforceOrderRefundBound: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECONCILE_FACT_BODY_SCHEMA = z
  .object({
    reconciliationId: z.string().uuid().optional(),
    status: z.enum(RECONCILIATION_STATUSES),
    evidenceRef: z.string().trim().min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const REVENUE_SUMMARY_QUERY_SCHEMA = z
  .object({
    currency: CURRENCY_CODE_SCHEMA.optional(),
    filterToCurrency: BOOLEAN_QUERY_SCHEMA.optional(),
    requireSingleCurrency: BOOLEAN_QUERY_SCHEMA.optional(),
    orderId: z.string().uuid().optional(),
    fromOccurredAtIso: z.string().trim().min(1).optional(),
    toOccurredAtIso: z.string().trim().min(1).optional(),
  })
  .strict();

const ATTRIBUTION_BODY_SCHEMA = z
  .object({
    currency: CURRENCY_CODE_SCHEMA.optional(),
    filterToCurrency: z.boolean().optional(),
    requireSingleCurrency: z.boolean().optional(),
    orderId: z.string().uuid().optional(),
    fromOccurredAtIso: z.string().trim().min(1).optional(),
    toOccurredAtIso: z.string().trim().min(1).optional(),
    costToAllocateMinor: SIGNED_BIGINT_INPUT_SCHEMA.optional(),
    sharedCostMinor: SIGNED_BIGINT_INPUT_SCHEMA.optional(),
    allocationWeights: z
      .array(
        z
          .object({
            consumerId: z.string().trim().min(1),
            weight: SIGNED_BIGINT_INPUT_SCHEMA,
          })
          .strict(),
      )
      .max(4096)
      .optional(),
    frozenCohort: z
      .object({
        expectedIds: z.array(z.string().trim().min(1)),
        outcomes: z.array(
          z
            .object({
              id: z.string().trim().min(1),
              status: z.enum(COHORT_OUTCOME_STATUSES),
            })
            .strict(),
        ),
        costIds: z.array(z.string().trim().min(1)),
        costs: z
          .array(
            z
              .object({
                id: z.string().trim().min(1),
                amountMinor: SIGNED_BIGINT_INPUT_SCHEMA.nullable(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    frozenTaskCohort: z
      .object({
        expectedTaskIds: z.array(z.string().uuid()),
        costIds: z.array(z.string().trim().min(1)).optional(),
        unresolvedCostIds: z.array(z.string().trim().min(1)).optional(),
      })
      .strict()
      .optional(),
    slotWindow: z
      .object({
        windowStartMs: z.number().int().nonnegative(),
        windowEndMs: z.number().int().nonnegative(),
        segments: z
          .array(
            z
              .object({
                startMs: z.number().int().nonnegative(),
                endMs: z.number().int().nonnegative(),
                capacity: z.number().int().nonnegative(),
                occupied: z.number().int().nonnegative(),
                unknown: z.number().int().nonnegative(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    humanMinutes: z.number().int().nonnegative().optional(),
  })
  .strict();

// --- Proactive & Attention Schemas ---

const LIST_MISSIONS_QUERY_SCHEMA = z
  .object({
    missionId: z.string().uuid().optional(),
    enabled: BOOLEAN_QUERY_SCHEMA.optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const PUBLISH_POLICY_BODY_SCHEMA = z
  .object({
    missionId: z.string().uuid().optional(),
    ownerPrincipalId: z.string().uuid().optional(),
    goalRef: z.string().trim().min(1),
    triggerRef: z.string().trim().min(1),
    budgetRef: z.string().trim().min(1),
    approvalRef: z.string().trim().min(1),
    contentHash: SHA256_HEX_SCHEMA.optional(),
    validFromIso: z.string().trim().min(1),
    validUntilIso: z.string().trim().min(1),
    anchorAtIso: z.string().trim().min(1),
    intervalSeconds: z.number().int().positive(),
    graceSeconds: z.number().int().nonnegative(),
    misfirePolicy: z.enum(PROACTIVE_MISFIRE_POLICIES),
    maxPerWindow: z.number().int().nonnegative(),
    windowSeconds: z.number().int().positive(),
    cooldownSeconds: z.number().int().nonnegative(),
    maxDepth: z.number().int().nonnegative(),
    activateRevision: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const TOGGLE_MISSION_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().nonnegative(),
    enabled: z.boolean(),
    targetRevision: z.number().int().positive().optional(),
    watermarkIso: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const SCAN_MISSION_BODY_SCHEMA = z
  .object({
    nowIso: z.string().trim().min(1).optional(),
    sourceDepth: z.number().int().nonnegative().optional(),
    lineageAncestryMissionIds: z.array(z.string().uuid()).optional(),
    missionInAncestry: z.boolean().optional(),
    currentAuthorized: z.boolean().optional(),
    goalCurrent: z.boolean().optional(),
    budgetAvailable: z.boolean().optional(),
    evidenceRef: z.string().trim().min(1).optional(),
    payload: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    payloadHash: SHA256_HEX_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RECORD_PROACTIVE_EVENT_BODY_SCHEMA = z
  .object({
    eventId: z.string().uuid(),
    nowIso: z.string().trim().min(1).optional(),
    sourceDepth: z.number().int().nonnegative().optional(),
    lineageAncestryMissionIds: z.array(z.string().uuid()).optional(),
    missionInAncestry: z.boolean().optional(),
    currentAuthorized: z.boolean().optional(),
    goalCurrent: z.boolean().optional(),
    budgetAvailable: z.boolean().optional(),
    evidenceRef: z.string().trim().min(1).optional(),
    payload: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    payloadHash: SHA256_HEX_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const BIND_INITIATIVE_TASK_BODY_SCHEMA = z
  .object({
    occurrenceKey: z.string().trim().min(1),
    approvalRef: z.string().trim().min(1),
    taskId: z.string().uuid().optional(),
    orgId: z.string().uuid().nullable().optional(),
    envelopeId: z.string().uuid().nullable().optional(),
    title: z.string().trim().min(1).optional(),
    goal: z.string().trim().min(1).optional(),
    acceptanceCriteria: z.array(z.unknown()).optional(),
    priority: z.number().int().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const ATTENTION_INBOX_QUERY_SCHEMA = z
  .object({
    recipientPrincipalId: z.string().uuid().optional(),
    status: z.enum(ATTENTION_ITEM_STATUSES).optional(),
    category: z.string().trim().min(1).optional(),
    includeSilenced: BOOLEAN_QUERY_SCHEMA.optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const ENQUEUE_ATTENTION_ITEM_BODY_SCHEMA = z
  .object({
    itemId: z.string().uuid().optional(),
    recipientPrincipalId: z.string().uuid(),
    sourceOrgId: z.string().uuid().nullable().optional(),
    category: z.string().trim().min(1),
    priority: z.enum(ATTENTION_PRIORITIES),
    decisionRef: z.string().trim().min(1).nullable().optional(),
    paramsHash: SHA256_HEX_SCHEMA.optional(),
    params: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    dedupKey: z.string().trim().min(1),
    title: z.string().trim().min(1),
    evidence: SAFE_UNKNOWN_RECORD_SCHEMA.optional(),
    options: z.array(z.unknown()).optional(),
    recommendation: z.string().trim().min(1).optional(),
    ignoredConsequence: z.string().trim().min(1).optional(),
    humanMinutesEstimate: z.number().int().nonnegative().optional(),
    defaultAuthorizedBehavior: z.string().trim().min(1).optional(),
    deadlineIso: z.string().trim().min(1).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const UPDATE_ATTENTION_PREFERENCES_BODY_SCHEMA = z
  .object({
    principalId: z.string().uuid().optional(),
    silencedPriorities: z.array(z.string().trim().min(1)),
    digestBatchWindowSeconds: z.number().int().nonnegative().optional(),
    expectedVersion: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const MARK_ATTENTION_ITEM_STATE_BODY_SCHEMA = z
  .object({
    targetState: z.enum(['READ', 'ACKNOWLEDGED', 'DISMISSED'] as const),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

// --- Replay & DR Schemas ---

const REPLAY_TRACE_CALL_SCHEMA = z
  .object({
    tick: z.number().int().nonnegative(),
    key: z.string().trim().min(1),
    operation: z.string().trim().min(1),
    target: z.string().trim().min(1),
    requestHash: z.string().trim().min(1),
    outcome: z.enum(REPLAY_CALL_OUTCOMES),
    resultHash: z.string().trim().min(1).optional(),
  })
  .strict();

const RUN_REPLAY_BODY_SCHEMA = z
  .object({
    mode: z.enum(REPLAY_MODES).optional(),
    fromIso: z.string().trim().min(1).optional(),
    eventCutoffIso: z.string().trim().min(1).optional(),
    targetPrincipalId: z.string().uuid().optional(),
    operations: z.array(z.string().trim().min(1)).min(1).optional(),
    limit: z.number().int().positive().max(5000).optional(),
    breakpoint: z
      .object({
        point: z.enum(BREAKPOINT_POINTS),
        checkpointId: z.string().uuid().optional(),
        checkpointVerified: z.boolean().optional(),
        currentAuthorized: z.boolean().optional(),
        leaseLive: z.boolean().optional(),
        openGateway: z.boolean().optional(),
        unknownEffect: z.boolean().optional(),
      })
      .strict()
      .optional(),
    expectedFixtureCalls: z.array(REPLAY_TRACE_CALL_SCHEMA).optional(),
    observedCalls: z.array(REPLAY_TRACE_CALL_SCHEMA).optional(),
    referencedMemoryIds: z.array(z.string().uuid()).optional(),
    referencedSourceRefs: z.array(z.string().trim().min(1)).optional(),
    inspectReceiptMemoryRefs: z.boolean().optional(),
  })
  .strict();

const LIST_BACKUPS_QUERY_SCHEMA = z
  .object({
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const CREATE_BACKUP_BODY_SCHEMA = z
  .object({
    snapshotId: z.string().uuid().optional(),
    logicalIdPrefix: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const FEED_CUT_OVERRIDE_SCHEMA = z
  .object({
    reconciled: z.boolean(),
    sha256: SHA256_HEX_SCHEMA.optional(),
    unresolvedCount: z.number().int().nonnegative().optional(),
    note: z.string().trim().min(1).optional(),
  })
  .strict();

const EXECUTE_DR_DRILL_BODY_SCHEMA = z
  .object({
    drillId: z.string().uuid().optional(),
    backupSnapshotId: z.string().uuid(),
    externalAnchorEpoch: z.number().int().nonnegative(),
    reconciliationInventoryRef: z.string().trim().min(1),
    approvalRef: z.string().trim().min(1).optional(),
    approved: z.boolean().optional(),
    fenceOldSite: z.boolean().optional(),
    guards: z
      .object({
        oldSiteFenced: z.boolean().optional(),
        externalAnchorCurrent: z.boolean().optional(),
        objectsVerified: z.boolean().optional(),
        currentPolicyVerified: z.boolean().optional(),
        occupancyReconciled: z.boolean().optional(),
        unknownIsolated: z.boolean().optional(),
        approved: z.boolean().optional(),
      })
      .strict()
      .optional(),
    reconciledFeedCuts: z
      .object({
        revocations_deletions: FEED_CUT_OVERRIDE_SCHEMA.optional(),
        approval_idempotency: FEED_CUT_OVERRIDE_SCHEMA.optional(),
        actions: FEED_CUT_OVERRIDE_SCHEMA.optional(),
        usage: FEED_CUT_OVERRIDE_SCHEMA.optional(),
        request_resources: FEED_CUT_OVERRIDE_SCHEMA.optional(),
        responsibilities: FEED_CUT_OVERRIDE_SCHEMA.optional(),
      })
      .strict()
      .optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_DRILLS_QUERY_SCHEMA = z
  .object({
    backupSnapshotId: z.string().uuid().optional(),
    verdict: z.enum(['REARM_CANDIDATE', 'KEEP_STOPPED'] as const).optional(),
    limit: positiveIntQuerySchema(1000).optional(),
  })
  .strict();

const EVALUATE_GC_PLAN_BODY_SCHEMA = z
  .object({
    policyAllowed: z.boolean().optional(),
    deleteIdentityFenced: z.boolean().optional(),
    heldArtifactIds: z.array(z.string().uuid()).optional(),
    expectedGenerationByArtifactId: SAFE_GENERATION_MAP_SCHEMA.optional(),
    limit: z.number().int().positive().max(4096).optional(),
  })
  .strict();

function mapReplayTraceCalls(
  calls: readonly z.output<typeof REPLAY_TRACE_CALL_SCHEMA>[],
): readonly ReplayTraceCall[] {
  return calls.map((c) => ({
    tick: c.tick,
    key: c.key,
    operation: c.operation,
    target: c.target,
    requestHash: c.requestHash,
    outcome: c.outcome,
    ...(c.resultHash !== undefined ? { resultHash: c.resultHash } : {}),
  }));
}

function mapFeedCutInput(
  raw: z.output<typeof FEED_CUT_OVERRIDE_SCHEMA>,
): ReconciledFeedCutInput {
  return {
    reconciled: raw.reconciled,
    ...(raw.sha256 !== undefined ? { sha256: raw.sha256 } : {}),
    ...(raw.unresolvedCount !== undefined ? { unresolvedCount: raw.unresolvedCount } : {}),
    ...(raw.note !== undefined ? { note: raw.note } : {}),
  };
}

/**
 * Registers all Phase 4 M4 HTTP endpoints (`/api/business/*`, `/api/revenue/*`,
 * `/api/proactive/*`, `/api/attention/*`, `/api/replay/*`, `/api/dr/*`)
 * backed strictly by `@opc/operations` services with zero duplicated SQL.
 */
export function registerOperationsRoutes(
  app: FastifyInstance,
  options: RegisterOperationsRoutesOptions,
): void {
  const { pool, bus, artifactStore } = options;

  // ============================================================================
  // Commercial Operations (/api/business/*)
  // ============================================================================

  app.get('/api/business/projects', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_PROJECTS_QUERY_SCHEMA, request.query, 'projects query');

    const execResult = await listProjects(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(query.ownerPrincipalId) }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ projects: execResult.result }));
  });

  app.post('/api/business/projects', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(CREATE_PROJECT_BODY_SCHEMA, request.body, 'create project body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createProject(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.projectId !== undefined ? { projectId: projectId(body.projectId) } : {}),
      ...(body.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(body.ownerPrincipalId) }
        : {}),
      name: body.name,
      goalRef: body.goalRef,
      acceptanceRef: body.acceptanceRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/projects/:projectId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROJECT_ID_PARAM_SCHEMA, request.params, 'projectId param');
    const body = parseWithZod(
      TRANSITION_PROJECT_BODY_SCHEMA,
      request.body,
      'transition project body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionProject(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      projectId: projectId(params.projectId),
      targetState: body.targetState,
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/business/products', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_PRODUCTS_QUERY_SCHEMA, request.query, 'products query');

    const execResult = await listProducts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(query.ownerPrincipalId) }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ products: execResult.result }));
  });

  app.post('/api/business/products', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(CREATE_PRODUCT_BODY_SCHEMA, request.body, 'create product body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createProduct(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.productId !== undefined ? { productId: productId(body.productId) } : {}),
      ...(body.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(body.ownerPrincipalId) }
        : {}),
      name: body.name,
      maintenanceRef: body.maintenanceRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/products/:productId/versions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PRODUCT_ID_PARAM_SCHEMA, request.params, 'productId param');
    const body = parseWithZod(
      PUBLISH_PRODUCT_VERSION_BODY_SCHEMA,
      request.body,
      'publish product version body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await publishProductVersion(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      productId: productId(params.productId),
      ...(body.artifactVersionId !== undefined
        ? { artifactVersionId: body.artifactVersionId }
        : {}),
      releaseDecisionRef: body.releaseDecisionRef,
      verificationRef: body.verificationRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/products/:productId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PRODUCT_ID_PARAM_SCHEMA, request.params, 'productId param');
    const body = parseWithZod(
      TRANSITION_PRODUCT_BODY_SCHEMA,
      request.body,
      'transition product body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionProduct(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      productId: productId(params.productId),
      targetState: body.targetState,
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/business/customers', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_CUSTOMER_BODY_SCHEMA,
      request.body,
      'register customer body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerCustomerRef(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.customerId !== undefined ? { customerId: customerRefId(body.customerId) } : {}),
      provider: body.provider,
      providerAccount: body.providerAccount,
      externalKey: body.externalKey,
      displayName: body.displayName,
      rightsRef: body.rightsRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/orders', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(OBSERVE_ORDER_BODY_SCHEMA, request.body, 'observe order body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await observeOrderRef(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.orderId !== undefined ? { orderId: orderRefId(body.orderId) } : {}),
      customerId: customerRefId(body.customerId),
      provider: body.provider,
      providerAccount: body.providerAccount,
      externalKey: body.externalKey,
      currency: body.currency,
      ...(body.currencyExponent !== undefined
        ? { currencyExponent: body.currencyExponent }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/business/commitments', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_COMMITMENTS_QUERY_SCHEMA,
      request.query,
      'commitments query',
    );

    const execResult = await listCustomerCommitments(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.customerId !== undefined ? { customerId: customerRefId(query.customerId) } : {}),
      ...(query.productId !== undefined ? { productId: productId(query.productId) } : {}),
      ...(query.orderId !== undefined ? { orderId: orderRefId(query.orderId) } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ commitments: execResult.result }));
  });

  app.post('/api/business/commitments', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      AUTHORIZE_COMMITMENT_BODY_SCHEMA,
      request.body,
      'authorize commitment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await authorizeCustomerCommitment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.commitmentId !== undefined
        ? { commitmentId: commitmentId(body.commitmentId) }
        : {}),
      customerId: customerRefId(body.customerId),
      orderId: orderRefId(body.orderId),
      productId: productId(body.productId),
      productVersion: body.productVersion,
      ...(body.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(body.ownerPrincipalId) }
        : {}),
      scopeRef: body.scopeRef,
      ...(body.requiredScopeParts !== undefined
        ? { requiredScopeParts: body.requiredScopeParts }
        : {}),
      acceptanceRef: body.acceptanceRef,
      authorizationRef: body.authorizationRef,
      ...(body.deadlineIso !== undefined ? { deadlineIso: body.deadlineIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/commitments/:commitmentId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(COMMITMENT_ID_PARAM_SCHEMA, request.params, 'commitmentId param');
    const body = parseWithZod(
      TRANSITION_COMMITMENT_BODY_SCHEMA,
      request.body,
      'transition commitment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionCustomerCommitment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      commitmentId: commitmentId(params.commitmentId),
      targetState: body.targetState,
      expectedVersion: body.expectedVersion,
      ...(body.successorCommitmentId !== undefined
        ? {
            successorCommitmentId:
              body.successorCommitmentId !== null
                ? commitmentId(body.successorCommitmentId)
                : null,
          }
        : {}),
      ...(body.transferEvidenceRef !== undefined
        ? { transferEvidenceRef: body.transferEvidenceRef }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/business/commitments/:commitmentId/fulfillments', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(COMMITMENT_ID_PARAM_SCHEMA, request.params, 'commitmentId param');
    const body = parseWithZod(
      RECORD_FULFILLMENT_BODY_SCHEMA,
      request.body,
      'record fulfillment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordFulfillment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.fulfillmentId !== undefined
        ? { fulfillmentId: fulfillmentId(body.fulfillmentId) }
        : {}),
      commitmentId: commitmentId(params.commitmentId),
      ...(body.artifactVersionId !== undefined
        ? { artifactVersionId: body.artifactVersionId }
        : {}),
      evidenceRef: body.evidenceRef,
      scopePartRef: body.scopePartRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/fulfillments/:fulfillmentId/accept', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(
      FULFILLMENT_ID_PARAM_SCHEMA,
      request.params,
      'fulfillmentId param',
    );
    const body = parseWithZod(
      ACCEPT_FULFILLMENT_BODY_SCHEMA,
      request.body,
      'accept fulfillment body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await acceptFulfillment(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.acceptanceId !== undefined
        ? { acceptanceId: fulfillmentAcceptanceId(body.acceptanceId) }
        : {}),
      ...(body.commitmentId !== undefined
        ? { commitmentId: commitmentId(body.commitmentId) }
        : {}),
      fulfillmentId: fulfillmentId(params.fulfillmentId),
      verdict: body.verdict,
      evidenceRef: body.evidenceRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/business/support-cases', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_SUPPORT_CASES_QUERY_SCHEMA,
      request.query,
      'support cases query',
    );

    const execResult = await listSupportCases(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.customerId !== undefined ? { customerId: customerRefId(query.customerId) } : {}),
      ...(query.commitmentId !== undefined
        ? { commitmentId: commitmentId(query.commitmentId) }
        : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ supportCases: execResult.result }));
  });

  app.post('/api/business/support-cases', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      OPEN_SUPPORT_CASE_BODY_SCHEMA,
      request.body,
      'open support case body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await openSupportCase(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.caseId !== undefined ? { caseId: supportCaseId(body.caseId) } : {}),
      customerId: customerRefId(body.customerId),
      commitmentId: commitmentId(body.commitmentId),
      ...(body.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(body.ownerPrincipalId) }
        : {}),
      summary: body.summary,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/business/support-cases/:caseId/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(CASE_ID_PARAM_SCHEMA, request.params, 'caseId param');
    const body = parseWithZod(
      TRANSITION_SUPPORT_CASE_BODY_SCHEMA,
      request.body,
      'transition support case body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionSupportCase(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      caseId: supportCaseId(params.caseId),
      targetState: body.targetState,
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // ============================================================================
  // Five-State Revenue Ledger & Read-Only Attribution (/api/revenue/*)
  // ============================================================================

  app.post('/api/revenue/estimates', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      PROPOSE_ESTIMATE_BODY_SCHEMA,
      request.body,
      'propose revenue estimate body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await proposeEstimatedRevenue(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.factId !== undefined ? { factId: commercialFactId(body.factId) } : {}),
      provider: body.provider,
      providerAccount: body.providerAccount,
      eventKey: body.eventKey,
      amountMinor: body.amountMinor,
      currency: body.currency,
      ...(body.currencyExponent !== undefined
        ? { currencyExponent: body.currencyExponent }
        : {}),
      ...(body.orderId !== undefined
        ? { orderId: body.orderId !== null ? orderRefId(body.orderId) : null }
        : {}),
      evidenceRef: body.evidenceRef,
      ...(body.occurredAtIso !== undefined ? { occurredAtIso: body.occurredAtIso } : {}),
      ...(body.payloadHash !== undefined ? { payloadHash: body.payloadHash } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/revenue/facts', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_COMMERCIAL_FACTS_QUERY_SCHEMA,
      request.query,
      'commercial facts query',
    );

    const execResult = await listCommercialFacts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.currency !== undefined ? { currency: query.currency } : {}),
      ...(query.orderId !== undefined ? { orderId: orderRefId(query.orderId) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ facts: execResult.result }));
  });

  app.post('/api/revenue/facts', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RECORD_COMMERCIAL_FACT_BODY_SCHEMA,
      request.body,
      'record commercial fact body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordCommercialFact(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.factId !== undefined ? { factId: commercialFactId(body.factId) } : {}),
      provider: body.provider,
      providerAccount: body.providerAccount,
      eventKey: body.eventKey,
      kind: body.kind,
      amountMinor: body.amountMinor,
      currency: body.currency,
      ...(body.currencyExponent !== undefined
        ? { currencyExponent: body.currencyExponent }
        : {}),
      ...(body.orderId !== undefined
        ? { orderId: body.orderId !== null ? orderRefId(body.orderId) : null }
        : {}),
      ...(body.correctsId !== undefined
        ? { correctsId: body.correctsId !== null ? commercialFactId(body.correctsId) : null }
        : {}),
      ...(body.targetKind !== undefined ? { targetKind: body.targetKind } : {}),
      evidenceRef: body.evidenceRef,
      ...(body.occurredAtIso !== undefined ? { occurredAtIso: body.occurredAtIso } : {}),
      ...(body.payloadHash !== undefined ? { payloadHash: body.payloadHash } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(body.enforceOrderRefundBound !== undefined
        ? { enforceOrderRefundBound: body.enforceOrderRefundBound }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/revenue/facts/:factId/reconcile', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(FACT_ID_PARAM_SCHEMA, request.params, 'factId param');
    const body = parseWithZod(
      RECONCILE_FACT_BODY_SCHEMA,
      request.body,
      'reconcile commercial fact body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await reconcileCommercialFact(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.reconciliationId !== undefined
        ? { reconciliationId: commercialReconciliationId(body.reconciliationId) }
        : {}),
      factId: commercialFactId(params.factId),
      status: body.status,
      evidenceRef: body.evidenceRef,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/revenue/summary', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(REVENUE_SUMMARY_QUERY_SCHEMA, request.query, 'revenue summary query');

    const execResult = await getRevenueFiveStateSummary(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.currency !== undefined ? { currency: query.currency } : {}),
      ...(query.filterToCurrency !== undefined
        ? { filterToCurrency: parseBooleanQuery(query.filterToCurrency) }
        : {}),
      ...(query.requireSingleCurrency !== undefined
        ? { requireSingleCurrency: parseBooleanQuery(query.requireSingleCurrency) }
        : {}),
      ...(query.orderId !== undefined ? { orderId: orderRefId(query.orderId) } : {}),
      ...(query.fromOccurredAtIso !== undefined
        ? { fromOccurredAtIso: query.fromOccurredAtIso }
        : {}),
      ...(query.toOccurredAtIso !== undefined ? { toOccurredAtIso: query.toOccurredAtIso } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/revenue/attribution', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      ATTRIBUTION_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'performance attribution body',
    );

    const execResult = await getPerformanceAttributionView(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(body.currency !== undefined ? { currency: body.currency } : {}),
      ...(body.filterToCurrency !== undefined ? { filterToCurrency: body.filterToCurrency } : {}),
      ...(body.requireSingleCurrency !== undefined
        ? { requireSingleCurrency: body.requireSingleCurrency }
        : {}),
      ...(body.orderId !== undefined ? { orderId: orderRefId(body.orderId) } : {}),
      ...(body.fromOccurredAtIso !== undefined ? { fromOccurredAtIso: body.fromOccurredAtIso } : {}),
      ...(body.toOccurredAtIso !== undefined ? { toOccurredAtIso: body.toOccurredAtIso } : {}),
      ...(body.costToAllocateMinor !== undefined
        ? { costToAllocateMinor: body.costToAllocateMinor }
        : {}),
      ...(body.sharedCostMinor !== undefined ? { sharedCostMinor: body.sharedCostMinor } : {}),
      ...(body.allocationWeights !== undefined
        ? {
            allocationWeights: body.allocationWeights.map((w) => ({
              consumerId: w.consumerId,
              weight: w.weight,
            })),
          }
        : {}),
      ...(body.frozenCohort !== undefined
        ? {
            frozenCohort: {
              expectedIds: body.frozenCohort.expectedIds,
              outcomes: body.frozenCohort.outcomes,
              costIds: body.frozenCohort.costIds,
              ...(body.frozenCohort.costs !== undefined
                ? {
                    costs: body.frozenCohort.costs.map((c) => ({
                      id: c.id,
                      amountMinor: c.amountMinor,
                    })),
                  }
                : {}),
            },
          }
        : {}),
      ...(body.frozenTaskCohort !== undefined
        ? {
            frozenTaskCohort: {
              expectedTaskIds: body.frozenTaskCohort.expectedTaskIds.map((id) => taskId(id)),
              ...(body.frozenTaskCohort.costIds !== undefined
                ? { costIds: body.frozenTaskCohort.costIds }
                : {}),
              ...(body.frozenTaskCohort.unresolvedCostIds !== undefined
                ? { unresolvedCostIds: body.frozenTaskCohort.unresolvedCostIds }
                : {}),
            },
          }
        : {}),
      ...(body.slotWindow !== undefined
        ? {
            slotWindow: {
              windowStartMs: body.slotWindow.windowStartMs,
              windowEndMs: body.slotWindow.windowEndMs,
              ...(body.slotWindow.segments !== undefined
                ? { segments: body.slotWindow.segments }
                : {}),
            },
          }
        : {}),
      ...(body.humanMinutes !== undefined ? { humanMinutes: body.humanMinutes } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  // ============================================================================
  // Bounded UTC Proactive Work & Founder Attention Router (/api/proactive/*, /api/attention/*)
  // ============================================================================

  app.get('/api/proactive/missions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_MISSIONS_QUERY_SCHEMA, request.query, 'missions query');

    const execResult = await listInitiativeMissions(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.missionId !== undefined ? { missionId: missionId(query.missionId) } : {}),
      ...(query.enabled !== undefined ? { enabled: parseBooleanQuery(query.enabled) } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ missions: execResult.result }));
  });

  app.post('/api/proactive/policies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      PUBLISH_POLICY_BODY_SCHEMA,
      request.body,
      'publish initiative policy body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await publishInitiativePolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.missionId !== undefined ? { missionId: missionId(body.missionId) } : {}),
      ...(body.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: principalId(body.ownerPrincipalId) }
        : {}),
      goalRef: body.goalRef,
      triggerRef: body.triggerRef,
      budgetRef: body.budgetRef,
      approvalRef: body.approvalRef,
      ...(body.contentHash !== undefined ? { contentHash: body.contentHash } : {}),
      validFromIso: body.validFromIso,
      validUntilIso: body.validUntilIso,
      anchorAtIso: body.anchorAtIso,
      intervalSeconds: body.intervalSeconds,
      graceSeconds: body.graceSeconds,
      misfirePolicy: body.misfirePolicy,
      maxPerWindow: body.maxPerWindow,
      windowSeconds: body.windowSeconds,
      cooldownSeconds: body.cooldownSeconds,
      maxDepth: body.maxDepth,
      ...(body.activateRevision !== undefined ? { activateRevision: body.activateRevision } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/proactive/missions/:missionId/toggle', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MISSION_ID_PARAM_SCHEMA, request.params, 'missionId param');
    const body = parseWithZod(
      TOGGLE_MISSION_BODY_SCHEMA,
      request.body,
      'toggle mission head body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await toggleInitiativeHead(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      missionId: missionId(params.missionId),
      expectedVersion: body.expectedVersion,
      enabled: body.enabled,
      ...(body.targetRevision !== undefined ? { targetRevision: body.targetRevision } : {}),
      ...(body.watermarkIso !== undefined ? { watermarkIso: body.watermarkIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/proactive/missions/:missionId/scan', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MISSION_ID_PARAM_SCHEMA, request.params, 'missionId param');
    const body = parseWithZod(
      SCAN_MISSION_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'scan proactive slot body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await scanProactiveUtcSlot(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      missionId: missionId(params.missionId),
      ...(body.nowIso !== undefined ? { nowIso: body.nowIso } : {}),
      ...(body.sourceDepth !== undefined ? { sourceDepth: body.sourceDepth } : {}),
      ...(body.lineageAncestryMissionIds !== undefined
        ? {
            lineageAncestryMissionIds: body.lineageAncestryMissionIds.map((id) => missionId(id)),
          }
        : {}),
      ...(body.missionInAncestry !== undefined
        ? { missionInAncestry: body.missionInAncestry }
        : {}),
      ...(body.currentAuthorized !== undefined
        ? { currentAuthorized: body.currentAuthorized }
        : {}),
      ...(body.goalCurrent !== undefined ? { goalCurrent: body.goalCurrent } : {}),
      ...(body.budgetAvailable !== undefined ? { budgetAvailable: body.budgetAvailable } : {}),
      ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(body.payloadHash !== undefined ? { payloadHash: body.payloadHash } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/proactive/missions/:missionId/events', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MISSION_ID_PARAM_SCHEMA, request.params, 'missionId param');
    const body = parseWithZod(
      RECORD_PROACTIVE_EVENT_BODY_SCHEMA,
      request.body,
      'record proactive event body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordProactiveEventOccurrence(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      missionId: missionId(params.missionId),
      eventId: body.eventId,
      ...(body.nowIso !== undefined ? { nowIso: body.nowIso } : {}),
      ...(body.sourceDepth !== undefined ? { sourceDepth: body.sourceDepth } : {}),
      ...(body.lineageAncestryMissionIds !== undefined
        ? {
            lineageAncestryMissionIds: body.lineageAncestryMissionIds.map((id) => missionId(id)),
          }
        : {}),
      ...(body.missionInAncestry !== undefined
        ? { missionInAncestry: body.missionInAncestry }
        : {}),
      ...(body.currentAuthorized !== undefined
        ? { currentAuthorized: body.currentAuthorized }
        : {}),
      ...(body.goalCurrent !== undefined ? { goalCurrent: body.goalCurrent } : {}),
      ...(body.budgetAvailable !== undefined ? { budgetAvailable: body.budgetAvailable } : {}),
      ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(body.payloadHash !== undefined ? { payloadHash: body.payloadHash } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/proactive/missions/:missionId/bind-task', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(MISSION_ID_PARAM_SCHEMA, request.params, 'missionId param');
    const body = parseWithZod(
      BIND_INITIATIVE_TASK_BODY_SCHEMA,
      request.body,
      'bind initiative task body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await bindInitiativeTask(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      missionId: missionId(params.missionId),
      occurrenceKey: body.occurrenceKey,
      approvalRef: body.approvalRef,
      ...(body.taskId !== undefined ? { taskId: taskId(body.taskId) } : {}),
      ...(body.orgId !== undefined
        ? { orgId: body.orgId !== null ? orgId(body.orgId) : null }
        : {}),
      ...(body.envelopeId !== undefined
        ? { envelopeId: body.envelopeId !== null ? envelopeId(body.envelopeId) : null }
        : {}),
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.goal !== undefined ? { goal: body.goal } : {}),
      ...(body.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: body.acceptanceCriteria }
        : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/attention/inbox', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      ATTENTION_INBOX_QUERY_SCHEMA,
      request.query,
      'attention inbox query',
    );

    const execResult = await getAttentionInbox(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.recipientPrincipalId !== undefined
        ? { recipientPrincipalId: principalId(query.recipientPrincipalId) }
        : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.category !== undefined ? { category: query.category } : {}),
      ...(query.includeSilenced !== undefined
        ? { includeSilenced: parseBooleanQuery(query.includeSilenced) }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.post('/api/attention/items', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      ENQUEUE_ATTENTION_ITEM_BODY_SCHEMA,
      request.body,
      'enqueue attention item body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await enqueueAttentionItem(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.itemId !== undefined ? { itemId: attentionItemId(body.itemId) } : {}),
      recipientPrincipalId: principalId(body.recipientPrincipalId),
      ...(body.sourceOrgId !== undefined
        ? { sourceOrgId: body.sourceOrgId !== null ? orgId(body.sourceOrgId) : null }
        : {}),
      category: body.category,
      priority: body.priority,
      ...(body.decisionRef !== undefined ? { decisionRef: body.decisionRef } : {}),
      ...(body.paramsHash !== undefined ? { paramsHash: body.paramsHash } : {}),
      ...(body.params !== undefined ? { params: body.params } : {}),
      dedupKey: body.dedupKey,
      title: body.title,
      ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
      ...(body.options !== undefined ? { options: body.options } : {}),
      ...(body.recommendation !== undefined ? { recommendation: body.recommendation } : {}),
      ...(body.ignoredConsequence !== undefined
        ? { ignoredConsequence: body.ignoredConsequence }
        : {}),
      ...(body.humanMinutesEstimate !== undefined
        ? { humanMinutesEstimate: body.humanMinutesEstimate }
        : {}),
      ...(body.defaultAuthorizedBehavior !== undefined
        ? { defaultAuthorizedBehavior: body.defaultAuthorizedBehavior }
        : {}),
      ...(body.deadlineIso !== undefined ? { deadlineIso: body.deadlineIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.put('/api/attention/preferences', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      UPDATE_ATTENTION_PREFERENCES_BODY_SCHEMA,
      request.body,
      'update attention preferences body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await updateAttentionSilencePolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.principalId !== undefined ? { principalId: principalId(body.principalId) } : {}),
      silencedPriorities: body.silencedPriorities,
      ...(body.digestBatchWindowSeconds !== undefined
        ? { digestBatchWindowSeconds: body.digestBatchWindowSeconds }
        : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/attention/items/:itemId/state', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(ITEM_ID_PARAM_SCHEMA, request.params, 'itemId param');
    const body = parseWithZod(
      MARK_ATTENTION_ITEM_STATE_BODY_SCHEMA,
      request.body,
      'mark attention item state body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await markAttentionItemState(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      itemId: attentionItemId(params.itemId),
      targetState: body.targetState,
      expectedVersion: body.expectedVersion,
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // ============================================================================
  // Offline Replay Debugger, recovery_epoch DR Drills & Artifact GC (/api/replay/*, /api/dr/*)
  // ============================================================================

  app.post('/api/replay/run', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RUN_REPLAY_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'run offline replay body',
    );

    const breakpoint: ReplayBreakpointInput | undefined =
      body.breakpoint !== undefined
        ? {
            point: body.breakpoint.point,
            ...(body.breakpoint.checkpointId !== undefined
              ? { checkpointId: body.breakpoint.checkpointId }
              : {}),
            ...(body.breakpoint.checkpointVerified !== undefined
              ? { checkpointVerified: body.breakpoint.checkpointVerified }
              : {}),
            ...(body.breakpoint.currentAuthorized !== undefined
              ? { currentAuthorized: body.breakpoint.currentAuthorized }
              : {}),
            ...(body.breakpoint.leaseLive !== undefined
              ? { leaseLive: body.breakpoint.leaseLive }
              : {}),
            ...(body.breakpoint.openGateway !== undefined
              ? { openGateway: body.breakpoint.openGateway }
              : {}),
            ...(body.breakpoint.unknownEffect !== undefined
              ? { unknownEffect: body.breakpoint.unknownEffect }
              : {}),
          }
        : undefined;

    const execResult = await runOfflineReplayDebug(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
      ...(body.fromIso !== undefined ? { fromIso: body.fromIso } : {}),
      ...(body.eventCutoffIso !== undefined ? { eventCutoffIso: body.eventCutoffIso } : {}),
      ...(body.targetPrincipalId !== undefined
        ? { targetPrincipalId: principalId(body.targetPrincipalId) }
        : {}),
      ...(body.operations !== undefined ? { operations: body.operations } : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(breakpoint !== undefined ? { breakpoint } : {}),
      ...(body.expectedFixtureCalls !== undefined
        ? { expectedFixtureCalls: mapReplayTraceCalls(body.expectedFixtureCalls) }
        : {}),
      ...(body.observedCalls !== undefined
        ? { observedCalls: mapReplayTraceCalls(body.observedCalls) }
        : {}),
      ...(body.referencedMemoryIds !== undefined
        ? { referencedMemoryIds: body.referencedMemoryIds.map((id) => memoryId(id)) }
        : {}),
      ...(body.referencedSourceRefs !== undefined
        ? { referencedSourceRefs: body.referencedSourceRefs }
        : {}),
      ...(body.inspectReceiptMemoryRefs !== undefined
        ? { inspectReceiptMemoryRefs: body.inspectReceiptMemoryRefs }
        : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });

  app.get('/api/dr/backups', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_BACKUPS_QUERY_SCHEMA, request.query, 'backups query');

    const execResult = await listBackupSnapshots(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ backups: execResult.result }));
  });

  app.post('/api/dr/backups', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      CREATE_BACKUP_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'create backup snapshot body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (artifactStore === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'LocalArtifactStore is not configured on this server for DR operations',
      );
    }

    const execResult = await createVerifiedBackupSnapshot(bus, artifactStore, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.snapshotId !== undefined
        ? { snapshotId: backupSnapshotId(body.snapshotId) }
        : {}),
      ...(body.logicalIdPrefix !== undefined ? { logicalIdPrefix: body.logicalIdPrefix } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/dr/drill', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(EXECUTE_DR_DRILL_BODY_SCHEMA, request.body, 'execute DR drill body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (artifactStore === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'LocalArtifactStore is not configured on this server for DR operations',
      );
    }

    const guards: Partial<RecoveryGuards> | undefined =
      body.guards !== undefined
        ? {
            ...(body.guards.oldSiteFenced !== undefined
              ? { oldSiteFenced: body.guards.oldSiteFenced }
              : {}),
            ...(body.guards.externalAnchorCurrent !== undefined
              ? { externalAnchorCurrent: body.guards.externalAnchorCurrent }
              : {}),
            ...(body.guards.objectsVerified !== undefined
              ? { objectsVerified: body.guards.objectsVerified }
              : {}),
            ...(body.guards.currentPolicyVerified !== undefined
              ? { currentPolicyVerified: body.guards.currentPolicyVerified }
              : {}),
            ...(body.guards.occupancyReconciled !== undefined
              ? { occupancyReconciled: body.guards.occupancyReconciled }
              : {}),
            ...(body.guards.unknownIsolated !== undefined
              ? { unknownIsolated: body.guards.unknownIsolated }
              : {}),
            ...(body.guards.approved !== undefined ? { approved: body.guards.approved } : {}),
          }
        : undefined;

    const reconciledFeedCuts:
      | Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>
      | undefined =
      body.reconciledFeedCuts !== undefined
        ? {
            ...(body.reconciledFeedCuts.revocations_deletions !== undefined
              ? {
                  revocations_deletions: mapFeedCutInput(
                    body.reconciledFeedCuts.revocations_deletions,
                  ),
                }
              : {}),
            ...(body.reconciledFeedCuts.approval_idempotency !== undefined
              ? {
                  approval_idempotency: mapFeedCutInput(
                    body.reconciledFeedCuts.approval_idempotency,
                  ),
                }
              : {}),
            ...(body.reconciledFeedCuts.actions !== undefined
              ? { actions: mapFeedCutInput(body.reconciledFeedCuts.actions) }
              : {}),
            ...(body.reconciledFeedCuts.usage !== undefined
              ? { usage: mapFeedCutInput(body.reconciledFeedCuts.usage) }
              : {}),
            ...(body.reconciledFeedCuts.request_resources !== undefined
              ? { request_resources: mapFeedCutInput(body.reconciledFeedCuts.request_resources) }
              : {}),
            ...(body.reconciledFeedCuts.responsibilities !== undefined
              ? { responsibilities: mapFeedCutInput(body.reconciledFeedCuts.responsibilities) }
              : {}),
          }
        : undefined;

    const execResult = await executeDisasterRecoveryDrill(bus, artifactStore, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.drillId !== undefined ? { drillId: recoveryDrillId(body.drillId) } : {}),
      backupSnapshotId: backupSnapshotId(body.backupSnapshotId),
      externalAnchorEpoch: body.externalAnchorEpoch,
      reconciliationInventoryRef: body.reconciliationInventoryRef,
      ...(body.approvalRef !== undefined ? { approvalRef: body.approvalRef } : {}),
      ...(body.approved !== undefined ? { approved: body.approved } : {}),
      ...(body.fenceOldSite !== undefined ? { fenceOldSite: body.fenceOldSite } : {}),
      ...(guards !== undefined ? { guards } : {}),
      ...(reconciledFeedCuts !== undefined ? { reconciledFeedCuts } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/dr/drills', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_DRILLS_QUERY_SCHEMA, request.query, 'drills query');

    const execResult = await listRecoveryDrills(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.backupSnapshotId !== undefined
        ? { backupSnapshotId: backupSnapshotId(query.backupSnapshotId) }
        : {}),
      ...(query.verdict !== undefined ? { verdict: query.verdict } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ drills: execResult.result }));
  });

  app.post('/api/dr/gc-plan', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      EVALUATE_GC_PLAN_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'evaluate artifact GC plan body',
    );

    const execResult = await evaluateArtifactGcPlan(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(artifactStore !== undefined ? { artifactStore } : {}),
      ...(body.policyAllowed !== undefined ? { policyAllowed: body.policyAllowed } : {}),
      ...(body.deleteIdentityFenced !== undefined
        ? { deleteIdentityFenced: body.deleteIdentityFenced }
        : {}),
      ...(body.heldArtifactIds !== undefined ? { heldArtifactIds: body.heldArtifactIds } : {}),
      ...(body.expectedGenerationByArtifactId !== undefined
        ? { expectedGenerationByArtifactId: body.expectedGenerationByArtifactId }
        : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });
}
