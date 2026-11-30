import {
  OpcError,
  type AttentionItemId,
  type CompanyId,
  type PrincipalId,
} from '@opc/shared';
import { ACTOR_KINDS, type ActorKind } from './commands.js';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const PROJECT_STATUSES = Object.freeze([
  'PROPOSED',
  'ACTIVE',
  'BLOCKED',
  'CLOSED',
  'CANCELLED',
] as const);

export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const PRODUCT_STATUSES = Object.freeze([
  'DEVELOPMENT',
  'OPERATING',
  'SALES_PAUSED',
  'RETIRING',
  'RETIRED',
] as const);

export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const COMMITMENT_STATUSES = Object.freeze([
  'OPEN',
  'PARTIAL',
  'FULFILLED',
  'DISPUTED',
  'CANCELLED',
  'TRANSFERRED',
] as const);

export type CommitmentStatus = (typeof COMMITMENT_STATUSES)[number];

export const FULFILLMENT_VERDICTS = Object.freeze(['ACCEPTED', 'REJECTED', 'DISPUTED'] as const);

export type FulfillmentVerdict = (typeof FULFILLMENT_VERDICTS)[number];

export const SUPPORT_CASE_STATUSES = Object.freeze([
  'OPEN',
  'INVESTIGATING',
  'RESOLVED',
  'CLOSED',
] as const);

export type SupportCaseStatus = (typeof SUPPORT_CASE_STATUSES)[number];

export const COMMERCIAL_FACT_KINDS = Object.freeze([
  'ESTIMATED',
  'ORDER',
  'REVENUE',
  'CASH_IN',
  'CASH_OUT',
  'COST',
  'REFUND',
  'RECEIVABLE',
  'PAYABLE',
  'CORRECTION',
] as const);

export type CommercialFactKind = (typeof COMMERCIAL_FACT_KINDS)[number];

export const AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS = Object.freeze([
  'ORDER',
  'REVENUE',
  'CASH_IN',
  'CASH_OUT',
  'COST',
  'REFUND',
  'RECEIVABLE',
  'PAYABLE',
  'CORRECTION',
] as const);

export type AgentForbiddenCommercialFactKind =
  (typeof AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS)[number];

export const RECONCILIATION_STATUSES = Object.freeze([
  'MATCHED',
  'DISPUTED',
  'UNMATCHED',
] as const);

export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];

export const PROACTIVE_SOURCE_KINDS = Object.freeze(['TIME', 'EVENT'] as const);

export type ProactiveSourceKind = (typeof PROACTIVE_SOURCE_KINDS)[number];

export const PROACTIVE_MISFIRE_POLICIES = Object.freeze(['LATEST', 'SKIP'] as const);

export type ProactiveMisfirePolicy = (typeof PROACTIVE_MISFIRE_POLICIES)[number];

export const PROACTIVE_OUTCOMES = Object.freeze([
  'PROPOSAL_CANDIDATE_ONLY',
  'SUPPRESSED_LINEAGE',
  'SUPPRESSED_POLICY',
  'SUPPRESSED_RATE',
  'SKIPPED',
] as const);

export type ProactiveOutcome = (typeof PROACTIVE_OUTCOMES)[number];

export const ATTENTION_PRIORITIES = Object.freeze(['P0', 'P1', 'P2', 'P3'] as const);

export type AttentionPriority = (typeof ATTENTION_PRIORITIES)[number];

export const ATTENTION_ITEM_STATUSES = Object.freeze([
  'OPEN',
  'READ',
  'ACKNOWLEDGED',
  'DISMISSED',
] as const);

export type AttentionItemStatus = (typeof ATTENTION_ITEM_STATUSES)[number];

export const STOP_PROJECTION_STATES = Object.freeze([
  'UNKNOWN_OR_PENDING',
  'FENCED_RECONCILING',
  'STOPPED_VERIFIED',
] as const);

export type StopProjectionState = (typeof STOP_PROJECTION_STATES)[number];

export const REPLAY_MODES = Object.freeze([
  'INSPECT',
  'OFFLINE_REPLAY',
  'ISOLATED_LIVE_EVAL',
  'AUTHORIZED_PRODUCTION',
] as const);

export type ReplayMode = (typeof REPLAY_MODES)[number];

export const BREAKPOINT_POINTS = Object.freeze(['BEFORE_ADMISSION', 'AFTER_CHECKPOINT'] as const);

export type BreakpointPoint = (typeof BREAKPOINT_POINTS)[number];

export const DR_RECONCILIATION_FEEDS = Object.freeze([
  'revocations_deletions',
  'approval_idempotency',
  'actions',
  'usage',
  'request_resources',
  'responsibilities',
] as const);

export type DrReconciliationFeed = (typeof DR_RECONCILIATION_FEEDS)[number];

export const COHORT_OUTCOME_STATUSES = Object.freeze([
  'ACCEPTED',
  'FAILED',
  'CANCELLED',
  'PENDING',
  'UNKNOWN',
  'NOT_STARTED',
] as const);

export type CohortOutcomeStatus = (typeof COHORT_OUTCOME_STATUSES)[number];

export const REPLAY_CALL_OUTCOMES = Object.freeze(['OBSERVED', 'UNKNOWN', 'REJECTED'] as const);

export type ReplayCallOutcome = (typeof REPLAY_CALL_OUTCOMES)[number];

export const PROJECT_STATUS_TRANSITIONS: TransitionMap<ProjectStatus> =
  buildTransitionMap<ProjectStatus>({
    PROPOSED: ['ACTIVE', 'CANCELLED'],
    ACTIVE: ['BLOCKED', 'CLOSED', 'CANCELLED'],
    BLOCKED: ['ACTIVE', 'CANCELLED'],
    CLOSED: [],
    CANCELLED: [],
  });

export const PRODUCT_STATUS_TRANSITIONS: TransitionMap<ProductStatus> =
  buildTransitionMap<ProductStatus>({
    DEVELOPMENT: ['OPERATING', 'RETIRING'],
    OPERATING: ['SALES_PAUSED', 'RETIRING'],
    SALES_PAUSED: ['OPERATING', 'RETIRING'],
    RETIRING: ['RETIRED'],
    RETIRED: [],
  });

export const COMMITMENT_STATUS_TRANSITIONS: TransitionMap<CommitmentStatus> =
  buildTransitionMap<CommitmentStatus>({
    OPEN: ['PARTIAL', 'FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED'],
    PARTIAL: ['FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED'],
    DISPUTED: ['OPEN', 'PARTIAL', 'FULFILLED', 'CANCELLED', 'TRANSFERRED'],
    FULFILLED: [],
    CANCELLED: [],
    TRANSFERRED: [],
  });

export const SUPPORT_CASE_STATUS_TRANSITIONS: TransitionMap<SupportCaseStatus> =
  buildTransitionMap<SupportCaseStatus>({
    OPEN: ['INVESTIGATING', 'RESOLVED'],
    INVESTIGATING: ['RESOLVED'],
    RESOLVED: ['CLOSED', 'INVESTIGATING'],
    CLOSED: [],
  });

