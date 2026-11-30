import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const OPERATION_WINDOW_STATUSES = Object.freeze([
  'DRAFT',
  'ACTIVE',
  'CLOSED',
  'ABORTED',
] as const);

export type OperationWindowStatus = (typeof OPERATION_WINDOW_STATUSES)[number];

export const COGNITIVE_HEALTH_DIMENSIONS = Object.freeze([
  'knowledge_freshness',
  'context_anchor_completeness',
  'evidence_coverage',
  'prediction_calibration',
  'memory_conflict_rate',
  'capability_drift',
  'repetition_rate',
  'goal_deviation',
] as const);

export type CognitiveHealthDimension = (typeof COGNITIVE_HEALTH_DIMENSIONS)[number];

export const COGNITIVE_HEALTH_STATUSES = Object.freeze([
  'HEALTHY',
  'DEGRADED',
  'UNHEALTHY',
  'UNKNOWN',
] as const);

export type CognitiveHealthStatus = (typeof COGNITIVE_HEALTH_STATUSES)[number];

export const TECH_DEBT_STATUSES = Object.freeze([
  'OPEN',
  'TRIAGED',
  'MITIGATING',
  'RESOLVED',
  'ACCEPTED_RISK',
  'WONT_FIX',
] as const);

export type TechDebtStatus = (typeof TECH_DEBT_STATUSES)[number];

export const ASSET_CRITICALITY_LEVELS = Object.freeze([
  'CRITICAL_GUARD',
  'STANDARD',
  'LOW',
] as const);

export type AssetCriticalityLevel = (typeof ASSET_CRITICALITY_LEVELS)[number];

export const ASSET_RETIREMENT_DECISIONS = Object.freeze([
  'BLOCKED',
  'DRAINING',
  'RETIRED',
  'RESTORED_PRIOR',
] as const);

export type AssetRetirementDecision = (typeof ASSET_RETIREMENT_DECISIONS)[number];

export const ASSET_RETIREMENT_BLOCKER_CATEGORIES = Object.freeze([
  'activeConsumers',
  'unresolvedEffects',
  'openObligations',
  'unreleasedResources',
  'unsettledCosts',
  'untransferredResponsibilities',
  'unknownDependencies',
] as const);

export type AssetRetirementBlockerCategory = (typeof ASSET_RETIREMENT_BLOCKER_CATEGORIES)[number];

export const DEGRADATION_TIERS = Object.freeze([
  'FULL',
  'CAPACITY_LIMITED',
  'CORE_ONLY',
  'READ_ONLY',
  'SAFE_STOP',
] as const);

export type DegradationTier = (typeof DEGRADATION_TIERS)[number];

export const DEGRADATION_TIER_RANK: Readonly<Record<DegradationTier, number>> = Object.freeze({
  FULL: 0,
  CAPACITY_LIMITED: 1,
  CORE_ONLY: 2,
  READ_ONLY: 3,
  SAFE_STOP: 4,
});

export const CONTINUITY_DRILL_KINDS = Object.freeze([
  'PROVIDER_DISCONNECT',
  'RATE_LIMIT_429',
  'QUOTA_EXHAUSTION',
  'MCP_DISCONNECT',
  'WORKER_DRAIN',
] as const);

export type ContinuityDrillKind = (typeof CONTINUITY_DRILL_KINDS)[number];

export const FAILOVER_MODES = Object.freeze(['REBUILD', 'NATIVE_RESUME'] as const);

export type FailoverMode = (typeof FAILOVER_MODES)[number];

export const CONTINUITY_FAILURE_CAUSES = Object.freeze([
  'CAPABILITY_INSUFFICIENT',
  'DATA_INSUFFICIENT',
  'PROVIDER_OUTAGE',
  'RATE_LIMIT_429',
  'TOOL_FAILURE',
  'POLICY_ERROR',
  'LEDGER_OR_AUTHZ_FAILURE',
] as const);

export type ContinuityFailureCause = (typeof CONTINUITY_FAILURE_CAUSES)[number];

export const OPERATION_WINDOW_TRANSITIONS: TransitionMap<OperationWindowStatus> =
  buildTransitionMap<OperationWindowStatus>({
    DRAFT: ['ACTIVE', 'ABORTED'],
    ACTIVE: ['CLOSED', 'ABORTED'],
    CLOSED: [],
    ABORTED: [],
  });

export const TECH_DEBT_TRANSITIONS: TransitionMap<TechDebtStatus> =
  buildTransitionMap<TechDebtStatus>({
    OPEN: ['TRIAGED', 'MITIGATING', 'ACCEPTED_RISK', 'WONT_FIX'],
    TRIAGED: ['MITIGATING', 'RESOLVED', 'ACCEPTED_RISK', 'WONT_FIX'],
    MITIGATING: ['RESOLVED', 'ACCEPTED_RISK', 'WONT_FIX', 'OPEN'],
    RESOLVED: ['OPEN'],
    ACCEPTED_RISK: ['OPEN', 'TRIAGED', 'MITIGATING'],
    WONT_FIX: ['OPEN', 'TRIAGED'],
  });

