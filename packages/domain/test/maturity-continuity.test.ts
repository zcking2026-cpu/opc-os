import { describe, expect, it } from 'vitest';
import {
  AssetRetirementIdSchema,
  ContinuityDrillIdSchema,
  ContinuityPlanIdSchema,
  DegradationEventIdSchema,
  OpcError,
  OperationWindowIdSchema,
  RetrospectiveIdSchema,
  SloSnapshotIdSchema,
  TechDebtIdSchema,
  assetRetirementId,
  continuityDrillId,
  continuityPlanId,
  degradationEventId,
  operationWindowId,
  retrospectiveId,
  sloSnapshotId,
  techDebtId,
} from '@opc/shared';
import {
  ASSET_CRITICALITY_LEVELS,
  ASSET_RETIREMENT_BLOCKER_CATEGORIES,
  ASSET_RETIREMENT_DECISIONS,
  COGNITIVE_HEALTH_DIMENSIONS,
  COGNITIVE_HEALTH_STATUSES,
  CONTINUITY_DRILL_KINDS,
  CONTINUITY_FAILURE_CAUSES,
  DEGRADATION_TIER_RANK,
  DEGRADATION_TIERS,
  FAILOVER_MODES,
  OPERATION_WINDOW_STATUSES,
  OPERATION_WINDOW_TRANSITIONS,
  TECH_DEBT_STATUSES,
  TECH_DEBT_TRANSITIONS,
  assertOperationWindowTransition,
  assertTechDebtTransition,
  computeNearestRankPercentile,
  evaluateAssetRetirementDecision,
  evaluateAssetRollbackSafety,
  evaluateFairAgingAdmission,
  evaluateProviderContinuitySwitch,
  evaluateSloWindowSnapshot,
  type AssetRetirementBlockers,
  type CognitiveHealthDimension,
  type CognitiveHealthMetricInput,
  type OperationWindowStatus,
  type SloWindowSnapshotInput,
  type TechDebtStatus,
} from '../src/index.js';

function expectOpcError(fn: () => void, code: OpcError['code']): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

function assertExactTransitionMatrix<S extends string>(
  states: readonly S[],
  allowedMap: ReadonlyMap<S, ReadonlySet<S>>,
  assertFn: (from: S, to: S) => void,
): void {
  for (const from of states) {
    const allowed = allowedMap.get(from) ?? new Set<S>();
    for (const to of states) {
      if (allowed.has(to)) {
        expect(() => assertFn(from, to)).not.toThrow();
      } else {
        expectOpcError(() => assertFn(from, to), 'INVALID_STATE_TRANSITION');
      }
    }
  }
}

function fullHealthyCognitiveMetrics(
  overrides: Partial<Record<CognitiveHealthDimension, CognitiveHealthMetricInput>> = {},
): Readonly<Partial<Record<CognitiveHealthDimension, CognitiveHealthMetricInput>>> {
  const base: Record<CognitiveHealthDimension, CognitiveHealthMetricInput> = {
    knowledge_freshness: { sampleCount: 25, scoreBps: 9200 },
    context_anchor_completeness: { sampleCount: 25, scoreBps: 9400 },
    evidence_coverage: { sampleCount: 25, scoreBps: 9100 },
    prediction_calibration: { sampleCount: 25, scoreBps: 8800 },
    memory_conflict_rate: { sampleCount: 25, scoreBps: 9600 },
    capability_drift: { sampleCount: 25, scoreBps: 9000 },
    repetition_rate: { sampleCount: 25, scoreBps: 9300 },
    goal_deviation: { sampleCount: 25, scoreBps: 9500 },
  };
  return { ...base, ...overrides };
}

function baseHealthySloInput(
  overrides: Partial<SloWindowSnapshotInput> = {},
): SloWindowSnapshotInput {
  return {
    windowDays: 30,
    elapsedDays: 30,
    minRequiredSamples: 100,
    latenciesMs: Array.from({ length: 100 }, (_, i) => (i + 1) * 10),
    totalAttempts: 100,
    failedAttempts: 0,
    unknownCount: 0,
    sloTargetSuccessBps: 9900,
    maxUnknownRateBps: 100,
    maxP95Ms: 1000,
    measuredRpoMs: 1000,
    maxRpoMs: 5000,
    measuredRtoMs: 5000,
    maxRtoMs: 30000,
    coldStartCostMicroUsd: 2_500_000n,
    reuseCostMicroUsd: 400_000n,
    humanMinutes: 15,
    allHardGatesPassed: true,
    cognitiveMetrics: fullHealthyCognitiveMetrics(),
    ...overrides,
  };
}

function zeroBlockers(
  overrides: Partial<AssetRetirementBlockers> = {},
): AssetRetirementBlockers {
  return {
    activeConsumers: 0,
    unresolvedEffects: 0,
    openObligations: 0,
    unreleasedResources: 0,
    unsettledCosts: 0,
    untransferredResponsibilities: 0,
    unknownDependencies: 0,
    ...overrides,
  };
}

describe('M5 Branded UUIDs in @opc/shared', () => {
  const validUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('validates and brands all 8 M5 IDs with schemas and constructors', () => {
    expect(OperationWindowIdSchema.parse(validUuid)).toBe(validUuid);
    expect(SloSnapshotIdSchema.parse(validUuid)).toBe(validUuid);
    expect(RetrospectiveIdSchema.parse(validUuid)).toBe(validUuid);
    expect(TechDebtIdSchema.parse(validUuid)).toBe(validUuid);
    expect(AssetRetirementIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ContinuityPlanIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ContinuityDrillIdSchema.parse(validUuid)).toBe(validUuid);
    expect(DegradationEventIdSchema.parse(validUuid)).toBe(validUuid);

    expect(operationWindowId(validUuid)).toBe(validUuid);
    expect(sloSnapshotId(validUuid)).toBe(validUuid);
    expect(retrospectiveId(validUuid)).toBe(validUuid);
    expect(techDebtId(validUuid)).toBe(validUuid);
    expect(assetRetirementId(validUuid)).toBe(validUuid);
    expect(continuityPlanId(validUuid)).toBe(validUuid);
    expect(continuityDrillId(validUuid)).toBe(validUuid);
    expect(degradationEventId(validUuid)).toBe(validUuid);
  });

  it('rejects invalid UUID strings with VALIDATION_ERROR', () => {
    expectOpcError(() => operationWindowId('not-a-uuid'), 'VALIDATION_ERROR');
    expectOpcError(() => sloSnapshotId('123'), 'VALIDATION_ERROR');
    expectOpcError(() => retrospectiveId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => techDebtId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => assetRetirementId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => continuityPlanId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => continuityDrillId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => degradationEventId('bad'), 'VALIDATION_ERROR');
    expect(ContinuityDrillIdSchema.safeParse('invalid').success).toBe(false);
  });
});