/**
 * Validates a `ProjectStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertProjectStatusTransition(from: ProjectStatus, to: ProjectStatus): void {
  assertTransition('ProjectStatus', PROJECT_STATUS_TRANSITIONS, from, to);
}

/**
 * Validates a `ProductStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertProductStatusTransition(from: ProductStatus, to: ProductStatus): void {
  assertTransition('ProductStatus', PRODUCT_STATUS_TRANSITIONS, from, to);
}

/**
 * Validates a `CommitmentStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertCommitmentStatusTransition(
  from: CommitmentStatus,
  to: CommitmentStatus,
): void {
  assertTransition('CommitmentStatus', COMMITMENT_STATUS_TRANSITIONS, from, to);
}

/**
 * Validates a `SupportCaseStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertSupportCaseStatusTransition(
  from: SupportCaseStatus,
  to: SupportCaseStatus,
): void {
  assertTransition('SupportCaseStatus', SUPPORT_CASE_STATUS_TRANSITIONS, from, to);
}

const ACTOR_KIND_SET: ReadonlySet<string> = new Set(ACTOR_KINDS);
const COMMERCIAL_FACT_KIND_SET: ReadonlySet<string> = new Set(COMMERCIAL_FACT_KINDS);
const COHORT_OUTCOME_SET: ReadonlySet<string> = new Set(COHORT_OUTCOME_STATUSES);
const PROACTIVE_MISFIRE_SET: ReadonlySet<string> = new Set(PROACTIVE_MISFIRE_POLICIES);
const ATTENTION_PRIORITY_SET: ReadonlySet<string> = new Set(ATTENTION_PRIORITIES);
const ATTENTION_STATUS_SET: ReadonlySet<string> = new Set(ATTENTION_ITEM_STATUSES);
const BREAKPOINT_POINT_SET: ReadonlySet<string> = new Set(BREAKPOINT_POINTS);
const REPLAY_OUTCOME_SET: ReadonlySet<string> = new Set(REPLAY_CALL_OUTCOMES);

const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;
const MIN_SIGNED_INT64 = -(1n << 63n);
const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
export const MAX_ALLOCATION_CONSUMERS = 4096;
export const MAX_ARTIFACT_GC_REF_SCAN = 4096;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertNonBlankString(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-empty string`, {
      field,
      value,
    });
  }
  return value;
}

function assertSafeNonNegativeInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertSafePositiveInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a positive integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertBoolean(field: string, value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, {
      field,
      value,
    });
  }
  return value;
}

function assertBigIntValue(field: string, value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an exact BigInt integer`, {
      field,
    });
  }
  return value;
}

function assertCurrencyCode(field: string, value: unknown): string {
  if (typeof value !== 'string' || !CURRENCY_CODE_REGEX.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 3-letter uppercase ISO currency code`, {
      field,
      value,
    });
  }
  return value;
}

function assertPlainObject(field: string, value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-null plain object`, {
      field,
    });
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`, {
      field,
    });
  }
  return value as Record<string, unknown>;
}

function floorDivBigInt(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder < 0n ? quotient - 1n : quotient;
}

/**
 * Enforces anti-self-reporting invariant: agents may only record `ESTIMATED` commercial facts.
 * Authoritative financial facts (`ORDER`, `REVENUE`, `CASH_IN`, etc.) are restricted to `human | service`.
 */
export function assertActorCanRecordCommercialFactKind(
  actorKind: ActorKind,
  factKind: CommercialFactKind,
): void {
  if (!ACTOR_KIND_SET.has(actorKind)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid actorKind: ${String(actorKind)}`, {
      actorKind,
    });
  }
  if (!COMMERCIAL_FACT_KIND_SET.has(factKind)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid commercial fact kind: ${String(factKind)}`, {
      factKind,
    });
  }
  if (actorKind === 'agent' && factKind !== 'ESTIMATED') {
    throw new OpcError(
      'FORBIDDEN',
      `Agent principals cannot record authoritative commercial fact kind ${factKind}`,
      { actorKind, factKind },
    );
  }
}

export type NonCorrectionFactKind = Exclude<CommercialFactKind, 'CORRECTION'>;

export interface CommercialFactSnapshot {
  readonly id: string;
  readonly kind: CommercialFactKind;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly correctsId?: string | null | undefined;
  readonly targetKind?: CommercialFactKind | null | undefined;
}

export interface SummarizeRevenueOptions {
  readonly currency?: string | undefined;
  readonly requireSingleCurrency?: boolean | undefined;
  readonly filterToCurrency?: boolean | undefined;
}

export interface CurrencyRevenueFiveStageSummary {
  readonly currency: string;
  readonly currencyExponent: number;
  readonly estimatedMinor: bigint;
  readonly contractedMinor: bigint;
  readonly settledMinor: bigint;
  readonly receivedMinor: bigint;
  readonly availableCashMinor: bigint;
  readonly cashOutMinor: bigint;
  readonly refundMinor: bigint;
  readonly costMinor: bigint;
  readonly receivableMinor: bigint;
  readonly payableMinor: bigint;
  readonly netContributionMinor: bigint;
  readonly factCount: number;
}

interface MutableCurrencyBucket {
  readonly currency: string;
  readonly currencyExponent: number;
  estimatedMinor: bigint;
  contractedMinor: bigint;
  settledMinor: bigint;
  receivedMinor: bigint;
  cashOutMinor: bigint;
  refundMinor: bigint;
  costMinor: bigint;
  receivableMinor: bigint;
  payableMinor: bigint;
  factCount: number;
}

function createCurrencyBucket(currency: string, currencyExponent: number): MutableCurrencyBucket {
  return {
    currency,
    currencyExponent,
    estimatedMinor: 0n,
    contractedMinor: 0n,
    settledMinor: 0n,
    receivedMinor: 0n,
    cashOutMinor: 0n,
    refundMinor: 0n,
    costMinor: 0n,
    receivableMinor: 0n,
    payableMinor: 0n,
    factCount: 0,
  };
}

function addToStage(
  bucket: MutableCurrencyBucket,
  stage: NonCorrectionFactKind,
  amountMinor: bigint,
): void {
  switch (stage) {
    case 'ESTIMATED':
      bucket.estimatedMinor += amountMinor;
      break;
    case 'ORDER':
      bucket.contractedMinor += amountMinor;
      break;
    case 'REVENUE':
      bucket.settledMinor += amountMinor;
      break;
    case 'CASH_IN':
      bucket.receivedMinor += amountMinor;
      break;
    case 'CASH_OUT':
      bucket.cashOutMinor += amountMinor;
      break;
    case 'REFUND':
      bucket.refundMinor += amountMinor;
      break;
    case 'COST':
      bucket.costMinor += amountMinor;
      break;
    case 'RECEIVABLE':
      bucket.receivableMinor += amountMinor;
      break;
    case 'PAYABLE':
      bucket.payableMinor += amountMinor;
      break;
  }
}