/**
 * Validates an `OperationWindowStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertOperationWindowTransition(
  from: OperationWindowStatus,
  to: OperationWindowStatus,
): void {
  assertTransition('OperationWindowStatus', OPERATION_WINDOW_TRANSITIONS, from, to);
}

/**
 * Validates a `TechDebtStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertTechDebtTransition(from: TechDebtStatus, to: TechDebtStatus): void {
  assertTransition('TechDebtStatus', TECH_DEBT_TRANSITIONS, from, to);
}

export const DEFAULT_COGNITIVE_HEALTHY_THRESHOLD_BPS = 8500;
export const DEFAULT_COGNITIVE_DEGRADED_THRESHOLD_BPS = 7000;
export const DEFAULT_AGING_BOOST_PER_WINDOW = 10;

const FULL_BPS = 10_000;
const FULL_BPS_BIGINT = 10_000n;
const SATURATING_BURN_RATE_BPS = 1_000_000n;

const COGNITIVE_DIMENSION_SET: ReadonlySet<string> = new Set(COGNITIVE_HEALTH_DIMENSIONS);
const ASSET_CRITICALITY_SET: ReadonlySet<string> = new Set(ASSET_CRITICALITY_LEVELS);
const DEGRADATION_TIER_SET: ReadonlySet<string> = new Set(DEGRADATION_TIERS);
const CONTINUITY_DRILL_KIND_SET: ReadonlySet<string> = new Set(CONTINUITY_DRILL_KINDS);
const FAILOVER_MODE_SET: ReadonlySet<string> = new Set(FAILOVER_MODES);
const CONTINUITY_FAILURE_CAUSE_SET: ReadonlySet<string> = new Set(CONTINUITY_FAILURE_CAUSES);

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

function assertSafeInteger(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a safe integer`, {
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

function assertBoundedInt(field: string, value: unknown, min: number, max: number): number {
  const num = assertSafeInteger(field, value);
  if (num < min || num > max) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be between ${min} and ${max}`, {
      field,
      value: num,
      min,
      max,
    });
  }
  return num;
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

function assertEnumMember<T extends string>(
  field: string,
  allowed: ReadonlySet<string>,
  value: unknown,
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${field}: ${String(value)}`, {
      field,
      value,
    });
  }
  return value as T;
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

function stricterDegradationTier(a: DegradationTier, b: DegradationTier): DegradationTier {
  return DEGRADATION_TIER_RANK[a] >= DEGRADATION_TIER_RANK[b] ? a : b;
}

/**
 * Computes exact integer nearest-rank percentile (`p` in `1..100`) over a non-decreasing array
 * of non-negative integer latencies in milliseconds. Returns `0` when `sorted` is empty.
 */
export function computeNearestRankPercentile(
  sorted: readonly number[],
  percentile: number,
): number {
  assertBoundedInt('percentile', percentile, 1, 100);
  if (!Array.isArray(sorted)) {
    throw new OpcError('VALIDATION_ERROR', 'sorted latencies must be an array');
  }

  let prev = -1;
  for (let i = 0; i < sorted.length; i += 1) {
    const val = assertSafeNonNegativeInt(`sorted[${i}]`, sorted[i]);
    if (val < prev) {
      throw new OpcError('VALIDATION_ERROR', `sorted[${i}] is not in non-decreasing order`, {
        index: i,
        previous: prev,
        current: val,
      });
    }
    prev = val;
  }

  const n = sorted.length;
  if (n === 0) {
    return 0;
  }

  const rank = Number((BigInt(percentile) * BigInt(n) + 99n) / 100n);
  const idx = Math.max(0, Math.min(n - 1, rank - 1));
  return sorted[idx]!;
}

export interface CognitiveHealthMetricInput {
  readonly sampleCount: number;
  readonly scoreBps: number;
  readonly healthyThresholdBps?: number | undefined;
  readonly degradedThresholdBps?: number | undefined;
}

export interface CognitiveHealthDimensionResult {
  readonly dimension: CognitiveHealthDimension;
  readonly status: CognitiveHealthStatus;
  readonly sampleCount: number;
  readonly scoreBps: number | null;
  readonly healthyThresholdBps: number;
  readonly degradedThresholdBps: number;
}

export interface SloWindowSnapshotInput {
  readonly windowDays: number;
  readonly elapsedDays: number;
  readonly minRequiredSamples: number;
  readonly latenciesMs: readonly number[];
  readonly totalAttempts: number;
  readonly failedAttempts: number;
  readonly unknownCount: number;
  readonly sloTargetSuccessBps: number;
  readonly maxUnknownRateBps: number;
  readonly maxP95Ms: number;
  readonly measuredRpoMs: number;
  readonly maxRpoMs: number;
  readonly measuredRtoMs: number;
  readonly maxRtoMs: number;
  readonly coldStartCostMicroUsd: bigint;
  readonly reuseCostMicroUsd: bigint;
  readonly humanMinutes: number;
  readonly allHardGatesPassed: boolean;
  readonly cognitiveMetrics: Readonly<
    Partial<Record<CognitiveHealthDimension, CognitiveHealthMetricInput>>
  >;
}

export interface SloWindowSnapshotEvaluation {
  readonly windowDays: number;
  readonly elapsedDays: number;
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly errorRateBps: bigint;
  readonly unknownRateBps: bigint;
  readonly errorBudgetRemainingBps: bigint;
  readonly burnRateBps: bigint;
  readonly coldStartCostMicroUsd: MicroUsd;
  readonly reuseCostMicroUsd: MicroUsd;
  readonly totalCostMicroUsd: MicroUsd;
  readonly humanMinutes: number;
  readonly cognitiveHealth: Readonly<
    Record<CognitiveHealthDimension, CognitiveHealthDimensionResult>
  >;
  readonly unknownDimensions: readonly CognitiveHealthDimension[];
  readonly unhealthyDimensions: readonly CognitiveHealthDimension[];
  readonly degradedDimensions: readonly CognitiveHealthDimension[];
  readonly sloPassed: boolean;
  readonly eligibleForMaturityPromotion: boolean;
  readonly blockingReasons: readonly string[];
}