describe('M5 Frozen Enums & State Machines', () => {
  it('exposes frozen canonical M5 enums with exact values and severity ranking', () => {
    expect(Object.isFrozen(OPERATION_WINDOW_STATUSES)).toBe(true);
    expect(Object.isFrozen(COGNITIVE_HEALTH_DIMENSIONS)).toBe(true);
    expect(Object.isFrozen(COGNITIVE_HEALTH_STATUSES)).toBe(true);
    expect(Object.isFrozen(TECH_DEBT_STATUSES)).toBe(true);
    expect(Object.isFrozen(ASSET_CRITICALITY_LEVELS)).toBe(true);
    expect(Object.isFrozen(ASSET_RETIREMENT_DECISIONS)).toBe(true);
    expect(Object.isFrozen(ASSET_RETIREMENT_BLOCKER_CATEGORIES)).toBe(true);
    expect(Object.isFrozen(DEGRADATION_TIERS)).toBe(true);
    expect(Object.isFrozen(DEGRADATION_TIER_RANK)).toBe(true);
    expect(Object.isFrozen(CONTINUITY_DRILL_KINDS)).toBe(true);
    expect(Object.isFrozen(FAILOVER_MODES)).toBe(true);
    expect(Object.isFrozen(CONTINUITY_FAILURE_CAUSES)).toBe(true);

    expect(OPERATION_WINDOW_STATUSES).toEqual(['DRAFT', 'ACTIVE', 'CLOSED', 'ABORTED']);
    expect(COGNITIVE_HEALTH_DIMENSIONS).toEqual([
      'knowledge_freshness',
      'context_anchor_completeness',
      'evidence_coverage',
      'prediction_calibration',
      'memory_conflict_rate',
      'capability_drift',
      'repetition_rate',
      'goal_deviation',
    ]);
    expect(COGNITIVE_HEALTH_STATUSES).toEqual(['HEALTHY', 'DEGRADED', 'UNHEALTHY', 'UNKNOWN']);
    expect(TECH_DEBT_STATUSES).toEqual([
      'OPEN',
      'TRIAGED',
      'MITIGATING',
      'RESOLVED',
      'ACCEPTED_RISK',
      'WONT_FIX',
    ]);
    expect(ASSET_CRITICALITY_LEVELS).toEqual(['CRITICAL_GUARD', 'STANDARD', 'LOW']);
    expect(ASSET_RETIREMENT_DECISIONS).toEqual([
      'BLOCKED',
      'DRAINING',
      'RETIRED',
      'RESTORED_PRIOR',
    ]);
    expect(DEGRADATION_TIERS).toEqual([
      'FULL',
      'CAPACITY_LIMITED',
      'CORE_ONLY',
      'READ_ONLY',
      'SAFE_STOP',
    ]);
    expect(DEGRADATION_TIER_RANK).toEqual({
      FULL: 0,
      CAPACITY_LIMITED: 1,
      CORE_ONLY: 2,
      READ_ONLY: 3,
      SAFE_STOP: 4,
    });
    expect(CONTINUITY_DRILL_KINDS).toEqual([
      'PROVIDER_DISCONNECT',
      'RATE_LIMIT_429',
      'QUOTA_EXHAUSTION',
      'MCP_DISCONNECT',
      'WORKER_DRAIN',
    ]);
    expect(FAILOVER_MODES).toEqual(['REBUILD', 'NATIVE_RESUME']);
    expect(CONTINUITY_FAILURE_CAUSES).toEqual([
      'CAPABILITY_INSUFFICIENT',
      'DATA_INSUFFICIENT',
      'PROVIDER_OUTAGE',
      'RATE_LIMIT_429',
      'TOOL_FAILURE',
      'POLICY_ERROR',
      'LEDGER_OR_AUTHZ_FAILURE',
    ]);
  });

  it('enforces exact OperationWindowStatus transition matrix', () => {
    const expected = new Map<OperationWindowStatus, ReadonlySet<OperationWindowStatus>>([
      ['DRAFT', new Set(['ACTIVE', 'ABORTED'])],
      ['ACTIVE', new Set(['CLOSED', 'ABORTED'])],
      ['CLOSED', new Set()],
      ['ABORTED', new Set()],
    ]);
    expect(OPERATION_WINDOW_TRANSITIONS.size).toBe(OPERATION_WINDOW_STATUSES.length);
    assertExactTransitionMatrix(OPERATION_WINDOW_STATUSES, expected, assertOperationWindowTransition);
  });

  it('enforces exact TechDebtStatus transition matrix including regression reopening', () => {
    const expected = new Map<TechDebtStatus, ReadonlySet<TechDebtStatus>>([
      ['OPEN', new Set(['TRIAGED', 'MITIGATING', 'ACCEPTED_RISK', 'WONT_FIX'])],
      ['TRIAGED', new Set(['MITIGATING', 'RESOLVED', 'ACCEPTED_RISK', 'WONT_FIX'])],
      ['MITIGATING', new Set(['RESOLVED', 'ACCEPTED_RISK', 'WONT_FIX', 'OPEN'])],
      ['RESOLVED', new Set(['OPEN'])],
      ['ACCEPTED_RISK', new Set(['OPEN', 'TRIAGED', 'MITIGATING'])],
      ['WONT_FIX', new Set(['OPEN', 'TRIAGED'])],
    ]);
    expect(TECH_DEBT_TRANSITIONS.size).toBe(TECH_DEBT_STATUSES.length);
    assertExactTransitionMatrix(TECH_DEBT_STATUSES, expected, assertTechDebtTransition);
  });
});