function resolveEffectiveCorrectionStage(
  fact: CommercialFactSnapshot,
  factsById: ReadonlyMap<string, CommercialFactSnapshot>,
  resolvedStageCache: Map<string, NonCorrectionFactKind>,
): NonCorrectionFactKind {
  const cached = resolvedStageCache.get(fact.id);
  if (cached !== undefined) {
    return cached;
  }

  const visited = new Set<string>();
  const chain: CommercialFactSnapshot[] = [];
  let current: CommercialFactSnapshot | undefined = fact;

  while (current !== undefined) {
    const alreadyResolved = resolvedStageCache.get(current.id);
    if (alreadyResolved !== undefined) {
      let childStage = alreadyResolved;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const node = chain[i]!;
        if (node.targetKind !== childStage) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Correction ${node.id} targetKind (${String(node.targetKind)}) does not match parent effective stage (${childStage})`,
            { factId: node.id, targetKind: node.targetKind, expectedTargetKind: childStage },
          );
        }
        resolvedStageCache.set(node.id, childStage);
        childStage = node.targetKind;
      }
      return childStage;
    }

    if (visited.has(current.id)) {
      throw new OpcError('VALIDATION_ERROR', 'Cycle detected in commercial fact correction chain', {
        factId: current.id,
      });
    }
    visited.add(current.id);

    if (current.kind !== 'CORRECTION') {
      let stage: NonCorrectionFactKind = current.kind;
      resolvedStageCache.set(current.id, stage);
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const node = chain[i]!;
        if (node.targetKind !== stage) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Correction ${node.id} targetKind (${String(node.targetKind)}) does not match parent effective stage (${stage})`,
            { factId: node.id, targetKind: node.targetKind, expectedTargetKind: stage },
          );
        }
        resolvedStageCache.set(node.id, stage);
        stage = node.targetKind;
      }
      return stage;
    }

    if (
      current.targetKind === undefined ||
      current.targetKind === null ||
      !COMMERCIAL_FACT_KIND_SET.has(current.targetKind) ||
      current.targetKind === 'CORRECTION'
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `CORRECTION fact ${current.id} must declare a non-CORRECTION targetKind`,
        { factId: current.id, targetKind: current.targetKind },
      );
    }

    const parentId = assertNonBlankString(`facts[${current.id}].correctsId`, current.correctsId);
    if (parentId === current.id) {
      throw new OpcError('VALIDATION_ERROR', 'Commercial fact cannot correct itself', {
        factId: current.id,
      });
    }

    const parent = factsById.get(parentId);
    if (parent === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Correction ${current.id} references missing parent fact ${parentId}`,
        { factId: current.id, correctsId: parentId },
      );
    }
    if (
      parent.currency !== current.currency ||
      parent.currencyExponent !== current.currencyExponent
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Correction ${current.id} currency/exponent (${current.currency}/${current.currencyExponent}) does not match target ${parent.id} (${parent.currency}/${parent.currencyExponent})`,
        {
          factId: current.id,
          parentId: parent.id,
          currency: current.currency,
          parentCurrency: parent.currency,
          currencyExponent: current.currencyExponent,
          parentCurrencyExponent: parent.currencyExponent,
        },
      );
    }

    chain.push(current);
    current = parent;
  }

  throw new OpcError('VALIDATION_ERROR', 'Unreachable correction chain resolution failure');
}

/**
 * Computes exact `BigInt` five-stage commercial totals (`Estimated`, `Contracted`, `Settled`,
 * `Received`, `Available Cash`) strictly grouped by `(currency, currencyExponent)`.
 */
export function summarizeRevenueFiveStages(
  facts: readonly CommercialFactSnapshot[],
  options?: SummarizeRevenueOptions,
): readonly CurrencyRevenueFiveStageSummary[] {
  const requestedCurrency =
    options?.currency !== undefined
      ? assertCurrencyCode('options.currency', options.currency)
      : undefined;
  const requireSingleCurrency = options?.requireSingleCurrency === true;
  const filterToCurrency = options?.filterToCurrency === true;

  const factsById = new Map<string, CommercialFactSnapshot>();
  for (const fact of facts) {
    const id = assertNonBlankString('fact.id', fact.id);
    if (factsById.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate commercial fact id: ${id}`, { factId: id });
    }
    if (!COMMERCIAL_FACT_KIND_SET.has(fact.kind)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid commercial fact kind: ${String(fact.kind)}`, {
        factId: id,
        kind: fact.kind,
      });
    }
    assertCurrencyCode(`facts[${id}].currency`, fact.currency);
    const exp = assertSafeNonNegativeInt(`facts[${id}].currencyExponent`, fact.currencyExponent);
    if (exp > 9) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `facts[${id}].currencyExponent must be an integer between 0 and 9`,
        { factId: id, currencyExponent: exp },
      );
    }
    const amount = assertBigIntValue(`facts[${id}].amountMinor`, fact.amountMinor);
    if (fact.kind !== 'CORRECTION') {
      if (amount < 0n) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Non-correction fact ${id} (${fact.kind}) must have non-negative amountMinor`,
          { factId: id, kind: fact.kind, amountMinor: amount.toString() },
        );
      }
      if (fact.correctsId !== undefined && fact.correctsId !== null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Non-correction fact ${id} cannot set correctsId`,
          { factId: id },
        );
      }
      if (fact.targetKind !== undefined && fact.targetKind !== null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Non-correction fact ${id} cannot set targetKind`,
          { factId: id },
        );
      }
    }
    factsById.set(id, fact);
  }

  if (requestedCurrency !== undefined && !filterToCurrency) {
    for (const fact of facts) {
      if (fact.currency !== requestedCurrency) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Fact ${fact.id} currency ${fact.currency} does not match requested currency ${requestedCurrency}`,
          { factId: fact.id, currency: fact.currency, requestedCurrency },
        );
      }
    }
  }

  const resolvedStageCache = new Map<string, NonCorrectionFactKind>();
  const buckets = new Map<string, MutableCurrencyBucket>();

  for (const fact of facts) {
    const stage = resolveEffectiveCorrectionStage(fact, factsById, resolvedStageCache);
    const bucketKey = `${fact.currency}\0${fact.currencyExponent}`;
    let bucket = buckets.get(bucketKey);
    if (bucket === undefined) {
      bucket = createCurrencyBucket(fact.currency, fact.currencyExponent);
      buckets.set(bucketKey, bucket);
    }
    addToStage(bucket, stage, fact.amountMinor);
    bucket.factCount += 1;
  }

  const summaries: CurrencyRevenueFiveStageSummary[] = [];
  for (const bucket of buckets.values()) {
    if (filterToCurrency && requestedCurrency !== undefined && bucket.currency !== requestedCurrency) {
      continue;
    }
    summaries.push({
      currency: bucket.currency,
      currencyExponent: bucket.currencyExponent,
      estimatedMinor: bucket.estimatedMinor,
      contractedMinor: bucket.contractedMinor,
      settledMinor: bucket.settledMinor,
      receivedMinor: bucket.receivedMinor,
      availableCashMinor: bucket.receivedMinor - bucket.cashOutMinor - bucket.refundMinor,
      cashOutMinor: bucket.cashOutMinor,
      refundMinor: bucket.refundMinor,
      costMinor: bucket.costMinor,
      receivableMinor: bucket.receivableMinor,
      payableMinor: bucket.payableMinor,
      netContributionMinor: bucket.settledMinor - bucket.refundMinor - bucket.costMinor,
      factCount: bucket.factCount,
    });
  }

  if (requireSingleCurrency && summaries.length > 1) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Cannot collapse multiple (currency, currencyExponent) buckets without explicit FX conversion',
      { bucketCount: summaries.length },
    );
  }

  summaries.sort((a, b) => {
    const cmp = compareCodeUnits(a.currency, b.currency);
    return cmp !== 0 ? cmp : a.currencyExponent - b.currencyExponent;
  });

  return summaries;
}

export interface AllocationWeight {
  readonly consumerId: string;
  readonly weight: bigint;
}

export interface SignedAllocationLine {
  readonly consumerId: string;
  readonly weight: bigint;
  readonly allocatedMinor: bigint;
}

export interface SignedAllocationResult {
  readonly amountMinor: bigint;
  readonly totalWeight: bigint;
  readonly allocations: readonly SignedAllocationLine[];
  readonly suspenseMinor: bigint;
}

/**
 * Deterministically allocates a signed 64-bit minor-unit amount across weighted consumers.
 * Remainder units go by `remainder DESC`, then `consumerId` code-unit ASC.
 * When `weights` is empty or `totalWeight === 0n`, routes 100% to `suspenseMinor`.
 */