function evaluateCognitiveHealthDimension(
  dim: CognitiveHealthDimension,
  rawMetric: unknown,
): CognitiveHealthDimensionResult {
  if (rawMetric === undefined) {
    return {
      dimension: dim,
      status: 'UNKNOWN',
      sampleCount: 0,
      scoreBps: null,
      healthyThresholdBps: DEFAULT_COGNITIVE_HEALTHY_THRESHOLD_BPS,
      degradedThresholdBps: DEFAULT_COGNITIVE_DEGRADED_THRESHOLD_BPS,
    };
  }

  const metricObj = assertPlainObject(`cognitiveMetrics.${dim}`, rawMetric);
  const sampleCount = assertSafeNonNegativeInt(
    `cognitiveMetrics.${dim}.sampleCount`,
    metricObj['sampleCount'],
  );
  const scoreBps = assertBoundedInt(
    `cognitiveMetrics.${dim}.scoreBps`,
    metricObj['scoreBps'],
    0,
    FULL_BPS,
  );
  const healthyThresholdBps =
    Object.hasOwn(metricObj, 'healthyThresholdBps') && metricObj['healthyThresholdBps'] !== undefined
      ? assertBoundedInt(
          `cognitiveMetrics.${dim}.healthyThresholdBps`,
          metricObj['healthyThresholdBps'],
          0,
          FULL_BPS,
        )
      : DEFAULT_COGNITIVE_HEALTHY_THRESHOLD_BPS;
  const degradedThresholdBps =
    Object.hasOwn(metricObj, 'degradedThresholdBps') &&
    metricObj['degradedThresholdBps'] !== undefined
      ? assertBoundedInt(
          `cognitiveMetrics.${dim}.degradedThresholdBps`,
          metricObj['degradedThresholdBps'],
          0,
          FULL_BPS,
        )
      : DEFAULT_COGNITIVE_DEGRADED_THRESHOLD_BPS;

  if (healthyThresholdBps < degradedThresholdBps) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `cognitiveMetrics.${dim}.healthyThresholdBps (${healthyThresholdBps}) must be >= degradedThresholdBps (${degradedThresholdBps})`,
      { dimension: dim, healthyThresholdBps, degradedThresholdBps },
    );
  }

  // Zero-sample honesty: unmeasured cognitive dimensions are strictly UNKNOWN, never HEALTHY.
  if (sampleCount === 0) {
    return {
      dimension: dim,
      status: 'UNKNOWN',
      sampleCount: 0,
      scoreBps: null,
      healthyThresholdBps,
      degradedThresholdBps,
    };
  }

  const status: CognitiveHealthStatus =
    scoreBps >= healthyThresholdBps
      ? 'HEALTHY'
      : scoreBps >= degradedThresholdBps
        ? 'DEGRADED'
        : 'UNHEALTHY';

  return {
    dimension: dim,
    status,
    sampleCount,
    scoreBps,
    healthyThresholdBps,
    degradedThresholdBps,
  };
}

/**
 * Evaluates a pre-registered 30/90-day rolling SLO observation window and all 8 Cognitive Health
 * diagnostics using exact `BigInt` micro-USD / basis-point arithmetic and nearest-rank percentiles.
 */