describe('evaluateSloWindowSnapshot & nearest-rank percentiles (LIFE-05-01, LIFE-05-04, LG-05)', () => {
  it('computes exact nearest-rank percentiles without mutating unsorted inputs', () => {
    expect(computeNearestRankPercentile([], 95)).toBe(0);
    expect(computeNearestRankPercentile([42], 50)).toBe(42);
    expect(computeNearestRankPercentile([42], 99)).toBe(42);

    const twenty = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
    expect(computeNearestRankPercentile(twenty, 50)).toBe(100);
    expect(computeNearestRankPercentile(twenty, 95)).toBe(190);
    expect(computeNearestRankPercentile(twenty, 99)).toBe(200);

    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(computeNearestRankPercentile(hundred, 50)).toBe(50);
    expect(computeNearestRankPercentile(hundred, 95)).toBe(95);
    expect(computeNearestRankPercentile(hundred, 99)).toBe(99);

    expectOpcError(() => computeNearestRankPercentile([20, 10], 50), 'VALIDATION_ERROR');
    expectOpcError(() => computeNearestRankPercentile([10, 20], 0), 'VALIDATION_ERROR');
    expectOpcError(() => computeNearestRankPercentile([10, 20], 101), 'VALIDATION_ERROR');

    const unsorted = [900, 100, 500, 300, 700, 200, 800, 400, 600, 1000];
    const snapshot = [...unsorted];
    const res = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        minRequiredSamples: 10,
        latenciesMs: unsorted,
        totalAttempts: 10,
      }),
    );
    expect(unsorted).toEqual(snapshot);
    expect(res.p50Ms).toBe(500);
    expect(res.p95Ms).toBe(1000);
    expect(res.p99Ms).toBe(1000);
  });

  it('evaluates a fully healthy 30-day SLO window with exact BigInt cost separation and bps metrics', () => {
    const res = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        totalAttempts: 200,
        failedAttempts: 1,
        unknownCount: 0,
        latenciesMs: Array.from({ length: 200 }, (_, i) => (i + 1) * 4),
        coldStartCostMicroUsd: 3_000_000n,
        reuseCostMicroUsd: 500_000n,
        humanMinutes: 20,
      }),
    );

    expect(res.errorRateBps).toBe(50n); // 1/200 = 0.50% = 50 bps
    expect(res.unknownRateBps).toBe(0n);
    expect(res.errorBudgetRemainingBps).toBe(50n); // 100 - 50
    expect(res.burnRateBps).toBe(5000n); // 0.50x
    expect(res.coldStartCostMicroUsd).toBe(3_000_000n);
    expect(res.reuseCostMicroUsd).toBe(500_000n);
    expect(res.totalCostMicroUsd).toBe(3_500_000n);
    expect(res.humanMinutes).toBe(20);
    expect(res.sloPassed).toBe(true);
    expect(res.eligibleForMaturityPromotion).toBe(true);
    expect(res.blockingReasons).toEqual([]);
    for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
      expect(res.cognitiveHealth[dim].status).toBe('HEALTHY');
    }
  });

  it('rounds fractional errorRateBps and unknownRateBps UP conservatively and counts UNKNOWN against error budget', () => {
    const res = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        totalAttempts: 100_000,
        failedAttempts: 0,
        unknownCount: 1,
        latenciesMs: Array.from({ length: 100 }, () => 50),
        sloTargetSuccessBps: 10000,
        maxUnknownRateBps: 1,
      }),
    );

    // 1 / 100_000 is 0.1 bps -> ceiling rounds up to 1n bps (never silently 0n!)
    expect(res.unknownRateBps).toBe(1n);
    expect(res.errorRateBps).toBe(1n);
    expect(res.errorBudgetRemainingBps).toBe(-1n);
    expect(res.burnRateBps).toBe(1_000_000n);
    expect(res.sloPassed).toBe(false);
    expect(res.eligibleForMaturityPromotion).toBe(false);
    expect(res.blockingReasons).toContain('error_budget_exhausted');
  });

  it('enforces zero-sample honesty: 0 samples fails closed and marks missing/0-sample cognitive health UNKNOWN even after 30+ days', () => {
    const res = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        windowDays: 30,
        elapsedDays: 35,
        minRequiredSamples: 50,
        totalAttempts: 0,
        failedAttempts: 0,
        unknownCount: 0,
        latenciesMs: [],
        cognitiveMetrics: {
          knowledge_freshness: { sampleCount: 0, scoreBps: 10000 },
          // remaining 7 omitted completely
        },
      }),
    );

    expect(res.unknownRateBps).toBe(10000n);
    expect(res.errorRateBps).toBe(0n);
    expect(res.p50Ms).toBe(0);
    expect(res.p95Ms).toBe(0);
    expect(res.p99Ms).toBe(0);
    expect(res.sloPassed).toBe(false);
    expect(res.eligibleForMaturityPromotion).toBe(false);
    expect(res.blockingReasons).toContain('insufficient_samples');
    expect(res.blockingReasons).toContain('unknown_rate_exceeded');
    for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
      expect(res.cognitiveHealth[dim].status).toBe('UNKNOWN');
      expect(res.cognitiveHealth[dim].scoreBps).toBeNull();
      expect(res.blockingReasons).toContain(`cognitive_health_unknown:${dim}`);
    }
  });

  it('blocks promotion on time-elapsed alone without full samples, failed hard gates, latency/RPO/RTO breaches, or unhealthy cognitive health', () => {
    const insufficient = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        windowDays: 90,
        elapsedDays: 90,
        minRequiredSamples: 500,
        totalAttempts: 100,
      }),
    );
    expect(insufficient.eligibleForMaturityPromotion).toBe(false);
    expect(insufficient.blockingReasons).toContain('insufficient_samples');

    const unelapsedWindow = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        windowDays: 30,
        elapsedDays: 29,
      }),
    );
    expect(unelapsedWindow.sloPassed).toBe(true);
    expect(unelapsedWindow.eligibleForMaturityPromotion).toBe(false);
    expect(unelapsedWindow.blockingReasons).toEqual(['window_duration_not_elapsed']);

    const failedHardGate = evaluateSloWindowSnapshot(
      baseHealthySloInput({ allHardGatesPassed: false }),
    );
    expect(failedHardGate.sloPassed).toBe(true);
    expect(failedHardGate.eligibleForMaturityPromotion).toBe(false);
    expect(failedHardGate.blockingReasons).toEqual(['hard_gates_not_passed']);

    const missingLatencies = evaluateSloWindowSnapshot(
      baseHealthySloInput({ latenciesMs: [] }),
    );
    expect(missingLatencies.sloPassed).toBe(false);
    expect(missingLatencies.blockingReasons).toContain('missing_latency_samples');

    const breachedSlos = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        failedAttempts: 3, // 300 bps > 100 bps budget
        unknownCount: 2, // 200 bps > 100 bps maxUnknownRateBps; total bad = 500 bps
        maxP95Ms: 500, // p95 = 950 > 500
        measuredRpoMs: 6000,
        maxRpoMs: 5000,
        measuredRtoMs: 31000,
        maxRtoMs: 30000,
        cognitiveMetrics: fullHealthyCognitiveMetrics({
          capability_drift: { sampleCount: 10, scoreBps: 6500 }, // < 7000 -> UNHEALTHY
          goal_deviation: { sampleCount: 10, scoreBps: 7500 }, // 7000..8499 -> DEGRADED
        }),
      }),
    );
    expect(breachedSlos.sloPassed).toBe(false);
    expect(breachedSlos.eligibleForMaturityPromotion).toBe(false);
    expect(breachedSlos.cognitiveHealth.capability_drift.status).toBe('UNHEALTHY');
    expect(breachedSlos.cognitiveHealth.goal_deviation.status).toBe('DEGRADED');
    expect(breachedSlos.blockingReasons).toEqual(
      expect.arrayContaining([
        'unknown_rate_exceeded',
        'error_budget_exhausted',
        'p95_latency_exceeded',
        'rpo_exceeded',
        'rto_exceeded',
        'cognitive_health_unhealthy:capability_drift',
      ]),
    );
    expect(breachedSlos.blockingReasons).not.toContain('cognitive_health_unhealthy:goal_deviation');

    // DEGRADED without UNHEALTHY/UNKNOWN still allows sloPassed & promotion if hard gates passed
    const degradedOnly = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        cognitiveMetrics: fullHealthyCognitiveMetrics({
          goal_deviation: { sampleCount: 10, scoreBps: 7500 },
        }),
      }),
    );
    expect(degradedOnly.cognitiveHealth.goal_deviation.status).toBe('DEGRADED');
    expect(degradedOnly.eligibleForMaturityPromotion).toBe(true);

    // Quantitative SLOs passing alone cannot promote if any cognitive dimension is UNHEALTHY or UNKNOWN
    const quantitativePassCognitiveFail = evaluateSloWindowSnapshot(
      baseHealthySloInput({
        cognitiveMetrics: fullHealthyCognitiveMetrics({
          prediction_calibration: { sampleCount: 20, scoreBps: 5000 },
          repetition_rate: { sampleCount: 0, scoreBps: 9900 },
        }),
      }),
    );
    expect(quantitativePassCognitiveFail.sloPassed).toBe(true);
    expect(quantitativePassCognitiveFail.eligibleForMaturityPromotion).toBe(false);
    expect(quantitativePassCognitiveFail.blockingReasons).toEqual([
      'cognitive_health_unhealthy:prediction_calibration',
      'cognitive_health_unknown:repetition_rate',
    ]);
  });

  it('rejects malformed SLO inputs with VALIDATION_ERROR', () => {
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ windowDays: 0 })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSloWindowSnapshot(
          baseHealthySloInput({ totalAttempts: 10, failedAttempts: 6, unknownCount: 5 }),
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ latenciesMs: [-1] })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ latenciesMs: [12.5] })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ totalAttempts: 0, latenciesMs: [10] })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSloWindowSnapshot(
          baseHealthySloInput({
            totalAttempts: 5,
            minRequiredSamples: 1,
            latenciesMs: [10, 20, 30, 40, 50, 60],
          }),
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ coldStartCostMicroUsd: -1n })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateSloWindowSnapshot(baseHealthySloInput({ sloTargetSuccessBps: 0 })),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSloWindowSnapshot(
          baseHealthySloInput({
            cognitiveMetrics: fullHealthyCognitiveMetrics({
              evidence_coverage: {
                sampleCount: 5,
                scoreBps: 9000,
                healthyThresholdBps: 7000,
                degradedThresholdBps: 8000,
              },
            }),
          }),
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('evaluateAssetRetirementDecision & evaluateAssetRollbackSafety (LIFE-05-02, CXG-02)', () => {
  it('blocks CRITICAL_GUARD assets unless explicit override approval is granted', () => {
    const blocked = evaluateAssetRetirementDecision({
      assetRef: 'cap:dr-backup-verifier',
      criticality: 'CRITICAL_GUARD',
      explicitCriticalOverrideApproval: false,
      lineageClosureComplete: true,
      impactedCount: 0,
      blockers: zeroBlockers(),
    });
    expect(blocked).toEqual({
      decision: 'BLOCKED',
      blockingReasons: ['critical_guard_requires_explicit_override'],
      totalBlockers: 0,
    });

    const blockedMissingUndefinedReason = evaluateAssetRetirementDecision({
      assetRef: 'cap:dr-backup-verifier',
      criticality: 'CRITICAL_GUARD',
      explicitCriticalOverrideApproval: true,
      lineageClosureComplete: true,
      impactedCount: 0,
      blockers: zeroBlockers(),
    });
    expect(blockedMissingUndefinedReason).toEqual({
      decision: 'BLOCKED',
      blockingReasons: ['critical_guard_override_reason_required'],
      totalBlockers: 0,
    });

    const blockedMissingNullReason = evaluateAssetRetirementDecision({
      assetRef: 'cap:dr-backup-verifier',
      criticality: 'CRITICAL_GUARD',
      explicitCriticalOverrideApproval: true,
      criticalOverrideReason: null,
      lineageClosureComplete: true,
      impactedCount: 0,
      blockers: zeroBlockers(),
    });
    expect(blockedMissingNullReason).toEqual({
      decision: 'BLOCKED',
      blockingReasons: ['critical_guard_override_reason_required'],
      totalBlockers: 0,
    });

    expectOpcError(
      () =>
        evaluateAssetRetirementDecision({
          assetRef: 'cap:dr-backup-verifier',
          criticality: 'CRITICAL_GUARD',
          explicitCriticalOverrideApproval: true,
          criticalOverrideReason: '   ',
          lineageClosureComplete: true,
          impactedCount: 0,
          blockers: zeroBlockers(),
        }),
      'VALIDATION_ERROR',
    );

    const allowed = evaluateAssetRetirementDecision({
      assetRef: 'cap:dr-backup-verifier',
      criticality: 'CRITICAL_GUARD',
      explicitCriticalOverrideApproval: true,
      criticalOverrideReason: 'Replaced by M5 DR verifier v2',
      lineageClosureComplete: true,
      impactedCount: 0,
      blockers: zeroBlockers(),
    });
    expect(allowed).toEqual({
      decision: 'RETIRE_READY',
      blockingReasons: [],
      totalBlockers: 0,
    });
  });

  it('fails closed when reverse lineage closure overflows or is incomplete', () => {
    const res = evaluateAssetRetirementDecision({
      assetRef: 'cap:shared-skill',
      criticality: 'STANDARD',
      explicitCriticalOverrideApproval: false,
      lineageClosureComplete: false,
      impactedCount: 4096,
      blockers: zeroBlockers(),
    });
    expect(res).toEqual({
      decision: 'BLOCKED',
      blockingReasons: ['lineage_closure_incomplete_or_overflow'],
      totalBlockers: 0,
    });
  });

  it('checks all 7 blocker categories individually and sums totalBlockers', () => {
    for (const category of ASSET_RETIREMENT_BLOCKER_CATEGORIES) {
      const res = evaluateAssetRetirementDecision({
        assetRef: 'asset:test-1',
        criticality: 'LOW',
        explicitCriticalOverrideApproval: false,
        lineageClosureComplete: true,
        impactedCount: 1,
        blockers: zeroBlockers({ [category]: 3 }),
      });
      expect(res).toEqual({
        decision: 'BLOCKED',
        blockingReasons: [`blocker:${category}:3`],
        totalBlockers: 3,
      });
    }

    const multi = evaluateAssetRetirementDecision({
      assetRef: 'asset:test-all',
      criticality: 'STANDARD',
      explicitCriticalOverrideApproval: false,
      lineageClosureComplete: true,
      impactedCount: 10,
      blockers: {
        activeConsumers: 1,
        unresolvedEffects: 2,
        openObligations: 3,
        unreleasedResources: 4,
        unsettledCosts: 5,
        untransferredResponsibilities: 6,
        unknownDependencies: 7,
      },
    });
    expect(multi.decision).toBe('BLOCKED');
    expect(multi.totalBlockers).toBe(28);
    expect(multi.blockingReasons).toHaveLength(7);

    const ready = evaluateAssetRetirementDecision({
      assetRef: 'asset:clean',
      criticality: 'STANDARD',
      explicitCriticalOverrideApproval: false,
      lineageClosureComplete: true,
      impactedCount: 0,
      blockers: zeroBlockers(),
    });
    expect(ready).toEqual({
      decision: 'RETIRE_READY',
      blockingReasons: [],
      totalBlockers: 0,
    });
  });

  it('prevents resurrecting revoked or quarantined tombstones during rollback', () => {
    expect(
      evaluateAssetRollbackSafety({
        targetRef: 'release:v1-revoked',
        targetRevoked: true,
        targetQuarantined: false,
        approvedReplacementReleaseRef: 'release:v1-revoked',
      }),
    ).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'cannot_resurrect_revoked_or_quarantined_tombstone',
    });

    expect(
      evaluateAssetRollbackSafety({
        targetRef: 'release:v2-quarantined',
        targetRevoked: false,
        targetQuarantined: true,
        approvedReplacementReleaseRef: 'release:v1-clean',
      }),
    ).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'cannot_resurrect_revoked_or_quarantined_tombstone',
    });

    expect(
      evaluateAssetRollbackSafety({
        targetRef: 'release:v1-good',
        targetRevoked: false,
        targetQuarantined: false,
        approvedReplacementReleaseRef: '   ',
      }),
    ).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'approved_replacement_release_required',
    });

    expect(
      evaluateAssetRollbackSafety({
        targetRef: 'release:v1-good',
        targetRevoked: false,
        targetQuarantined: false,
        approvedReplacementReleaseRef: 'release:v1-good',
      }),
    ).toEqual({ allowed: true });
  });
});