export function allocateSignedMinorUnits(
  amountMinor: bigint,
  weights: readonly AllocationWeight[],
): SignedAllocationResult {
  const validAmount = assertBigIntValue('amountMinor', amountMinor);
  if (validAmount < MIN_SIGNED_INT64 || validAmount > MAX_SIGNED_INT64) {
    throw new OpcError('VALIDATION_ERROR', 'amountMinor exceeds signed 64-bit integer bounds', {
      amountMinor: validAmount.toString(),
    });
  }
  if (weights.length > MAX_ALLOCATION_CONSUMERS) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `weights length (${weights.length}) exceeds maximum (${MAX_ALLOCATION_CONSUMERS})`,
      { length: weights.length, max: MAX_ALLOCATION_CONSUMERS },
    );
  }

  const seenConsumers = new Set<string>();
  const normalizedWeights: AllocationWeight[] = [];
  let totalWeight = 0n;

  for (let i = 0; i < weights.length; i += 1) {
    const item = weights[i]!;
    const consumerId = assertNonBlankString(`weights[${i}].consumerId`, item.consumerId);
    if (seenConsumers.has(consumerId)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate consumerId in weights: ${consumerId}`, {
        consumerId,
      });
    }
    seenConsumers.add(consumerId);
    const weight = assertBigIntValue(`weights[${i}].weight`, item.weight);
    if (weight < 0n) {
      throw new OpcError('VALIDATION_ERROR', `Negative weight is forbidden for ${consumerId}`, {
        consumerId,
        weight: weight.toString(),
      });
    }
    totalWeight += weight;
    normalizedWeights.push({ consumerId, weight });
  }

  if (normalizedWeights.length === 0 || totalWeight === 0n) {
    return {
      amountMinor: validAmount,
      totalWeight: 0n,
      allocations: [],
      suspenseMinor: validAmount,
    };
  }

  normalizedWeights.sort((a, b) => compareCodeUnits(a.consumerId, b.consumerId));

  const sign = validAmount < 0n ? -1n : 1n;
  const absAmount = validAmount < 0n ? -validAmount : validAmount;

  interface WorkingShare {
    readonly consumerId: string;
    readonly weight: bigint;
    readonly baseAbs: bigint;
    readonly remainder: bigint;
    readonly index: number;
  }

  const shares: WorkingShare[] = [];
  let baseSum = 0n;

  for (let i = 0; i < normalizedWeights.length; i += 1) {
    const entry = normalizedWeights[i]!;
    const product = absAmount * entry.weight;
    const baseAbs = product / totalWeight;
    const remainder = product % totalWeight;
    baseSum += baseAbs;
    shares.push({
      consumerId: entry.consumerId,
      weight: entry.weight,
      baseAbs,
      remainder,
      index: i,
    });
  }

  const leftover = absAmount - baseSum;
  const rankedByRemainder = [...shares].sort((a, b) => {
    if (b.remainder !== a.remainder) {
      return b.remainder > a.remainder ? 1 : -1;
    }
    return compareCodeUnits(a.consumerId, b.consumerId);
  });

  const extraUnits = new Array<bigint>(shares.length).fill(0n);
  const leftoverCount = Number(leftover);
  for (let i = 0; i < leftoverCount; i += 1) {
    const target = rankedByRemainder[i]!;
    extraUnits[target.index] = 1n;
  }

  let allocatedSum = 0n;
  const allocations: SignedAllocationLine[] = shares.map((share) => {
    const absShare = share.baseAbs + extraUnits[share.index]!;
    const allocatedMinor = absShare === 0n ? 0n : sign * absShare;
    allocatedSum += allocatedMinor;
    return {
      consumerId: share.consumerId,
      weight: share.weight,
      allocatedMinor,
    };
  });

  if (allocatedSum !== validAmount) {
    throw new OpcError('VALIDATION_ERROR', 'Allocation conservation invariant failed', {
      amountMinor: validAmount.toString(),
      allocatedSum: allocatedSum.toString(),
    });
  }

  return {
    amountMinor: validAmount,
    totalWeight,
    allocations,
    suspenseMinor: 0n,
  };
}

export interface CohortOutcomeEntry {
  readonly id: string;
  readonly status: CohortOutcomeStatus;
}

export interface CohortCostEntry {
  readonly id: string;
  readonly amountMinor: bigint | null;
}

export interface FrozenCohortInput {
  readonly expectedIds: readonly string[];
  readonly outcomes: readonly CohortOutcomeEntry[];
  readonly costIds: readonly string[];
  readonly costs?: readonly CohortCostEntry[] | undefined;
}

export interface FrozenCohortSummary {
  readonly totalExpected: number;
  readonly acceptedCount: number;
  readonly failedCount: number;
  readonly cancelledCount: number;
  readonly pendingCount: number;
  readonly unknownCount: number;
  readonly notStartedCount: number;
  readonly acceptanceRateBps: bigint;
  readonly totalCostIds: number;
  readonly resolvedCostCount: number;
  readonly unresolvedCostCount: number;
  readonly netCostMinor: bigint;
  readonly costPerAcceptedMinor: bigint | null;
  readonly provisional: boolean;
}

function collectUniqueNonBlankIds(ids: readonly string[], field: string): Set<string> {
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = assertNonBlankString(`${field}[${i}]`, ids[i]);
    if (seen.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate ID in ${field}: ${id}`, {
        field,
        id,
      });
    }
    seen.add(id);
  }
  return seen;
}

/**
 * Summarizes a frozen cohort over immutable `expectedIds` and `costIds` sets without dropping
 * unstarted, unknown, or pending items.
 */