export function evaluateSloWindowSnapshot(
  input: SloWindowSnapshotInput,
): SloWindowSnapshotEvaluation {
  const windowDays = assertSafePositiveInt('windowDays', input.windowDays);
  const elapsedDays = assertSafeNonNegativeInt('elapsedDays', input.elapsedDays);
  const minRequiredSamples = assertSafePositiveInt('minRequiredSamples', input.minRequiredSamples);
  const totalAttempts = assertSafeNonNegativeInt('totalAttempts', input.totalAttempts);
  const failedAttempts = assertSafeNonNegativeInt('failedAttempts', input.failedAttempts);
  const unknownCount = assertSafeNonNegativeInt('unknownCount', input.unknownCount);

  if (BigInt(failedAttempts) + BigInt(unknownCount) > BigInt(totalAttempts)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'failedAttempts + unknownCount cannot exceed totalAttempts',
      { totalAttempts, failedAttempts, unknownCount },
    );
  }

  if (!Array.isArray(input.latenciesMs)) {
    throw new OpcError('VALIDATION_ERROR', 'latenciesMs must be an array');
  }
  const validatedLatencies: number[] = [];
  for (let i = 0; i < input.latenciesMs.length; i += 1) {
    validatedLatencies.push(assertSafeNonNegativeInt(`latenciesMs[${i}]`, input.latenciesMs[i]));
  }
  if (validatedLatencies.length > totalAttempts) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'latenciesMs length cannot exceed totalAttempts',
      { latencyCount: validatedLatencies.length, totalAttempts },
    );
  }

  const sloTargetSuccessBps = assertBoundedInt(
    'sloTargetSuccessBps',
    input.sloTargetSuccessBps,
    1,
    FULL_BPS,
  );
  const maxUnknownRateBps = assertBoundedInt(
    'maxUnknownRateBps',
    input.maxUnknownRateBps,
    0,
    FULL_BPS,
  );
  const maxP95Ms = assertSafeNonNegativeInt('maxP95Ms', input.maxP95Ms);
  const measuredRpoMs = assertSafeNonNegativeInt('measuredRpoMs', input.measuredRpoMs);
  const maxRpoMs = assertSafeNonNegativeInt('maxRpoMs', input.maxRpoMs);
  const measuredRtoMs = assertSafeNonNegativeInt('measuredRtoMs', input.measuredRtoMs);
  const maxRtoMs = assertSafeNonNegativeInt('maxRtoMs', input.maxRtoMs);

  const coldStartCostMicroUsd = nonNegativeMicroUsd(
    assertBigIntValue('coldStartCostMicroUsd', input.coldStartCostMicroUsd),
  );
  const reuseCostMicroUsd = nonNegativeMicroUsd(
    assertBigIntValue('reuseCostMicroUsd', input.reuseCostMicroUsd),
  );
  const totalCostMicroUsd = nonNegativeMicroUsd(coldStartCostMicroUsd + reuseCostMicroUsd);
  const humanMinutes = assertSafeNonNegativeInt('humanMinutes', input.humanMinutes);
  const allHardGatesPassed = assertBoolean('allHardGatesPassed', input.allHardGatesPassed);

  const cognitiveRecord = assertPlainObject('cognitiveMetrics', input.cognitiveMetrics);
  for (const key of Object.keys(cognitiveRecord)) {
    if (!COGNITIVE_DIMENSION_SET.has(key)) {
      throw new OpcError('VALIDATION_ERROR', `Unknown cognitive health dimension: ${key}`, {
        dimension: key,
      });
    }
  }

  const sortedLatencies = [...validatedLatencies].sort((a, b) => a - b);
  const p50Ms = computeNearestRankPercentile(sortedLatencies, 50);
  const p95Ms = computeNearestRankPercentile(sortedLatencies, 95);
  const p99Ms = computeNearestRankPercentile(sortedLatencies, 99);

  const sampleCount = totalAttempts;
  const allowedErrorBps = BigInt(FULL_BPS - sloTargetSuccessBps);

  let errorRateBps: bigint;
  let unknownRateBps: bigint;
  let errorBudgetRemainingBps: bigint;
  let burnRateBps: bigint;

  if (sampleCount === 0) {
    unknownRateBps = FULL_BPS_BIGINT;
    errorRateBps = 0n;
    errorBudgetRemainingBps = allowedErrorBps;
    burnRateBps = 0n;
  } else {
    const sampleCountBig = BigInt(sampleCount);
    const badAttempts = BigInt(failedAttempts + unknownCount);
    errorRateBps = ceilDivBigInt(badAttempts * FULL_BPS_BIGINT, sampleCountBig);
    unknownRateBps = ceilDivBigInt(BigInt(unknownCount) * FULL_BPS_BIGINT, sampleCountBig);
    errorBudgetRemainingBps = allowedErrorBps - errorRateBps;
    burnRateBps =
      allowedErrorBps === 0n
        ? badAttempts > 0n
          ? SATURATING_BURN_RATE_BPS
          : 0n
        : ceilDivBigInt(errorRateBps * FULL_BPS_BIGINT, allowedErrorBps);
  }

  const cognitiveHealth = {} as Record<CognitiveHealthDimension, CognitiveHealthDimensionResult>;
  const unknownDimensions: CognitiveHealthDimension[] = [];
  const unhealthyDimensions: CognitiveHealthDimension[] = [];
  const degradedDimensions: CognitiveHealthDimension[] = [];

  for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
    const rawMetric = Object.hasOwn(cognitiveRecord, dim) ? cognitiveRecord[dim] : undefined;
    const evaluated = evaluateCognitiveHealthDimension(dim, rawMetric);
    cognitiveHealth[dim] = evaluated;
    if (evaluated.status === 'UNKNOWN') {
      unknownDimensions.push(dim);
    } else if (evaluated.status === 'UNHEALTHY') {
      unhealthyDimensions.push(dim);
    } else if (evaluated.status === 'DEGRADED') {
      degradedDimensions.push(dim);
    }
  }

  const hasRequiredSamples = sampleCount >= minRequiredSamples;
  const hasLatencySamples = sampleCount === 0 || sortedLatencies.length > 0;
  const withinUnknownRate = unknownRateBps <= BigInt(maxUnknownRateBps);
  const withinErrorBudget = errorBudgetRemainingBps >= 0n;
  const withinP95 = p95Ms <= maxP95Ms;
  const withinRpo = measuredRpoMs <= maxRpoMs;
  const withinRto = measuredRtoMs <= maxRtoMs;

  const sloPassed =
    hasRequiredSamples &&
    sortedLatencies.length > 0 &&
    withinUnknownRate &&
    withinErrorBudget &&
    withinP95 &&
    withinRpo &&
    withinRto;

  const blockingReasons: string[] = [];
  if (elapsedDays < windowDays) {
    blockingReasons.push('window_duration_not_elapsed');
  }
  if (!hasRequiredSamples) {
    blockingReasons.push('insufficient_samples');
  }
  if (sampleCount > 0 && !hasLatencySamples) {
    blockingReasons.push('missing_latency_samples');
  }
  if (!allHardGatesPassed) {
    blockingReasons.push('hard_gates_not_passed');
  }
  if (!withinUnknownRate) {
    blockingReasons.push('unknown_rate_exceeded');
  }
  if (!withinErrorBudget) {
    blockingReasons.push('error_budget_exhausted');
  }
  if (!withinP95) {
    blockingReasons.push('p95_latency_exceeded');
  }
  if (!withinRpo) {
    blockingReasons.push('rpo_exceeded');
  }
  if (!withinRto) {
    blockingReasons.push('rto_exceeded');
  }
  for (const dim of unhealthyDimensions) {
    blockingReasons.push(`cognitive_health_unhealthy:${dim}`);
  }
  for (const dim of unknownDimensions) {
    blockingReasons.push(`cognitive_health_unknown:${dim}`);
  }

  return {
    windowDays,
    elapsedDays,
    sampleCount,
    p50Ms,
    p95Ms,
    p99Ms,
    errorRateBps,
    unknownRateBps,
    errorBudgetRemainingBps,
    burnRateBps,
    coldStartCostMicroUsd,
    reuseCostMicroUsd,
    totalCostMicroUsd,
    humanMinutes,
    cognitiveHealth,
    unknownDimensions,
    unhealthyDimensions,
    degradedDimensions,
    sloPassed,
    eligibleForMaturityPromotion: blockingReasons.length === 0,
    blockingReasons,
  };
}

export interface AssetRetirementBlockers {
  readonly activeConsumers: number;
  readonly unresolvedEffects: number;
  readonly openObligations: number;
  readonly unreleasedResources: number;
  readonly unsettledCosts: number;
  readonly untransferredResponsibilities: number;
  readonly unknownDependencies: number;
}