describe('evaluateProviderContinuitySwitch (LIFE-05-03, CTY-01, CTY-02, DIST-03)', () => {
  const validSwitchBase = {
    drillKind: 'PROVIDER_DISCONNECT' as const,
    failureCause: 'PROVIDER_OUTAGE' as const,
    currentTier: 'FULL' as const,
    requestedFailoverMode: 'REBUILD' as const,
    accountSwitchAttempted: false,
    capabilityEscalationAttempted: false,
    unresolvedUnknownActionCount: 0,
    retryUnknownAttempted: false,
    sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 10 },
    targetCounters: { stepSeq: 4, attemptSeq: 3, budgetLedgerSeq: 10 },
    sourceLeaseRef: 'lease-src-1',
    targetLeaseRef: 'lease-tgt-2',
    sourceManifestRef: 'manifest-src-1',
    targetManifestRef: 'manifest-tgt-2',
  };

  it('forces SAFE_STOP on LEDGER_OR_AUTHZ_FAILURE', () => {
    const res = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
    });
    expect(res).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'SAFE_STOP',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: false,
      unknownActionsPreserved: true,
      reasons: ['ledger_or_authz_failure_forces_safe_stop'],
    });
  });

  it('blocks silent cross-account hopping on 429 while allowing same-account bounded backoff', () => {
    const hopped = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'RATE_LIMIT_429',
      failureCause: 'RATE_LIMIT_429',
      accountSwitchAttempted: true,
    });
    expect(hopped).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'CAPACITY_LIMITED',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: true,
      unknownActionsPreserved: true,
      reasons: ['rate_limit_429_forbids_silent_account_hopping'],
    });

    const sameAccount = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'RATE_LIMIT_429',
      failureCause: 'RATE_LIMIT_429',
      accountSwitchAttempted: false,
    });
    expect(sameAccount).toEqual({
      allowed: true,
      code: 'OK',
      recommendedTier: 'CAPACITY_LIMITED',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: false,
      unknownActionsPreserved: true,
      reasons: [],
    });
  });

  it('forbids capability escalation on POLICY_ERROR and duplicate retry of UNKNOWN external effects', () => {
    const policyEscalation = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      failureCause: 'POLICY_ERROR',
      capabilityEscalationAttempted: true,
    });
    expect(policyEscalation).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'FULL',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: false,
      unknownActionsPreserved: true,
      reasons: ['policy_error_forbids_capability_escalation'],
    });

    const retryUnknown = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      unresolvedUnknownActionCount: 2,
      retryUnknownAttempted: true,
    });
    expect(retryUnknown).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'CORE_ONLY',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: false,
      unknownActionsPreserved: false,
      reasons: ['unknown_external_effect_forbids_duplicate_retry'],
    });

    const preserveUnknown = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      unresolvedUnknownActionCount: 2,
      retryUnknownAttempted: false,
    });
    expect(preserveUnknown.allowed).toBe(true);
    expect(preserveUnknown.unknownActionsPreserved).toBe(true);
    expect(preserveUnknown.recommendedTier).toBe('CORE_ONLY');

    const concurrentViolations = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'RATE_LIMIT_429',
      failureCause: 'RATE_LIMIT_429',
      accountSwitchAttempted: true,
      unresolvedUnknownActionCount: 2,
      retryUnknownAttempted: true,
    });
    expect(concurrentViolations).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'CORE_ONLY',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: true,
      unknownActionsPreserved: false,
      reasons: [
        'rate_limit_429_forbids_silent_account_hopping',
        'unknown_external_effect_forbids_duplicate_retry',
      ],
    });

    const hopWithZeroUnknowns = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'RATE_LIMIT_429',
      failureCause: 'RATE_LIMIT_429',
      accountSwitchAttempted: true,
      unresolvedUnknownActionCount: 0,
      retryUnknownAttempted: true,
    });
    expect(hopWithZeroUnknowns).toEqual({
      allowed: false,
      code: 'FORBIDDEN',
      recommendedTier: 'CAPACITY_LIMITED',
      effectiveFailoverMode: 'REBUILD',
      loadsOpaque: false,
      accountHopBlocked: true,
      unknownActionsPreserved: true,
      reasons: ['rate_limit_429_forbids_silent_account_hopping'],
    });
  });

  it('enforces checkpoint counter monotonicity and distinct target lease/manifest bindings with CONFLICT_CAS', () => {
    const regressed = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      targetCounters: { stepSeq: 3, attemptSeq: 3, budgetLedgerSeq: 10 },
    });
    expect(regressed.allowed).toBe(false);
    expect(regressed.code).toBe('CONFLICT_CAS');
    expect(regressed.reasons).toEqual(['checkpoint_counter_regression']);

    const sameLease = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      targetLeaseRef: validSwitchBase.sourceLeaseRef,
    });
    expect(sameLease.allowed).toBe(false);
    expect(sameLease.code).toBe('CONFLICT_CAS');
    expect(sameLease.reasons).toEqual(['target_lease_or_manifest_not_distinct']);

    const blankManifest = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      targetManifestRef: '  ',
    });
    expect(blankManifest.allowed).toBe(false);
    expect(blankManifest.code).toBe('CONFLICT_CAS');
    expect(blankManifest.reasons).toEqual(['target_lease_or_manifest_not_distinct']);

    const paddedSameLease = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      targetLeaseRef: ` ${validSwitchBase.sourceLeaseRef} `,
    });
    expect(paddedSameLease.allowed).toBe(false);
    expect(paddedSameLease.code).toBe('CONFLICT_CAS');
    expect(paddedSameLease.reasons).toEqual(['target_lease_or_manifest_not_distinct']);

    const paddedSameManifest = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      targetManifestRef: ` ${validSwitchBase.sourceManifestRef}\t`,
    });
    expect(paddedSameManifest.allowed).toBe(false);
    expect(paddedSameManifest.code).toBe('CONFLICT_CAS');
    expect(paddedSameManifest.reasons).toEqual(['target_lease_or_manifest_not_distinct']);
  });

  it('requires all 6 NATIVE_RESUME preconditions and falls back to REBUILD when unmet', () => {
    const fullNativeContext = {
      sameRuntime: true,
      sameDeployment: true,
      sameAccount: true,
      nativeFormatVerified: true,
      oldWriterFenced: true,
      liveAclAndRevocationEnforced: true,
    };

    const allowedNative = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      requestedFailoverMode: 'NATIVE_RESUME',
      nativeResumeContext: fullNativeContext,
    });
    expect(allowedNative).toEqual({
      allowed: true,
      code: 'OK',
      recommendedTier: 'CORE_ONLY',
      effectiveFailoverMode: 'NATIVE_RESUME',
      loadsOpaque: true,
      accountHopBlocked: false,
      unknownActionsPreserved: true,
      reasons: [],
    });

    const missingContext = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      requestedFailoverMode: 'NATIVE_RESUME',
    });
    expect(missingContext.allowed).toBe(false);
    expect(missingContext.code).toBe('FORBIDDEN');
    expect(missingContext.effectiveFailoverMode).toBe('REBUILD');
    expect(missingContext.loadsOpaque).toBe(false);
    expect(missingContext.reasons).toContain('native_resume_preconditions_unmet_use_rebuild');

    for (const flag of Object.keys(fullNativeContext) as (keyof typeof fullNativeContext)[]) {
      const denied = evaluateProviderContinuitySwitch({
        ...validSwitchBase,
        requestedFailoverMode: 'NATIVE_RESUME',
        nativeResumeContext: { ...fullNativeContext, [flag]: false },
      });
      expect(denied.allowed).toBe(false);
      expect(denied.code).toBe('FORBIDDEN');
      expect(denied.effectiveFailoverMode).toBe('REBUILD');
      expect(denied.loadsOpaque).toBe(false);
      expect(denied.reasons[0]).toBe('native_resume_preconditions_unmet_use_rebuild');
    }
  });

  it('enforces MCP disconnect generation increment, re-auth, schema rediscovery, and zero irreversible replay', () => {
    const validMcp = {
      sourceGeneration: 3,
      targetGeneration: 4,
      reauthenticated: true,
      schemaRediscovered: true,
      schemaDigestChanged: false,
      schemaApprovedIfChanged: false,
      replayedIrreversibleAction: false,
    };

    const allowed = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: validMcp,
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.recommendedTier).toBe('CORE_ONLY');

    const badGen = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: { ...validMcp, targetGeneration: 3 },
    });
    expect(badGen.allowed).toBe(false);
    expect(badGen.code).toBe('FORBIDDEN');
    expect(badGen.reasons).toContain('mcp_generation_not_incremented');

    const unapprovedSchemaChange = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: { ...validMcp, schemaDigestChanged: true, schemaApprovedIfChanged: false },
    });
    expect(unapprovedSchemaChange.allowed).toBe(false);
    expect(unapprovedSchemaChange.reasons).toContain('mcp_changed_schema_requires_approval');

    const replayed = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: { ...validMcp, replayedIrreversibleAction: true },
    });
    expect(replayed.allowed).toBe(false);
    expect(replayed.reasons).toContain('mcp_irreversible_action_replay_forbidden');

    const missingMcpContext = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
    });
    expect(missingMcpContext.allowed).toBe(false);
    expect(missingMcpContext.code).toBe('FORBIDDEN');
    expect(missingMcpContext.reasons).toEqual(['missing_mcp_context']);

    const unauthenticatedMcp = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: { ...validMcp, reauthenticated: false },
    });
    expect(unauthenticatedMcp.allowed).toBe(false);
    expect(unauthenticatedMcp.code).toBe('FORBIDDEN');
    expect(unauthenticatedMcp.reasons).toContain('mcp_reauthentication_required');

    const unrediscoveredMcp = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'MCP_DISCONNECT',
      failureCause: 'TOOL_FAILURE',
      mcpContext: { ...validMcp, schemaRediscovered: false },
    });
    expect(unrediscoveredMcp.allowed).toBe(false);
    expect(unrediscoveredMcp.code).toBe('FORBIDDEN');
    expect(unrediscoveredMcp.reasons).toContain('mcp_schema_rediscovery_required');
  });

  it('preserves stricter degradation tiers across QUOTA_EXHAUSTION and WORKER_DRAIN', () => {
    const quota = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'QUOTA_EXHAUSTION',
      failureCause: 'DATA_INSUFFICIENT',
      currentTier: 'READ_ONLY',
    });
    expect(quota.allowed).toBe(true);
    expect(quota.recommendedTier).toBe('READ_ONLY');

    const workerDrain = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'WORKER_DRAIN',
      failureCause: 'CAPABILITY_INSUFFICIENT',
      currentTier: 'FULL',
    });
    expect(workerDrain.allowed).toBe(true);
    expect(workerDrain.recommendedTier).toBe('CAPACITY_LIMITED');

    const workerDrainOnOutage = evaluateProviderContinuitySwitch({
      ...validSwitchBase,
      drillKind: 'WORKER_DRAIN',
      failureCause: 'PROVIDER_OUTAGE',
      currentTier: 'FULL',
    });
    expect(workerDrainOnOutage.allowed).toBe(true);
    expect(workerDrainOnOutage.recommendedTier).toBe('CORE_ONLY');
  });
});