export function computeFrozenCohortSummary(input: FrozenCohortInput): FrozenCohortSummary {
  const expectedSet = collectUniqueNonBlankIds(input.expectedIds, 'expectedIds');
  const costSet = collectUniqueNonBlankIds(input.costIds, 'costIds');

  const outcomeById = new Map<string, CohortOutcomeStatus>();
  for (let i = 0; i < input.outcomes.length; i += 1) {
    const entry = input.outcomes[i]!;
    const id = assertNonBlankString(`outcomes[${i}].id`, entry.id);
    if (!expectedSet.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Outcome ID ${id} is outside frozen expectedIds`, {
        id,
      });
    }
    if (outcomeById.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate outcome ID: ${id}`, { id });
    }
    if (!COHORT_OUTCOME_SET.has(entry.status)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid cohort outcome status: ${String(entry.status)}`,
        { id, status: entry.status },
      );
    }
    outcomeById.set(id, entry.status);
  }

  let acceptedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let pendingCount = 0;
  let unknownCount = 0;
  let notStartedCount = 0;

  for (const id of expectedSet) {
    const status = outcomeById.get(id) ?? 'NOT_STARTED';
    switch (status) {
      case 'ACCEPTED':
        acceptedCount += 1;
        break;
      case 'FAILED':
        failedCount += 1;
        break;
      case 'CANCELLED':
        cancelledCount += 1;
        break;
      case 'PENDING':
        pendingCount += 1;
        break;
      case 'UNKNOWN':
        unknownCount += 1;
        break;
      case 'NOT_STARTED':
        notStartedCount += 1;
        break;
    }
  }

  const costById = new Map<string, bigint | null>();
  const costs = input.costs ?? [];
  for (let i = 0; i < costs.length; i += 1) {
    const entry = costs[i]!;
    const id = assertNonBlankString(`costs[${i}].id`, entry.id);
    if (!costSet.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Cost ID ${id} is outside frozen costIds`, { id });
    }
    if (costById.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate cost ID: ${id}`, { id });
    }
    if (entry.amountMinor !== null) {
      assertBigIntValue(`costs[${i}].amountMinor`, entry.amountMinor);
    }
    costById.set(id, entry.amountMinor);
  }

  let resolvedCostCount = 0;
  let unresolvedCostCount = 0;
  let netCostMinor = 0n;

  for (const id of costSet) {
    const amount = costById.get(id) ?? null;
    if (amount === null) {
      unresolvedCostCount += 1;
    } else {
      resolvedCostCount += 1;
      netCostMinor += amount;
    }
  }

  const totalExpected = expectedSet.size;
  const acceptanceRateBps =
    totalExpected === 0 ? 0n : (BigInt(acceptedCount) * 10_000n) / BigInt(totalExpected);
  const costPerAcceptedMinor = acceptedCount > 0 ? netCostMinor / BigInt(acceptedCount) : null;

  return {
    totalExpected,
    acceptedCount,
    failedCount,
    cancelledCount,
    pendingCount,
    unknownCount,
    notStartedCount,
    acceptanceRateBps,
    totalCostIds: costSet.size,
    resolvedCostCount,
    unresolvedCostCount,
    netCostMinor,
    costPerAcceptedMinor,
    provisional: pendingCount > 0 || unresolvedCostCount > 0,
  };
}

export interface SlotUtilizationSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly capacity: number;
  readonly occupied: number;
  readonly unknown: number;
}

export interface SlotUtilizationResult {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowDurationMs: bigint;
  readonly occupiedSlotMs: bigint;
  readonly unknownSlotMs: bigint;
  readonly capacitySlotMs: bigint;
  readonly utilizationBps: bigint | null;
  readonly overCapacity: boolean;
}

/**
 * Computes exact duration-weighted slot utilization over strictly contiguous `[windowStartMs, windowEndMs)`.
 * Includes `unknown` slots in occupied demand and never clamps `utilizationBps` at `10_000n`.
 */
export function computeSlotUtilization(
  segments: readonly SlotUtilizationSegment[],
  windowStartMs: number,
  windowEndMs: number,
): SlotUtilizationResult {
  const startMs = assertSafeNonNegativeInt('windowStartMs', windowStartMs);
  const endMs = assertSafeNonNegativeInt('windowEndMs', windowEndMs);
  if (endMs <= startMs) {
    throw new OpcError('VALIDATION_ERROR', 'windowEndMs must be strictly greater than windowStartMs', {
      windowStartMs: startMs,
      windowEndMs: endMs,
    });
  }
  if (segments.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'segments must cover [windowStartMs, windowEndMs) without gaps');
  }

  let cursorMs = startMs;
  let occupiedSlotMs = 0n;
  let unknownSlotMs = 0n;
  let capacitySlotMs = 0n;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const segStart = assertSafeNonNegativeInt(`segments[${i}].startMs`, seg.startMs);
    const segEnd = assertSafeNonNegativeInt(`segments[${i}].endMs`, seg.endMs);
    if (segEnd <= segStart) {
      throw new OpcError('VALIDATION_ERROR', `segments[${i}].endMs must be > startMs`, {
        index: i,
        startMs: segStart,
        endMs: segEnd,
      });
    }
    if (segStart !== cursorMs) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Slot utilization segments are not contiguous at index ${i} (expected startMs=${cursorMs}, got ${segStart})`,
        { index: i, expectedStartMs: cursorMs, actualStartMs: segStart },
      );
    }

    const capacity = assertSafeNonNegativeInt(`segments[${i}].capacity`, seg.capacity);
    const occupied = assertSafeNonNegativeInt(`segments[${i}].occupied`, seg.occupied);
    const unknown = assertSafeNonNegativeInt(`segments[${i}].unknown`, seg.unknown);

    const dur = BigInt(segEnd - segStart);
    occupiedSlotMs += dur * (BigInt(occupied) + BigInt(unknown));
    unknownSlotMs += dur * BigInt(unknown);
    capacitySlotMs += dur * BigInt(capacity);
    cursorMs = segEnd;
  }

  if (cursorMs !== endMs) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Slot utilization segments end at ${cursorMs}, expected windowEndMs=${endMs}`,
      { actualEndMs: cursorMs, windowEndMs: endMs },
    );
  }

  const utilizationBps =
    capacitySlotMs === 0n
      ? occupiedSlotMs > 0n
        ? null
        : 0n
      : (occupiedSlotMs * 10_000n) / capacitySlotMs;

  return {
    windowStartMs: startMs,
    windowEndMs: endMs,
    windowDurationMs: BigInt(endMs - startMs),
    occupiedSlotMs,
    unknownSlotMs,
    capacitySlotMs,
    utilizationBps,
    overCapacity: occupiedSlotMs > capacitySlotMs,
  };
}

export interface DueUtcSlotInput {
  /** Pure UTC phase anchor in seconds (`anchorSec + k * intervalSec`); may be before or after `watermarkSec`. */
  readonly anchorSec: number;
  readonly intervalSec: number;
  readonly graceSec: number;
  readonly watermarkSec: number;
  readonly nowSec: number;
  readonly misfire: ProactiveMisfirePolicy;
}

export interface DueUtcSlotResult {
  readonly selectedSlotSec: number | null;
  readonly skippedCount: number;
  readonly totalDueInWindow: number;
  readonly nextWatermarkSec: number;
}

/**
 * Selects at most ONE due UTC slot strictly inside `(watermarkSec, nowSec]` aligned to
 * `anchorSec + k * intervalSec` (`anchorSec` is a pure phase anchor), using exact `BigInt`
 * slot arithmetic and never bursting missed downtime history.
 */
export function computeDueUtcSlot(input: DueUtcSlotInput): DueUtcSlotResult {
  const anchorSec = assertSafeNonNegativeInt('anchorSec', input.anchorSec);
  const intervalSec = assertSafePositiveInt('intervalSec', input.intervalSec);
  const graceSec = assertSafeNonNegativeInt('graceSec', input.graceSec);
  if (graceSec >= intervalSec) {
    throw new OpcError('VALIDATION_ERROR', 'graceSec must be strictly less than intervalSec', {
      graceSec,
      intervalSec,
    });
  }
  const watermarkSec = assertSafeNonNegativeInt('watermarkSec', input.watermarkSec);
  const nowSec = assertSafeNonNegativeInt('nowSec', input.nowSec);
  if (nowSec < watermarkSec) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Clock rollback detected: nowSec cannot be less than watermarkSec',
      { nowSec, watermarkSec },
    );
  }
  if (!PROACTIVE_MISFIRE_SET.has(input.misfire)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid misfire policy: ${String(input.misfire)}`, {
      misfire: input.misfire,
    });
  }

  const anchorBig = BigInt(anchorSec);
  const intervalBig = BigInt(intervalSec);
  const graceBig = BigInt(graceSec);
  const watermarkBig = BigInt(watermarkSec);
  const nowBig = BigInt(nowSec);

  const lastSlotBig = anchorBig + floorDivBigInt(nowBig - anchorBig, intervalBig) * intervalBig;
  const firstSlotBig =
    anchorBig + (floorDivBigInt(watermarkBig - anchorBig, intervalBig) + 1n) * intervalBig;

  if (lastSlotBig < firstSlotBig) {
    return {
      selectedSlotSec: null,
      skippedCount: 0,
      totalDueInWindow: 0,
      nextWatermarkSec: nowSec,
    };
  }

  const totalDueBig = (lastSlotBig - firstSlotBig) / intervalBig + 1n;
  const totalDueInWindow = Number(totalDueBig);
  if (!Number.isSafeInteger(totalDueInWindow)) {
    throw new OpcError('VALIDATION_ERROR', 'totalDueInWindow exceeds safe integer range', {
      totalDueInWindow: totalDueBig.toString(),
    });
  }

  const lastSlotSec = Number(lastSlotBig);
  if (input.misfire === 'LATEST' || nowBig - lastSlotBig <= graceBig) {
    return {
      selectedSlotSec: lastSlotSec,
      skippedCount: totalDueInWindow - 1,
      totalDueInWindow,
      nextWatermarkSec: nowSec,
    };
  }

  return {
    selectedSlotSec: null,
    skippedCount: totalDueInWindow,
    totalDueInWindow,
    nextWatermarkSec: nowSec,
  };
}

export interface InitiativeSuppressionInput {
  readonly sourceDepth: number;
  readonly maxDepth: number;
  readonly missionInAncestry: boolean;
  readonly currentAuthorized: boolean;
  readonly goalCurrent: boolean;
  readonly budgetAvailable: boolean;
  readonly productionEnabled: boolean;
  readonly recentAcceptedInWindow: number;
  readonly maxPerWindow: number;
  readonly lastAcceptedAtSec: number | null;
  readonly nowSec: number;
  readonly cooldownSec: number;
}