export interface AssetRetirementEvaluationInput {
  readonly assetRef: string;
  readonly criticality: AssetCriticalityLevel;
  readonly explicitCriticalOverrideApproval: boolean;
  readonly criticalOverrideReason?: string | null | undefined;
  readonly lineageClosureComplete: boolean;
  readonly impactedCount: number;
  readonly blockers: AssetRetirementBlockers;
}

export type AssetRetirementReadinessVerdict = 'RETIRE_READY' | 'BLOCKED';

export interface AssetRetirementEvaluationResult {
  readonly decision: AssetRetirementReadinessVerdict;
  readonly blockingReasons: readonly string[];
  readonly totalBlockers: number;
}

/**
 * Evaluates controlled asset retirement readiness (`CXG-02`):
 * enforces `CRITICAL_GUARD` explicit override protection, complete reverse-lineage closure,
 * and zero count across all 7 mandatory blocker categories.
 */
export function evaluateAssetRetirementDecision(
  input: AssetRetirementEvaluationInput,
): AssetRetirementEvaluationResult {
  assertNonBlankString('assetRef', input.assetRef);
  const criticality = assertEnumMember<AssetCriticalityLevel>(
    'criticality',
    ASSET_CRITICALITY_SET,
    input.criticality,
  );
  const explicitOverride = assertBoolean(
    'explicitCriticalOverrideApproval',
    input.explicitCriticalOverrideApproval,
  );
  if (input.criticalOverrideReason !== undefined && input.criticalOverrideReason !== null) {
    assertNonBlankString('criticalOverrideReason', input.criticalOverrideReason);
  }
  const lineageClosureComplete = assertBoolean(
    'lineageClosureComplete',
    input.lineageClosureComplete,
  );
  assertSafeNonNegativeInt('impactedCount', input.impactedCount);

  const blockersObj = assertPlainObject('blockers', input.blockers);
  const blockingReasons: string[] = [];

  if (criticality === 'CRITICAL_GUARD' && !explicitOverride) {
    blockingReasons.push('critical_guard_requires_explicit_override');
  } else if (
    criticality === 'CRITICAL_GUARD' &&
    explicitOverride &&
    (input.criticalOverrideReason === undefined || input.criticalOverrideReason === null)
  ) {
    blockingReasons.push('critical_guard_override_reason_required');
  }

  if (!lineageClosureComplete) {
    blockingReasons.push('lineage_closure_incomplete_or_overflow');
  }

  let totalBlockers = 0;
  for (const category of ASSET_RETIREMENT_BLOCKER_CATEGORIES) {
    const rawCount = Object.hasOwn(blockersObj, category) ? blockersObj[category] : undefined;
    const count = assertSafeNonNegativeInt(`blockers.${category}`, rawCount);
    totalBlockers += count;
    if (count > 0) {
      blockingReasons.push(`blocker:${category}:${count}`);
    }
  }

  if (blockingReasons.length === 0) {
    return {
      decision: 'RETIRE_READY',
      blockingReasons: [],
      totalBlockers: 0,
    };
  }

  return {
    decision: 'BLOCKED',
    blockingReasons,
    totalBlockers,
  };
}

export interface AssetRollbackSafetyInput {
  readonly targetRef: string;
  readonly targetRevoked: boolean;
  readonly targetQuarantined: boolean;
  readonly approvedReplacementReleaseRef: string | null;
}

export type AssetRollbackSafetyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: 'FORBIDDEN'; readonly reason: string };

/**
 * Ensures rollback or prior-version restoration never resurrects a revoked or quarantined
 * tombstone and always references a valid approved replacement release.
 */
export function evaluateAssetRollbackSafety(
  input: AssetRollbackSafetyInput,
): AssetRollbackSafetyDecision {
  assertNonBlankString('targetRef', input.targetRef);
  const targetRevoked = assertBoolean('targetRevoked', input.targetRevoked);
  const targetQuarantined = assertBoolean('targetQuarantined', input.targetQuarantined);

  if (
    input.approvedReplacementReleaseRef !== null &&
    typeof input.approvedReplacementReleaseRef !== 'string'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'approvedReplacementReleaseRef must be a string or null',
    );
  }

  if (targetRevoked || targetQuarantined) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'cannot_resurrect_revoked_or_quarantined_tombstone',
    };
  }

  if (
    input.approvedReplacementReleaseRef === null ||
    input.approvedReplacementReleaseRef.trim().length === 0
  ) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'approved_replacement_release_required',
    };
  }

  return { allowed: true };
}

export interface CheckpointCounters {
  readonly stepSeq: number;
  readonly attemptSeq: number;
  readonly budgetLedgerSeq: number;
}

export interface NativeResumeContext {
  readonly sameRuntime: boolean;
  readonly sameDeployment: boolean;
  readonly sameAccount: boolean;
  readonly nativeFormatVerified: boolean;
  readonly oldWriterFenced: boolean;
  readonly liveAclAndRevocationEnforced: boolean;
}

export interface McpDisconnectContext {
  readonly sourceGeneration: number;
  readonly targetGeneration: number;
  readonly reauthenticated: boolean;
  readonly schemaRediscovered: boolean;
  readonly schemaDigestChanged: boolean;
  readonly schemaApprovedIfChanged: boolean;
  readonly replayedIrreversibleAction: boolean;
}

export interface ProviderContinuitySwitchInput {
  readonly drillKind: ContinuityDrillKind;
  readonly failureCause: ContinuityFailureCause;
  readonly currentTier: DegradationTier;
  readonly requestedFailoverMode: FailoverMode;
  readonly accountSwitchAttempted: boolean;
  readonly capabilityEscalationAttempted?: boolean | undefined;
  readonly unresolvedUnknownActionCount: number;
  readonly retryUnknownAttempted: boolean;
  readonly sourceCounters: CheckpointCounters;
  readonly targetCounters: CheckpointCounters;
  readonly sourceLeaseRef: string;
  readonly targetLeaseRef: string;
  readonly sourceManifestRef: string;
  readonly targetManifestRef: string;
  readonly nativeResumeContext?: NativeResumeContext | undefined;
  readonly mcpContext?: McpDisconnectContext | undefined;
}