describe('evaluateFairAgingAdmission (ENGX-03)', () => {
  it('protects emergencyReserve from non-emergency jobs while admitting emergencies into reserve slots', () => {
    const res = evaluateFairAgingAdmission({
      maxRequests: 10,
      occupiedSlots: 7,
      emergencyReserve: 2,
      agingThresholdSec: 60,
      agingBoostPerWindow: 10,
      candidates: [
        { requestId: 'batch-high', priority: 100, waitSec: 0, isEmergency: false },
        { requestId: 'batch-med', priority: 50, waitSec: 0, isEmergency: false },
        { requestId: 'emerg-1', priority: 10, waitSec: 0, isEmergency: true },
      ],
    });

    expect(res.admittedIds).toEqual(['batch-high', 'emerg-1']);
    expect(res.deferred).toEqual([
      {
        requestId: 'batch-med',
        reason: 'emergency_reserve_protected',
        effectiveScore: 50,
      },
    ]);
    expect(res.projectedOccupiedSlots).toBe(9);
    expect(res.overLimitFreeze).toBe(false);
    expect(res.preservedEmergencyReserve).toBe(1);
  });

  it('prevents starvation via aging boost and breaks ties deterministically', () => {
    const res = evaluateFairAgingAdmission({
      maxRequests: 3,
      occupiedSlots: 0,
      emergencyReserve: 1,
      agingThresholdSec: 30,
      candidates: [
        { requestId: 'req-z', priority: 20, waitSec: 0, isEmergency: false },
        { requestId: 'req-b', priority: 5, waitSec: 60, isEmergency: false }, // 5 + 2*10 = 25
        { requestId: 'req-a', priority: 5, waitSec: 60, isEmergency: false }, // 5 + 2*10 = 25
      ],
    });

    expect(res.admittedIds).toEqual(['req-a', 'req-b']);
    expect(res.deferred).toEqual([
      {
        requestId: 'req-z',
        reason: 'emergency_reserve_protected',
        effectiveScore: 20,
      },
    ]);
    expect(res.preservedEmergencyReserve).toBe(1);
  });

  it('freezes new admissions at or over maxRequests without dropping existing occupied slots', () => {
    const overLimit = evaluateFairAgingAdmission({
      maxRequests: 5,
      occupiedSlots: 7,
      emergencyReserve: 2,
      agingThresholdSec: 30,
      candidates: [
        { requestId: 'emerg-1', priority: 100, waitSec: 120, isEmergency: true },
        { requestId: 'norm-1', priority: 10, waitSec: 0, isEmergency: false },
      ],
    });

    expect(overLimit).toEqual({
      admittedIds: [],
      deferred: [
        { requestId: 'emerg-1', reason: 'quota_capacity_exhausted', effectiveScore: 140 },
        { requestId: 'norm-1', reason: 'quota_capacity_exhausted', effectiveScore: 10 },
      ],
      projectedOccupiedSlots: 7,
      overLimitFreeze: true,
      preservedEmergencyReserve: 0,
    });

    const zeroCap = evaluateFairAgingAdmission({
      maxRequests: 0,
      occupiedSlots: 0,
      emergencyReserve: 0,
      agingThresholdSec: 15,
      agingBoostPerWindow: 25,
      candidates: [{ requestId: 'req-1', priority: 5, waitSec: 30, isEmergency: true }],
    });
    expect(zeroCap).toEqual({
      admittedIds: [],
      deferred: [{ requestId: 'req-1', reason: 'quota_capacity_exhausted', effectiveScore: 55 }],
      projectedOccupiedSlots: 0,
      overLimitFreeze: true,
      preservedEmergencyReserve: 0,
    });

    const exactLimit = evaluateFairAgingAdmission({
      maxRequests: 4,
      occupiedSlots: 4,
      emergencyReserve: 1,
      agingThresholdSec: 30,
      candidates: [
        { requestId: 'emerg-at-cap', priority: 100, waitSec: 0, isEmergency: true },
        { requestId: 'norm-at-cap', priority: 50, waitSec: 0, isEmergency: false },
      ],
    });
    expect(exactLimit).toEqual({
      admittedIds: [],
      deferred: [
        { requestId: 'emerg-at-cap', reason: 'quota_capacity_exhausted', effectiveScore: 100 },
        { requestId: 'norm-at-cap', reason: 'quota_capacity_exhausted', effectiveScore: 50 },
      ],
      projectedOccupiedSlots: 4,
      overLimitFreeze: true,
      preservedEmergencyReserve: 0,
    });
  });

  it('admits lower-scored emergency into emergencyReserve ahead of aged non-emergency and handles negative priority with aging', () => {
    const reserveProtected = evaluateFairAgingAdmission({
      maxRequests: 5,
      occupiedSlots: 3,
      emergencyReserve: 2,
      agingThresholdSec: 30,
      agingBoostPerWindow: 10,
      candidates: [
        { requestId: 'aged-normal', priority: 50, waitSec: 300, isEmergency: false }, // score 150
        { requestId: 'low-emerg', priority: 1, waitSec: 0, isEmergency: true }, // score 1
      ],
    });
    expect(reserveProtected).toEqual({
      admittedIds: ['low-emerg'],
      deferred: [
        { requestId: 'aged-normal', reason: 'emergency_reserve_protected', effectiveScore: 150 },
      ],
      projectedOccupiedSlots: 4,
      overLimitFreeze: false,
      preservedEmergencyReserve: 1,
    });

    const negativePriorityAging = evaluateFairAgingAdmission({
      maxRequests: 2,
      occupiedSlots: 0,
      emergencyReserve: 1,
      agingThresholdSec: 20,
      agingBoostPerWindow: 15,
      candidates: [
        { requestId: 'neg-aged', priority: -10, waitSec: 60, isEmergency: false }, // -10 + 3*15 = 35
        { requestId: 'pos-fresh', priority: 20, waitSec: 0, isEmergency: false }, // 20
      ],
    });
    expect(negativePriorityAging).toEqual({
      admittedIds: ['neg-aged'],
      deferred: [
        { requestId: 'pos-fresh', reason: 'emergency_reserve_protected', effectiveScore: 20 },
      ],
      projectedOccupiedSlots: 1,
      overLimitFreeze: false,
      preservedEmergencyReserve: 1,
    });
  });

  it('validates fair-aging inputs and duplicate requestIds with VALIDATION_ERROR', () => {
    expectOpcError(
      () =>
        evaluateFairAgingAdmission({
          maxRequests: 2,
          occupiedSlots: 0,
          emergencyReserve: 3,
          agingThresholdSec: 10,
          candidates: [],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateFairAgingAdmission({
          maxRequests: 2,
          occupiedSlots: 0,
          emergencyReserve: 1,
          agingThresholdSec: 0,
          candidates: [],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateFairAgingAdmission({
          maxRequests: 2,
          occupiedSlots: 0,
          emergencyReserve: 1,
          agingThresholdSec: 10,
          candidates: [
            { requestId: 'dup', priority: 1, waitSec: 0, isEmergency: false },
            { requestId: 'dup', priority: 2, waitSec: 0, isEmergency: false },
          ],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateFairAgingAdmission({
          maxRequests: 2,
          occupiedSlots: 0,
          emergencyReserve: 1,
          agingThresholdSec: 10,
          candidates: [null as unknown as { requestId: string; priority: number; waitSec: number; isEmergency: boolean }],
        }),
      'VALIDATION_ERROR',
    );
  });
});