export interface InitiativeSuppressionDecision {
  readonly outcome: Extract<
    ProactiveOutcome,
    'PROPOSAL_CANDIDATE_ONLY' | 'SUPPRESSED_LINEAGE' | 'SUPPRESSED_POLICY' | 'SUPPRESSED_RATE'
  >;
  readonly reason: string;
}

/**
 * Evaluates proactive candidate suppression in strict precedence:
 * `SUPPRESSED_LINEAGE` -> `SUPPRESSED_POLICY` -> `SUPPRESSED_RATE` -> `PROPOSAL_CANDIDATE_ONLY`.
 */
export function evaluateInitiativeSuppression(
  input: InitiativeSuppressionInput,
): InitiativeSuppressionDecision {
  const sourceDepth = assertSafeNonNegativeInt('sourceDepth', input.sourceDepth);
  const maxDepth = assertSafeNonNegativeInt('maxDepth', input.maxDepth);
  const missionInAncestry = assertBoolean('missionInAncestry', input.missionInAncestry);
  const currentAuthorized = assertBoolean('currentAuthorized', input.currentAuthorized);
  const goalCurrent = assertBoolean('goalCurrent', input.goalCurrent);
  const budgetAvailable = assertBoolean('budgetAvailable', input.budgetAvailable);
  const productionEnabled = assertBoolean('productionEnabled', input.productionEnabled);
  const recentAcceptedInWindow = assertSafeNonNegativeInt(
    'recentAcceptedInWindow',
    input.recentAcceptedInWindow,
  );
  const maxPerWindow = assertSafeNonNegativeInt('maxPerWindow', input.maxPerWindow);
  const nowSec = assertSafeNonNegativeInt('nowSec', input.nowSec);
  const cooldownSec = assertSafeNonNegativeInt('cooldownSec', input.cooldownSec);

  let lastAcceptedAtSec: number | null = null;
  if (input.lastAcceptedAtSec !== null) {
    lastAcceptedAtSec = assertSafeNonNegativeInt('lastAcceptedAtSec', input.lastAcceptedAtSec);
    if (nowSec < lastAcceptedAtSec) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'nowSec cannot be less than lastAcceptedAtSec',
        { nowSec, lastAcceptedAtSec },
      );
    }
  }

  if (sourceDepth >= maxDepth) {
    return { outcome: 'SUPPRESSED_LINEAGE', reason: 'source_depth_exceeded' };
  }
  if (missionInAncestry) {
    return { outcome: 'SUPPRESSED_LINEAGE', reason: 'mission_in_ancestry' };
  }

  if (!currentAuthorized) {
    return { outcome: 'SUPPRESSED_POLICY', reason: 'not_authorized' };
  }
  if (!goalCurrent) {
    return { outcome: 'SUPPRESSED_POLICY', reason: 'goal_not_current' };
  }
  if (!budgetAvailable) {
    return { outcome: 'SUPPRESSED_POLICY', reason: 'budget_unavailable' };
  }
  if (!productionEnabled) {
    return { outcome: 'SUPPRESSED_POLICY', reason: 'production_disabled' };
  }

  if (recentAcceptedInWindow >= maxPerWindow) {
    return { outcome: 'SUPPRESSED_RATE', reason: 'window_rate_limit_reached' };
  }
  if (lastAcceptedAtSec !== null && nowSec - lastAcceptedAtSec < cooldownSec) {
    return { outcome: 'SUPPRESSED_RATE', reason: 'cooldown_active' };
  }

  return { outcome: 'PROPOSAL_CANDIDATE_ONLY', reason: 'admitted_as_candidate' };
}

export interface AttentionItemSnapshot {
  readonly id: AttentionItemId;
  readonly companyId: CompanyId;
  readonly recipientPrincipalId: PrincipalId;
  readonly category: string;
  readonly priority: AttentionPriority;
  readonly status: AttentionItemStatus;
  readonly title: string;
  readonly decisionRef: string | null;
  readonly paramsHash: string;
  readonly deadlineIso: string | null;
  readonly createdAtIso: string;
}

export interface AttentionDisplayGroup {
  readonly companyId: CompanyId;
  readonly recipientPrincipalId: PrincipalId;
  readonly category: string;
  readonly highestPriority: AttentionPriority;
  readonly hasCriticalP0: boolean;
  readonly itemCount: number;
  readonly distinctApprovalCount: number;
  readonly items: readonly AttentionItemSnapshot[];
}

const ATTENTION_PRIORITY_RANK: Readonly<Record<AttentionPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

/**
 * Groups attention items by `(companyId, recipientPrincipalId, category)` strictly for display
 * while preserving every distinct item, `decisionRef`, `paramsHash`, and `deadlineIso`.
 */