export interface ProviderContinuitySwitchDecision {
  readonly allowed: boolean;
  readonly code: 'OK' | 'FORBIDDEN' | 'CONFLICT_CAS';
  readonly recommendedTier: DegradationTier;
  readonly effectiveFailoverMode: FailoverMode;
  readonly loadsOpaque: boolean;
  readonly accountHopBlocked: boolean;
  readonly unknownActionsPreserved: boolean;
  readonly reasons: readonly string[];
}

function validateCheckpointCounters(field: string, value: unknown): CheckpointCounters {
  const obj = assertPlainObject(field, value);
  return {
    stepSeq: assertSafeNonNegativeInt(`${field}.stepSeq`, obj['stepSeq']),
    attemptSeq: assertSafeNonNegativeInt(`${field}.attemptSeq`, obj['attemptSeq']),
    budgetLedgerSeq: assertSafeNonNegativeInt(`${field}.budgetLedgerSeq`, obj['budgetLedgerSeq']),
  };
}

const NATIVE_RESUME_FLAG_REASONS: readonly (readonly [keyof NativeResumeContext, string])[] = [
  ['sameRuntime', 'native_resume_requires_same_runtime'],
  ['sameDeployment', 'native_resume_requires_same_deployment'],
  ['sameAccount', 'native_resume_requires_same_account'],
  ['nativeFormatVerified', 'native_resume_requires_verified_native_format'],
  ['oldWriterFenced', 'native_resume_requires_fenced_old_writer'],
  ['liveAclAndRevocationEnforced', 'native_resume_requires_live_acl_and_revocation'],
];

function evaluateNativeResumePreconditions(
  context: NativeResumeContext | undefined,
): readonly string[] {
  if (context === undefined) {
    return ['native_resume_preconditions_unmet_use_rebuild', 'missing_native_resume_context'];
  }

  const obj = assertPlainObject('nativeResumeContext', context);
  const failures: string[] = [];
  for (const [key, reason] of NATIVE_RESUME_FLAG_REASONS) {
    const flag = assertBoolean(`nativeResumeContext.${key}`, obj[key]);
    if (!flag) {
      failures.push(reason);
    }
  }
  return failures.length > 0
    ? ['native_resume_preconditions_unmet_use_rebuild', ...failures]
    : [];
}

function evaluateMcpDisconnectContext(
  context: McpDisconnectContext | undefined,
): readonly string[] {
  if (context === undefined) {
    return ['missing_mcp_context'];
  }

  const obj = assertPlainObject('mcpContext', context);
  const sourceGeneration = assertSafeNonNegativeInt(
    'mcpContext.sourceGeneration',
    obj['sourceGeneration'],
  );
  const targetGeneration = assertSafeNonNegativeInt(
    'mcpContext.targetGeneration',
    obj['targetGeneration'],
  );
  const reauthenticated = assertBoolean('mcpContext.reauthenticated', obj['reauthenticated']);
  const schemaRediscovered = assertBoolean(
    'mcpContext.schemaRediscovered',
    obj['schemaRediscovered'],
  );
  const schemaDigestChanged = assertBoolean(
    'mcpContext.schemaDigestChanged',
    obj['schemaDigestChanged'],
  );
  const schemaApprovedIfChanged = assertBoolean(
    'mcpContext.schemaApprovedIfChanged',
    obj['schemaApprovedIfChanged'],
  );
  const replayedIrreversibleAction = assertBoolean(
    'mcpContext.replayedIrreversibleAction',
    obj['replayedIrreversibleAction'],
  );

  const reasons: string[] = [];
  if (targetGeneration <= sourceGeneration) {
    reasons.push('mcp_generation_not_incremented');
  }
  if (!reauthenticated) {
    reasons.push('mcp_reauthentication_required');
  }
  if (!schemaRediscovered) {
    reasons.push('mcp_schema_rediscovery_required');
  }
  if (schemaDigestChanged && !schemaApprovedIfChanged) {
    reasons.push('mcp_changed_schema_requires_approval');
  }
  if (replayedIrreversibleAction) {
    reasons.push('mcp_irreversible_action_replay_forbidden');
  }
  return reasons;
}

function denyContinuitySwitch(
  code: 'FORBIDDEN' | 'CONFLICT_CAS',
  recommendedTier: DegradationTier,
  accountHopBlocked: boolean,
  unknownActionsPreserved: boolean,
  reasons: readonly string[],
): ProviderContinuitySwitchDecision {
  return {
    allowed: false,
    code,
    recommendedTier,
    effectiveFailoverMode: 'REBUILD',
    loadsOpaque: false,
    accountHopBlocked,
    unknownActionsPreserved,
    reasons,
  };
}

/**
 * Evaluates provider continuity failover, 429 anti-account-hopping, `UNKNOWN` external-effect
 * preservation, monotonic checkpoint counters, `REBUILD` vs `NATIVE_RESUME`, and MCP re-auth.
 */