export function groupAttentionItemsForDisplay(
  items: readonly AttentionItemSnapshot[],
): readonly AttentionDisplayGroup[] {
  const seenItemIds = new Set<string>();
  const grouped = new Map<string, AttentionItemSnapshot[]>();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const id = assertNonBlankString(`items[${i}].id`, item.id);
    if (seenItemIds.has(id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate attention item id: ${id}`, { id });
    }
    seenItemIds.add(id);

    const company = assertNonBlankString(`items[${i}].companyId`, item.companyId);
    const recipient = assertNonBlankString(
      `items[${i}].recipientPrincipalId`,
      item.recipientPrincipalId,
    );
    const category = assertNonBlankString(`items[${i}].category`, item.category);
    assertNonBlankString(`items[${i}].title`, item.title);
    assertNonBlankString(`items[${i}].paramsHash`, item.paramsHash);
    assertNonBlankString(`items[${i}].createdAtIso`, item.createdAtIso);
    if (item.deadlineIso !== null) {
      assertNonBlankString(`items[${i}].deadlineIso`, item.deadlineIso);
    }

    if (!ATTENTION_PRIORITY_SET.has(item.priority)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid attention priority: ${String(item.priority)}`,
        { id, priority: item.priority },
      );
    }
    if (!ATTENTION_STATUS_SET.has(item.status)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid attention status: ${String(item.status)}`,
        { id, status: item.status },
      );
    }

    const groupKey = `${company}\0${recipient}\0${category}`;
    const bucket = grouped.get(groupKey);
    if (bucket !== undefined) {
      bucket.push(item);
    } else {
      grouped.set(groupKey, [item]);
    }
  }

  const results: AttentionDisplayGroup[] = [];
  for (const groupItems of grouped.values()) {
    const sortedItems = [...groupItems].sort((a, b) => {
      const rankDiff = ATTENTION_PRIORITY_RANK[a.priority] - ATTENTION_PRIORITY_RANK[b.priority];
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const timeDiff = compareCodeUnits(a.createdAtIso, b.createdAtIso);
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return compareCodeUnits(a.id, b.id);
    });

    const first = sortedItems[0]!;
    let highestPriority: AttentionPriority = first.priority;
    let hasCriticalP0 = false;
    const distinctApprovals = new Set<string>();

    for (const item of sortedItems) {
      if (ATTENTION_PRIORITY_RANK[item.priority] < ATTENTION_PRIORITY_RANK[highestPriority]) {
        highestPriority = item.priority;
      }
      if (item.priority === 'P0') {
        hasCriticalP0 = true;
      }
      if (item.decisionRef !== null && item.decisionRef.trim().length > 0) {
        distinctApprovals.add(`${item.decisionRef}\0${item.paramsHash}\0${item.deadlineIso ?? ''}`);
      }
    }

    results.push({
      companyId: first.companyId,
      recipientPrincipalId: first.recipientPrincipalId,
      category: first.category,
      highestPriority,
      hasCriticalP0,
      itemCount: sortedItems.length,
      distinctApprovalCount: distinctApprovals.size,
      items: sortedItems,
    });
  }

  results.sort((a, b) => {
    if (a.hasCriticalP0 !== b.hasCriticalP0) {
      return a.hasCriticalP0 ? -1 : 1;
    }
    const rankDiff =
      ATTENTION_PRIORITY_RANK[a.highestPriority] - ATTENTION_PRIORITY_RANK[b.highestPriority];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const companyCmp = compareCodeUnits(a.companyId, b.companyId);
    if (companyCmp !== 0) {
      return companyCmp;
    }
    const recipientCmp = compareCodeUnits(a.recipientPrincipalId, b.recipientPrincipalId);
    if (recipientCmp !== 0) {
      return recipientCmp;
    }
    return compareCodeUnits(a.category, b.category);
  });

  return results;
}

export interface StopProjectionInput {
  readonly stopped: boolean;
  readonly activeLeaseCount: number;
  readonly inFlightActionCount: number;
  readonly unknownActionCount: number;
}

/**
 * Projects live stop & fencing status into 3 unambiguous states (`UNKNOWN_OR_PENDING`,
 * `FENCED_RECONCILING`, `STOPPED_VERIFIED`).
 */
export function computeStopProjectionState(input: StopProjectionInput): StopProjectionState {
  const stopped = assertBoolean('stopped', input.stopped);
  const activeLeaseCount = assertSafeNonNegativeInt('activeLeaseCount', input.activeLeaseCount);
  const inFlightActionCount = assertSafeNonNegativeInt(
    'inFlightActionCount',
    input.inFlightActionCount,
  );
  const unknownActionCount = assertSafeNonNegativeInt(
    'unknownActionCount',
    input.unknownActionCount,
  );

  if (!stopped) {
    return 'UNKNOWN_OR_PENDING';
  }
  if (activeLeaseCount > 0 || inFlightActionCount > 0 || unknownActionCount > 0) {
    return 'FENCED_RECONCILING';
  }
  return 'STOPPED_VERIFIED';
}

export interface BreakpointSafetyInput {
  readonly point: BreakpointPoint;
  readonly currentAuthorized: boolean;
  readonly leaseLive: boolean;
  readonly openGateway: boolean;
  readonly unknownEffect: boolean;
  readonly checkpointVerified: boolean;
}

export type BreakpointSafetyDecision =
  | { readonly allowed: true; readonly point: BreakpointPoint; readonly reasons: readonly [] }
  | { readonly allowed: false; readonly point: BreakpointPoint; readonly reasons: readonly string[] };

/**
 * Verifies whether pausing at a replay/debug breakpoint is safe (no live lease, open gateway,
 * or unresolved unknown effect, with verified checkpoint and active authorization).
 */
export function evaluateBreakpointSafety(input: BreakpointSafetyInput): BreakpointSafetyDecision {
  if (!BREAKPOINT_POINT_SET.has(input.point)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid breakpoint point: ${String(input.point)}`, {
      point: input.point,
    });
  }
  const currentAuthorized = assertBoolean('currentAuthorized', input.currentAuthorized);
  const leaseLive = assertBoolean('leaseLive', input.leaseLive);
  const openGateway = assertBoolean('openGateway', input.openGateway);
  const unknownEffect = assertBoolean('unknownEffect', input.unknownEffect);
  const checkpointVerified = assertBoolean('checkpointVerified', input.checkpointVerified);

  const reasons: string[] = [];
  if (!currentAuthorized) {
    reasons.push('not_currently_authorized');
  }
  if (leaseLive) {
    reasons.push('active_lease_still_live');
  }
  if (openGateway) {
    reasons.push('open_gateway_call_in_progress');
  }
  if (unknownEffect) {
    reasons.push('unresolved_unknown_external_effect');
  }
  if (!checkpointVerified) {
    reasons.push('checkpoint_not_verified');
  }

  if (reasons.length === 0) {
    return { allowed: true, point: input.point, reasons: [] };
  }
  return { allowed: false, point: input.point, reasons };
}

export interface ReplayTraceCall {
  readonly tick: number;
  readonly key: string;
  readonly operation: string;
  readonly target: string;
  readonly requestHash: string;
  readonly outcome: ReplayCallOutcome;
  readonly resultHash?: string | undefined;
}

export type ReplayVerificationResult =
  | {
      readonly valid: true;
      readonly diverged: false;
      readonly verifiedCount: number;
    }
  | {
      readonly valid: false;
      readonly diverged: true;
      readonly divergenceIndex: number;
      readonly reason: string;
    };

function validateReplayCallShape(
  call: ReplayTraceCall,
  role: 'expected' | 'observed',
  prevTick: number,
): string | null {
  if (typeof call.tick !== 'number' || !Number.isSafeInteger(call.tick) || call.tick < 0) {
    return `${role}_invalid_tick`;
  }
  if (call.tick < prevTick) {
    return `${role}_non_monotonic_tick`;
  }
  if (typeof call.key !== 'string' || call.key.trim().length === 0) {
    return `${role}_blank_key`;
  }
  if (typeof call.operation !== 'string' || call.operation.trim().length === 0) {
    return `${role}_blank_operation`;
  }
  if (typeof call.target !== 'string' || call.target.trim().length === 0) {
    return `${role}_blank_target`;
  }
  if (typeof call.requestHash !== 'string' || call.requestHash.trim().length === 0) {
    return `${role}_blank_request_hash`;
  }
  if (!REPLAY_OUTCOME_SET.has(call.outcome)) {
    return `${role}_invalid_outcome`;
  }
  if (
    call.resultHash !== undefined &&
    (typeof call.resultHash !== 'string' || call.resultHash.trim().length === 0)
  ) {
    return `${role}_blank_result_hash`;
  }
  return null;
}

/**
 * Strictly verifies causal replay trace equivalence, failing closed (`diverged: true`) on any
 * `(key, operation, target, requestHash, outcome, resultHash)` mismatch, invalid outcome,
 * non-monotonic tick, missing expected fixture, extra observed call, or unconsumed trailing
 * expected fixture.
 */
export function verifyReplayTraceSequence(
  expectedCalls: readonly ReplayTraceCall[],
  observedCalls: readonly ReplayTraceCall[],
): ReplayVerificationResult {
  const minLen = Math.min(expectedCalls.length, observedCalls.length);
  let prevExpectedTick = 0;
  let prevObservedTick = 0;

  for (let i = 0; i < minLen; i += 1) {
    const exp = expectedCalls[i]!;
    const obs = observedCalls[i]!;

    const expShapeErr = validateReplayCallShape(exp, 'expected', prevExpectedTick);
    if (expShapeErr !== null) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: expShapeErr };
    }
    const obsShapeErr = validateReplayCallShape(obs, 'observed', prevObservedTick);
    if (obsShapeErr !== null) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: obsShapeErr };
    }

    prevExpectedTick = exp.tick;
    prevObservedTick = obs.tick;

    if (exp.key !== obs.key) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'key_mismatch' };
    }
    if (exp.operation !== obs.operation) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'operation_mismatch' };
    }
    if (exp.target !== obs.target) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'target_mismatch' };
    }
    if (exp.requestHash !== obs.requestHash) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'request_hash_mismatch' };
    }
    if (exp.outcome !== obs.outcome) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'outcome_mismatch' };
    }
    if (exp.resultHash !== undefined && obs.resultHash !== exp.resultHash) {
      return { valid: false, diverged: true, divergenceIndex: i, reason: 'result_hash_mismatch' };
    }
  }

  if (observedCalls.length > expectedCalls.length) {
    return {
      valid: false,
      diverged: true,
      divergenceIndex: expectedCalls.length,
      reason: 'extra_observed_call_without_expected_fixture',
    };
  }
  if (expectedCalls.length > observedCalls.length) {
    return {
      valid: false,
      diverged: true,
      divergenceIndex: observedCalls.length,
      reason: 'unconsumed_trailing_expected_fixture',
    };
  }

  return {
    valid: true,
    diverged: false,
    verifiedCount: expectedCalls.length,
  };
}