export function evaluateProviderContinuitySwitch(
  input: ProviderContinuitySwitchInput,
): ProviderContinuitySwitchDecision {
  const drillKind = assertEnumMember<ContinuityDrillKind>(
    'drillKind',
    CONTINUITY_DRILL_KIND_SET,
    input.drillKind,
  );
  const failureCause = assertEnumMember<ContinuityFailureCause>(
    'failureCause',
    CONTINUITY_FAILURE_CAUSE_SET,
    input.failureCause,
  );
  const currentTier = assertEnumMember<DegradationTier>(
    'currentTier',
    DEGRADATION_TIER_SET,
    input.currentTier,
  );
  const requestedFailoverMode = assertEnumMember<FailoverMode>(
    'requestedFailoverMode',
    FAILOVER_MODE_SET,
    input.requestedFailoverMode,
  );

  const accountSwitchAttempted = assertBoolean(
    'accountSwitchAttempted',
    input.accountSwitchAttempted,
  );
  const capabilityEscalationAttempted =
    input.capabilityEscalationAttempted !== undefined
      ? assertBoolean('capabilityEscalationAttempted', input.capabilityEscalationAttempted)
      : false;
  const unresolvedUnknownActionCount = assertSafeNonNegativeInt(
    'unresolvedUnknownActionCount',
    input.unresolvedUnknownActionCount,
  );
  const retryUnknownAttempted = assertBoolean(
    'retryUnknownAttempted',
    input.retryUnknownAttempted,
  );

  const sourceCounters = validateCheckpointCounters('sourceCounters', input.sourceCounters);
  const targetCounters = validateCheckpointCounters('targetCounters', input.targetCounters);
  const sourceLeaseRef = assertNonBlankString('sourceLeaseRef', input.sourceLeaseRef);
  const sourceManifestRef = assertNonBlankString('sourceManifestRef', input.sourceManifestRef);

  if (typeof input.targetLeaseRef !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'targetLeaseRef must be a string');
  }
  if (typeof input.targetManifestRef !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'targetManifestRef must be a string');
  }

  const unknownPreserved = !(unresolvedUnknownActionCount > 0 && retryUnknownAttempted);
  const accountHopBlocked =
    (failureCause === 'RATE_LIMIT_429' || drillKind === 'RATE_LIMIT_429') &&
    accountSwitchAttempted;

  const forbiddenReasons: string[] = [];
  let forbiddenTier: DegradationTier = currentTier;

  if (failureCause === 'LEDGER_OR_AUTHZ_FAILURE') {
    forbiddenReasons.push('ledger_or_authz_failure_forces_safe_stop');
    forbiddenTier = stricterDegradationTier(forbiddenTier, 'SAFE_STOP');
  }
  if (accountHopBlocked) {
    forbiddenReasons.push('rate_limit_429_forbids_silent_account_hopping');
    forbiddenTier = stricterDegradationTier(forbiddenTier, 'CAPACITY_LIMITED');
  }
  if (failureCause === 'POLICY_ERROR' && capabilityEscalationAttempted) {
    forbiddenReasons.push('policy_error_forbids_capability_escalation');
    forbiddenTier = stricterDegradationTier(forbiddenTier, currentTier);
  }
  if (!unknownPreserved) {
    forbiddenReasons.push('unknown_external_effect_forbids_duplicate_retry');
    forbiddenTier = stricterDegradationTier(forbiddenTier, 'CORE_ONLY');
  }

  if (forbiddenReasons.length > 0) {
    return denyContinuitySwitch(
      'FORBIDDEN',
      forbiddenTier,
      accountHopBlocked,
      unknownPreserved,
      forbiddenReasons,
    );
  }

  if (
    targetCounters.stepSeq < sourceCounters.stepSeq ||
    targetCounters.attemptSeq < sourceCounters.attemptSeq ||
    targetCounters.budgetLedgerSeq < sourceCounters.budgetLedgerSeq
  ) {
    return denyContinuitySwitch(
      'CONFLICT_CAS',
      currentTier,
      false,
      unknownPreserved,
      ['checkpoint_counter_regression'],
    );
  }

  const trimmedTargetLease = input.targetLeaseRef.trim();
  const trimmedTargetManifest = input.targetManifestRef.trim();
  if (
    trimmedTargetLease.length === 0 ||
    trimmedTargetManifest.length === 0 ||
    trimmedTargetLease === sourceLeaseRef.trim() ||
    trimmedTargetManifest === sourceManifestRef.trim()
  ) {
    return denyContinuitySwitch(
      'CONFLICT_CAS',
      currentTier,
      false,
      unknownPreserved,
      ['target_lease_or_manifest_not_distinct'],
    );
  }

  let effectiveFailoverMode: FailoverMode = 'REBUILD';
  let loadsOpaque = false;

  if (requestedFailoverMode === 'NATIVE_RESUME') {
    const nativeFailures = evaluateNativeResumePreconditions(input.nativeResumeContext);
    if (nativeFailures.length > 0) {
      return denyContinuitySwitch('FORBIDDEN', currentTier, false, unknownPreserved, nativeFailures);
    }
    effectiveFailoverMode = 'NATIVE_RESUME';
    loadsOpaque = true;
  }

  if (drillKind === 'MCP_DISCONNECT') {
    const mcpFailures = evaluateMcpDisconnectContext(input.mcpContext);
    if (mcpFailures.length > 0) {
      return denyContinuitySwitch(
        'FORBIDDEN',
        stricterDegradationTier(currentTier, 'CORE_ONLY'),
        false,
        unknownPreserved,
        mcpFailures,
      );
    }
  }

  let recommendedTier = currentTier;
  if (
    drillKind === 'PROVIDER_DISCONNECT' ||
    drillKind === 'MCP_DISCONNECT' ||
    failureCause === 'PROVIDER_OUTAGE'
  ) {
    recommendedTier = stricterDegradationTier(currentTier, 'CORE_ONLY');
  } else if (
    drillKind === 'RATE_LIMIT_429' ||
    drillKind === 'QUOTA_EXHAUSTION' ||
    drillKind === 'WORKER_DRAIN' ||
    failureCause === 'RATE_LIMIT_429'
  ) {
    recommendedTier = stricterDegradationTier(currentTier, 'CAPACITY_LIMITED');
  }

  return {
    allowed: true,
    code: 'OK',
    recommendedTier,
    effectiveFailoverMode,
    loadsOpaque,
    accountHopBlocked: false,
    unknownActionsPreserved: true,
    reasons: [],
  };
}