export interface DrFeedReconciliationStatus {
  readonly reconciled: boolean;
  readonly unresolvedCount?: number | undefined;
  readonly note?: string | undefined;
}

export interface RecoveryGuards {
  readonly oldSiteFenced: boolean;
  readonly externalAnchorCurrent: boolean;
  readonly objectsVerified: boolean;
  readonly currentPolicyVerified: boolean;
  readonly occupancyReconciled: boolean;
  readonly unknownIsolated: boolean;
  readonly approved: boolean;
}

export interface RecoveryReadinessInput {
  readonly backupRecoveryEpoch: number;
  readonly priorRecoveryEpoch: number;
  readonly externalAnchorEpoch: number;
  readonly newRecoveryEpoch: number;
  readonly guards: RecoveryGuards;
  readonly feeds: Readonly<Partial<Record<DrReconciliationFeed, DrFeedReconciliationStatus>>>;
}

export type RecoveryVerdict = 'REARM_CANDIDATE' | 'KEEP_STOPPED';

export interface RecoveryReadinessDecision {
  readonly verdict: RecoveryVerdict;
  readonly blockingReasons: readonly string[];
  readonly newRecoveryEpoch: number;
}

const RECOVERY_GUARD_NAMES = [
  'oldSiteFenced',
  'externalAnchorCurrent',
  'objectsVerified',
  'currentPolicyVerified',
  'occupancyReconciled',
  'unknownIsolated',
  'approved',
] as const;

/**
 * Evaluates all 7 DR safety guards and all 6 mandatory post-backup reconciliation feeds under
 * strictly monotonic `recovery_epoch` bounds, returning `'REARM_CANDIDATE'` iff every gate holds.
 */
export function evaluateRecoveryReadiness(
  input: RecoveryReadinessInput,
): RecoveryReadinessDecision {
  const backupRecoveryEpoch = assertSafeNonNegativeInt(
    'backupRecoveryEpoch',
    input.backupRecoveryEpoch,
  );
  const priorRecoveryEpoch = assertSafeNonNegativeInt(
    'priorRecoveryEpoch',
    input.priorRecoveryEpoch,
  );
  const externalAnchorEpoch = assertSafeNonNegativeInt(
    'externalAnchorEpoch',
    input.externalAnchorEpoch,
  );
  const newRecoveryEpoch = assertSafeNonNegativeInt('newRecoveryEpoch', input.newRecoveryEpoch);

  const minNextEpoch = Math.max(backupRecoveryEpoch, priorRecoveryEpoch);
  if (newRecoveryEpoch <= minNextEpoch) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `newRecoveryEpoch (${newRecoveryEpoch}) must exceed max(backupRecoveryEpoch, priorRecoveryEpoch) (${minNextEpoch})`,
      { newRecoveryEpoch, backupRecoveryEpoch, priorRecoveryEpoch },
    );
  }
  if (newRecoveryEpoch < externalAnchorEpoch) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `newRecoveryEpoch (${newRecoveryEpoch}) cannot be less than externalAnchorEpoch (${externalAnchorEpoch})`,
      { newRecoveryEpoch, externalAnchorEpoch },
    );
  }

  const guardsRecord = assertPlainObject('guards', input.guards);
  const feedsRecord = assertPlainObject('feeds', input.feeds);

  const blockingReasons: string[] = [];

  for (const guardName of RECOVERY_GUARD_NAMES) {
    const rawGuard = Object.hasOwn(guardsRecord, guardName) ? guardsRecord[guardName] : undefined;
    const value = assertBoolean(`guards.${guardName}`, rawGuard);
    if (!value) {
      blockingReasons.push(`guard_failed:${guardName}`);
    }
  }

  for (const feed of DR_RECONCILIATION_FEEDS) {
    if (!Object.hasOwn(feedsRecord, feed) || feedsRecord[feed] === undefined) {
      blockingReasons.push(`missing_feed:${feed}`);
      continue;
    }
    const statusObj = assertPlainObject(`feeds.${feed}`, feedsRecord[feed]);
    const reconciled = assertBoolean(
      `feeds.${feed}.reconciled`,
      Object.hasOwn(statusObj, 'reconciled') ? statusObj['reconciled'] : undefined,
    );
    if (Object.hasOwn(statusObj, 'unresolvedCount') && statusObj['unresolvedCount'] !== undefined) {
      assertSafeNonNegativeInt(`feeds.${feed}.unresolvedCount`, statusObj['unresolvedCount']);
    }
    if (!reconciled) {
      blockingReasons.push(`unreconciled_feed:${feed}`);
    }
  }

  if (blockingReasons.length === 0) {
    return {
      verdict: 'REARM_CANDIDATE',
      blockingReasons: [],
      newRecoveryEpoch,
    };
  }
  return {
    verdict: 'KEEP_STOPPED',
    blockingReasons,
    newRecoveryEpoch,
  };
}

export interface ArtifactGcCandidateInput {
  readonly artifactId?: string | undefined;
  readonly generationMatch: boolean;
  readonly policyAllowed: boolean;
  readonly refCount: number;
  readonly refCountScanned: number;
  readonly held: boolean;
  readonly backupDependency: boolean;
  readonly deleteIdentityFenced: boolean;
}

export type ArtifactGcDecision =
  | { readonly decision: 'DELETE_CANDIDATE'; readonly blockingReasons: readonly [] }
  | { readonly decision: 'BLOCKED'; readonly blockingReasons: readonly string[] };

/**
 * Evaluates two-phase Artifact GC safety: permits `DELETE_CANDIDATE` only when generation matches,
 * policy allows, zero live references exist within the 4096-ref scan ceiling, no holds or backup
 * dependencies apply, and delete identity is fenced.
 */
export function evaluateArtifactGcCandidate(
  input: ArtifactGcCandidateInput,
): ArtifactGcDecision {
  if (input.artifactId !== undefined) {
    assertNonBlankString('artifactId', input.artifactId);
  }
  const generationMatch = assertBoolean('generationMatch', input.generationMatch);
  const policyAllowed = assertBoolean('policyAllowed', input.policyAllowed);
  const refCount = assertSafeNonNegativeInt('refCount', input.refCount);
  const refCountScanned = assertSafeNonNegativeInt('refCountScanned', input.refCountScanned);
  const held = assertBoolean('held', input.held);
  const backupDependency = assertBoolean('backupDependency', input.backupDependency);
  const deleteIdentityFenced = assertBoolean('deleteIdentityFenced', input.deleteIdentityFenced);

  const blockingReasons: string[] = [];
  if (!generationMatch) {
    blockingReasons.push('generation_mismatch');
  }
  if (!policyAllowed) {
    blockingReasons.push('gc_policy_disallowed');
  }
  if (refCount > 0) {
    blockingReasons.push('live_references_exist');
  }
  if (refCountScanned > MAX_ARTIFACT_GC_REF_SCAN) {
    blockingReasons.push('ref_scan_limit_exceeded');
  }
  if (held) {
    blockingReasons.push('legal_or_operational_hold_active');
  }
  if (backupDependency) {
    blockingReasons.push('backup_snapshot_dependency');
  }
  if (!deleteIdentityFenced) {
    blockingReasons.push('delete_identity_not_fenced');
  }

  if (blockingReasons.length === 0) {
    return { decision: 'DELETE_CANDIDATE', blockingReasons: [] };
  }
  return { decision: 'BLOCKED', blockingReasons };
}