export interface FairAgingCandidate {
  readonly requestId: string;
  readonly priority: number;
  readonly waitSec: number;
  readonly isEmergency: boolean;
}

export interface FairAgingAdmissionInput {
  readonly maxRequests: number;
  readonly occupiedSlots: number;
  readonly emergencyReserve: number;
  readonly agingThresholdSec: number;
  readonly agingBoostPerWindow?: number | undefined;
  readonly candidates: readonly FairAgingCandidate[];
}

export type FairAgingDeferReason = 'quota_capacity_exhausted' | 'emergency_reserve_protected';

export interface FairAgingDeferredCandidate {
  readonly requestId: string;
  readonly reason: FairAgingDeferReason;
  readonly effectiveScore: number;
}

export interface FairAgingAdmissionResult {
  readonly admittedIds: readonly string[];
  readonly deferred: readonly FairAgingDeferredCandidate[];
  readonly projectedOccupiedSlots: number;
  readonly overLimitFreeze: boolean;
  readonly preservedEmergencyReserve: number;
}

/**
 * Performs deterministic anti-starvation fair-aging admission (`ENGX-03`) under strict quota caps:
 * preserves existing holds without dropping active slots, protects `emergencyReserve` from
 * non-emergency saturation, and freezes new admissions when `occupiedSlots >= maxRequests`.
 */
export function evaluateFairAgingAdmission(
  input: FairAgingAdmissionInput,
): FairAgingAdmissionResult {
  const maxRequests = assertSafeNonNegativeInt('maxRequests', input.maxRequests);
  const occupiedSlots = assertSafeNonNegativeInt('occupiedSlots', input.occupiedSlots);
  const emergencyReserve = assertSafeNonNegativeInt('emergencyReserve', input.emergencyReserve);
  if (emergencyReserve > maxRequests) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `emergencyReserve (${emergencyReserve}) cannot exceed maxRequests (${maxRequests})`,
      { emergencyReserve, maxRequests },
    );
  }
  const agingThresholdSec = assertSafePositiveInt('agingThresholdSec', input.agingThresholdSec);
  const agingBoostPerWindow =
    input.agingBoostPerWindow !== undefined
      ? assertSafePositiveInt('agingBoostPerWindow', input.agingBoostPerWindow)
      : DEFAULT_AGING_BOOST_PER_WINDOW;

  if (!Array.isArray(input.candidates)) {
    throw new OpcError('VALIDATION_ERROR', 'candidates must be an array');
  }

  const thresholdBig = BigInt(agingThresholdSec);
  const boostBig = BigInt(agingBoostPerWindow);
  const seenIds = new Set<string>();

  interface ScoredCandidate {
    readonly candidate: FairAgingCandidate;
    readonly effectiveScoreBig: bigint;
    readonly effectiveScore: number;
  }

  const scored: ScoredCandidate[] = [];
  for (let i = 0; i < input.candidates.length; i += 1) {
    const rawObj = assertPlainObject(`candidates[${i}]`, input.candidates[i]);
    const requestId = assertNonBlankString(`candidates[${i}].requestId`, rawObj['requestId']);
    if (seenIds.has(requestId)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate requestId in candidates: ${requestId}`, {
        requestId,
      });
    }
    seenIds.add(requestId);

    const priority = assertSafeInteger(`candidates[${i}].priority`, rawObj['priority']);
    const waitSec = assertSafeNonNegativeInt(`candidates[${i}].waitSec`, rawObj['waitSec']);
    const isEmergency = assertBoolean(`candidates[${i}].isEmergency`, rawObj['isEmergency']);

    const agingWindows = BigInt(waitSec) / thresholdBig;
    const effectiveScoreBig = BigInt(priority) + agingWindows * boostBig;
    const effectiveScore = Number(effectiveScoreBig);
    if (!Number.isSafeInteger(effectiveScore)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `effectiveScore for candidate ${requestId} exceeds safe integer bounds`,
        { requestId, effectiveScore: effectiveScoreBig.toString() },
      );
    }

    scored.push({
      candidate: { requestId, priority, waitSec, isEmergency },
      effectiveScoreBig,
      effectiveScore,
    });
  }

  scored.sort((a, b) => {
    if (b.effectiveScoreBig !== a.effectiveScoreBig) {
      return b.effectiveScoreBig > a.effectiveScoreBig ? 1 : -1;
    }
    if (b.candidate.waitSec !== a.candidate.waitSec) {
      return b.candidate.waitSec - a.candidate.waitSec;
    }
    return compareCodeUnits(a.candidate.requestId, b.candidate.requestId);
  });

  const overLimitFreeze = occupiedSlots >= maxRequests;
  let projectedOccupied = occupiedSlots;
  const admittedIds: string[] = [];
  const deferred: FairAgingDeferredCandidate[] = [];

  for (const entry of scored) {
    if (projectedOccupied >= maxRequests) {
      deferred.push({
        requestId: entry.candidate.requestId,
        reason: 'quota_capacity_exhausted',
        effectiveScore: entry.effectiveScore,
      });
      continue;
    }

    if (!entry.candidate.isEmergency && maxRequests - (projectedOccupied + 1) < emergencyReserve) {
      deferred.push({
        requestId: entry.candidate.requestId,
        reason: 'emergency_reserve_protected',
        effectiveScore: entry.effectiveScore,
      });
      continue;
    }

    admittedIds.push(entry.candidate.requestId);
    projectedOccupied += 1;
  }

  const remainingFree = Math.max(0, maxRequests - projectedOccupied);
  const preservedEmergencyReserve = Math.min(emergencyReserve, remainingFree);

  return {
    admittedIds,
    deferred,
    projectedOccupiedSlots: projectedOccupied,
    overLimitFreeze,
    preservedEmergencyReserve,
  };
}
