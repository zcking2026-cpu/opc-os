import { describe, expect, it } from 'vitest';
import {
  CalibrationSnapshotIdSchema,
  CognitiveStrategyIdSchema,
  ComputeLeaseIdSchema,
  ComputeNodeIdSchema,
  ComputePoolIdSchema,
  DistillationCheckpointIdSchema,
  DistillationJobIdSchema,
  OpcError,
  SpeculativeRunIdSchema,
  TrainingDatasetIdSchema,
  WeightPolicyIdSchema,
  calibrationSnapshotId,
  cognitiveStrategyId,
  computeLeaseId,
  computeNodeId,
  computePoolId,
  distillationCheckpointId,
  distillationJobId,
  microUsd,
  speculativeRunId,
  trainingDatasetId,
  weightPolicyId,
} from '@opc/shared';
import {
  CALIBRATION_ACTIONS,
  COGNITIVE_STRATEGY_STATUSES,
  COGNITIVE_STRATEGY_TRANSITIONS,
  COGNITIVE_TIERS,
  COMPUTE_LEASE_STATES,
  COMPUTE_NODE_STATUSES,
  COMPUTE_PLACEMENTS,
  COMPUTE_POOL_STATUSES,
  DISTILLATION_CHECKPOINT_STATUSES,
  DISTILLATION_JOB_STATUSES,
  TRAINING_DATASET_SPLITS,
  TRAINING_DATASET_STATUSES,
  WEIGHT_POLICY_MODES,
  assertCognitiveStrategyTransition,
  computeAmortizedComputeCostMicroUsd,
  computeConservativeLowerBoundBps,
  evaluateComputePlacementAndFallback,
  evaluateDistillationCheckpointPromotion,
  evaluateDistillationDatasetEligibility,
  evaluateJointCognitiveStrategy,
  evaluateRoutingWeightCalibration,
  evaluateSpeculativeSandboxCommit,
  isqrtBigInt,
  type CognitiveStrategyCandidate,
  type CognitiveStrategyStatus,
  type CognitiveTaskRequirements,
  type ComputePlacementInput,
  type DistillationCheckpointPromotionInput,
  type RoutingWeightCalibrationInput,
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

function baseCalibrationInput(
  overrides: Partial<RoutingWeightCalibrationInput> = {},
): RoutingWeightCalibrationInput {
  return {
    mode: 'HYBRID',
    policyFrozen: false,
    currentWeightBps: 5000,
    staticBaselineWeightBps: 5000,
    minWeightBps: 1000,
    maxWeightBps: 9000,
    maxStepDeltaBps: 500,
    minSampleSize: 20,
    sampleSize: 100,
    observedPasses: 96,
    unknownCount: 2,
    qualityFloorBps: 8500,
    candidateNetGainBps: 300,
    hysteresisMinGainBps: 150,
    cooldownSeconds: 3600,
    elapsedSinceLastCalibrationSec: 7200,
    versionDriftDetected: false,
    explorationSpendMicroUsd: 100_000n,
    explorationCapMicroUsd: 1_000_000n,
    proposedWeightBps: 5400,
    ...overrides,
  };
}

function baseStrategyRequirements(
  overrides: Partial<CognitiveTaskRequirements> = {},
): CognitiveTaskRequirements {
  return {
    requiredResidency: 'PRIVATE_VPC',
    requiredModalities: ['text'],
    requiresStructuredOutput: true,
    requiresTools: true,
    requiresReasoningEffort: false,
    deterministicCapable: false,
    qualityFloorBps: 8500,
    deadlineMs: 3000,
    maxBudgetMicroUsd: 100_000n,
    ...overrides,
  };
}

function baseStrategyCandidate(
  overrides: Partial<CognitiveStrategyCandidate> = {},
): CognitiveStrategyCandidate {
  return {
    profileId: 'prof-standard',
    tier: 'T2',
    authorized: true,
    versionPinned: true,
    poolAvailable: true,
    allowedResidencies: ['PRIVATE_VPC', 'LOCAL_ONLY'],
    supportedModalities: ['text', 'image'],
    supportsStructuredOutput: true,
    supportsTools: true,
    supportsReasoningEffort: true,
    qualityLowerBoundBps: 9000,
    tailLatencyMs: 1200,
    fitScoreBps: 8500,
    inferenceCostMicroUsd: 10_000n,
    retrievalCostMicroUsd: 2_000n,
    toolCostMicroUsd: 1_000n,
    verificationCostMicroUsd: 500n,
    reworkProbUpperBps: 500,
    reworkCostMicroUsd: 10_000n,
    delayLossMicroUsd: 200n,
    scarceQuotaOpportunityCostMicroUsd: 300n,
    ...overrides,
  };
}

function baseComputePlacementInput(
  overrides: Partial<ComputePlacementInput> = {},
): ComputePlacementInput {
  return {
    pool: {
      status: 'ONLINE',
      placement: 'LOCAL_GPU',
      vramCapacityMb: 24576,
      vramReservedMb: 8192,
      slotsCapacity: 8,
      slotsReserved: 3,
      emergencyReserveSlots: 2,
      observedVramMb: 24576,
      observedSlots: 8,
      observationAgeSec: 5,
      maxObservationAgeSec: 30,
      observedTempCelsius: 68,
      maxTempCelsius: 85,
      dataResidencyPolicy: 'LOCAL_ONLY',
      ...(overrides.pool ?? {}),
    },
    request: {
      requiredVramMb: 4096,
      requiredSlots: 1,
      isEmergency: false,
      requiredResidency: 'LOCAL_ONLY',
      allowRemoteFallback: false,
      ...(overrides.request ?? {}),
    },
    ...(overrides.fallback !== undefined ? { fallback: overrides.fallback } : {}),
  };
}

function baseCheckpointPromotionInput(
  overrides: Partial<DistillationCheckpointPromotionInput> = {},
): DistillationCheckpointPromotionInput {
  return {
    datasetStatus: 'VERIFIED',
    lineageClosureComplete: true,
    upstreamRevokedCount: 0,
    checkpointStatus: 'APPROVED_CANDIDATE',
    approverKind: 'human',
    evaluatorDifferentFromOwner: true,
    holdoutSampleSize: 100,
    minHoldoutSamples: 50,
    holdoutUnknownCount: 0,
    holdoutNonInferior: true,
    netEconomicGainMicroUsd: 250_000n,
    researchBudgetUsedMicroUsd: 500_000n,
    researchBudgetCapMicroUsd: 1_000_000n,
    ...overrides,
  };
}

describe('M6 Branded UUIDs in @opc/shared', () => {
  const validUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  it('validates and brands all 10 M6 IDs with schemas and constructors', () => {
    expect(WeightPolicyIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CalibrationSnapshotIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CognitiveStrategyIdSchema.parse(validUuid)).toBe(validUuid);
    expect(SpeculativeRunIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ComputePoolIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ComputeNodeIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ComputeLeaseIdSchema.parse(validUuid)).toBe(validUuid);
    expect(TrainingDatasetIdSchema.parse(validUuid)).toBe(validUuid);
    expect(DistillationJobIdSchema.parse(validUuid)).toBe(validUuid);
    expect(DistillationCheckpointIdSchema.parse(validUuid)).toBe(validUuid);

    expect(weightPolicyId(validUuid)).toBe(validUuid);
    expect(calibrationSnapshotId(validUuid)).toBe(validUuid);
    expect(cognitiveStrategyId(validUuid)).toBe(validUuid);
    expect(speculativeRunId(validUuid)).toBe(validUuid);
    expect(computePoolId(validUuid)).toBe(validUuid);
    expect(computeNodeId(validUuid)).toBe(validUuid);
    expect(computeLeaseId(validUuid)).toBe(validUuid);
    expect(trainingDatasetId(validUuid)).toBe(validUuid);
    expect(distillationJobId(validUuid)).toBe(validUuid);
    expect(distillationCheckpointId(validUuid)).toBe(validUuid);
  });

  it('rejects malformed UUIDs with VALIDATION_ERROR', () => {
    expectOpcError(() => weightPolicyId('not-a-uuid'), 'VALIDATION_ERROR');
    expectOpcError(() => computeLeaseId('12345'), 'VALIDATION_ERROR');
    expectOpcError(() => distillationCheckpointId('bad'), 'VALIDATION_ERROR');
    expect(TrainingDatasetIdSchema.safeParse('invalid').success).toBe(false);
  });
});

describe('M6 Enums and CognitiveStrategy Transition Matrix', () => {
  it('freezes all M6 enums and excludes HOLDOUT from TRAINING_DATASET_SPLITS', () => {
    expect(Object.isFrozen(WEIGHT_POLICY_MODES)).toBe(true);
    expect(WEIGHT_POLICY_MODES).toEqual(['MANUAL', 'HYBRID', 'AUTO']);
    expect(CALIBRATION_ACTIONS).toEqual(['HOLD', 'ADJUST', 'FREEZE_ROLLBACK']);
    expect(COGNITIVE_TIERS).toEqual(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']);
    expect(COGNITIVE_STRATEGY_STATUSES).toEqual([
      'DRAFT',
      'CANDIDATE',
      'ACTIVE',
      'FROZEN',
      'RETIRED',
    ]);
    expect(COMPUTE_PLACEMENTS).toEqual(['LOCAL_GPU', 'LOCAL_CPU', 'REMOTE_GATEWAY', 'EDGE']);
    expect(COMPUTE_POOL_STATUSES).toEqual([
      'ONLINE',
      'DRAINING',
      'DEGRADED',
      'ISOLATED',
      'OFFLINE',
    ]);
    expect(COMPUTE_NODE_STATUSES).toEqual(['ACTIVE', 'DRAINING', 'FENCED', 'OFFLINE']);
    expect(COMPUTE_LEASE_STATES).toEqual([
      'ACTIVE',
      'RELEASED',
      'UNKNOWN_DISCONNECTED',
      'FENCED',
    ]);
    expect(TRAINING_DATASET_SPLITS).toEqual(['TRAIN', 'VALIDATION']);
    expect(TRAINING_DATASET_SPLITS).not.toContain('HOLDOUT');
    expect(TRAINING_DATASET_STATUSES).toEqual([
      'DRAFT',
      'VERIFIED',
      'TAINTED_REVOKED',
      'EXPIRED',
    ]);
    expect(DISTILLATION_JOB_STATUSES).toEqual([
      'PENDING',
      'RUNNING',
      'COMPLETED',
      'STOPPED_BUDGET',
      'STOPPED_NO_GAIN',
      'TAINTED_ABORTED',
    ]);
    expect(DISTILLATION_CHECKPOINT_STATUSES).toEqual([
      'EVALUATING',
      'APPROVED_CANDIDATE',
      'REGISTERED_MODEL',
      'QUARANTINED',
      'RETIRED',
    ]);
  });

  it('enforces the exact 5x5 CognitiveStrategyStatus transition matrix', () => {
    const allowedMap = new Map<CognitiveStrategyStatus, ReadonlySet<CognitiveStrategyStatus>>([
      ['DRAFT', new Set(['CANDIDATE', 'RETIRED'])],
      ['CANDIDATE', new Set(['ACTIVE', 'FROZEN', 'RETIRED'])],
      ['ACTIVE', new Set(['FROZEN', 'RETIRED'])],
      ['FROZEN', new Set(['CANDIDATE', 'ACTIVE', 'RETIRED'])],
      ['RETIRED', new Set()],
    ]);
    expect(COGNITIVE_STRATEGY_TRANSITIONS.size).toBe(5);
    assertExactTransitionMatrix(
      COGNITIVE_STRATEGY_STATUSES,
      allowedMap,
      assertCognitiveStrategyTransition,
    );
  });
});

describe('Exact BigInt isqrtBigInt and Wilson 95% lower bound', () => {
  it('computes exact floor(sqrt(n)) across small and 128-bit BigInts', () => {
    expect(isqrtBigInt(0n)).toBe(0n);
    expect(isqrtBigInt(1n)).toBe(1n);
    expect(isqrtBigInt(2n)).toBe(1n);
    expect(isqrtBigInt(3n)).toBe(1n);
    expect(isqrtBigInt(4n)).toBe(2n);
    expect(isqrtBigInt(8n)).toBe(2n);
    expect(isqrtBigInt(9n)).toBe(3n);
    expect(isqrtBigInt(15n)).toBe(3n);
    expect(isqrtBigInt(16n)).toBe(4n);

    const base = 10n ** 30n;
    expect(isqrtBigInt(base * base)).toBe(base);
    expect(isqrtBigInt(base * base - 1n)).toBe(base - 1n);
    expect(isqrtBigInt(base * base + 1n)).toBe(base);

    expectOpcError(() => isqrtBigInt(-1n), 'VALIDATION_ERROR');
  });

  it('computes conservative Wilson 95% lower bound keeping UNKNOWN in denominator', () => {
    expect(computeConservativeLowerBoundBps(0, 0, 0)).toBe(0);
    expect(computeConservativeLowerBoundBps(0, 100, 10)).toBe(0);

    const smallSample = computeConservativeLowerBoundBps(3, 3, 0);
    const largeSample = computeConservativeLowerBoundBps(950, 1000, 0);
    expect(smallSample).toBe(4384);
    expect(largeSample).toBe(9346);
    expect(smallSample).toBeLessThan(largeSample);

    // UNKNOWN remains in sampleSize denominator and never counts as passed.
    const withUnknown = computeConservativeLowerBoundBps(80, 100, 20);
    const withoutUnknown = computeConservativeLowerBoundBps(80, 80, 0);
    expect(withUnknown).toBeLessThan(withoutUnknown);
    expect(withUnknown).toBe(computeConservativeLowerBoundBps(80, 100, 0));

    // Strict lower-bound invariant: lowerBoundBps * sampleSize <= observedPasses * 10000
    const pairs: ReadonlyArray<readonly [number, number, number]> = [
      [1, 1, 0],
      [1, 100, 5],
      [3, 3, 0],
      [50, 100, 10],
      [80, 100, 20],
      [950, 1000, 25],
      [1000, 1000, 0],
    ];
    for (const [k, n, u] of pairs) {
      const lb = computeConservativeLowerBoundBps(k, n, u);
      expect(BigInt(lb) * BigInt(n)).toBeLessThanOrEqual(BigInt(k) * 10_000n);
      expect(lb).toBeGreaterThanOrEqual(0);
      expect(lb).toBeLessThanOrEqual(10_000);
    }

    // Closed sample conservation checks
    expectOpcError(() => computeConservativeLowerBoundBps(5, 10, 11), 'VALIDATION_ERROR');
    expectOpcError(() => computeConservativeLowerBoundBps(8, 10, 3), 'VALIDATION_ERROR');
    expectOpcError(() => computeConservativeLowerBoundBps(-1, 10, 0), 'VALIDATION_ERROR');
  });
});

describe('evaluateRoutingWeightCalibration (LIFE-06-01, WGT-012, INT-014)', () => {
  it('immediately freezes and rolls back to static baseline on drift or quality floor breach', () => {
    const drifted = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 7200,
        staticBaselineWeightBps: 4500,
        versionDriftDetected: true,
      }),
    );
    expect(drifted).toEqual({
      action: 'FREEZE_ROLLBACK',
      nextWeightBps: 4500,
      appliedDeltaBps: -2700,
      freezePolicy: true,
      qualityLowerBoundBps: computeConservativeLowerBoundBps(96, 100, 2),
      reasons: ['provider_or_profile_version_drift_detected'],
    });

    const breached = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 7000,
        staticBaselineWeightBps: 4000,
        sampleSize: 100,
        observedPasses: 80,
        unknownCount: 15, // LB over 100 is ~7111 < 8500
        qualityFloorBps: 8500,
      }),
    );
    expect(breached.action).toBe('FREEZE_ROLLBACK');
    expect(breached.nextWeightBps).toBe(4000);
    expect(breached.freezePolicy).toBe(true);
    expect(breached.reasons).toEqual(['quality_non_inferiority_floor_breached']);

    const both = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        versionDriftDetected: true,
        observedPasses: 70,
        unknownCount: 10,
      }),
    );
    expect(both.action).toBe('FREEZE_ROLLBACK');
    expect(both.reasons).toEqual([
      'provider_or_profile_version_drift_detected',
      'quality_non_inferiority_floor_breached',
    ]);
  });

  it('holds on frozen policy, MANUAL mode, AUTO exploration exhaustion, cold-start, cooldown, and hysteresis', () => {
    const frozen = evaluateRoutingWeightCalibration(baseCalibrationInput({ policyFrozen: true }));
    expect(frozen.action).toBe('HOLD');
    expect(frozen.freezePolicy).toBe(true);
    expect(frozen.reasons).toEqual(['weight_policy_frozen']);

    const manual = evaluateRoutingWeightCalibration(baseCalibrationInput({ mode: 'MANUAL' }));
    expect(manual.action).toBe('HOLD');
    expect(manual.reasons).toEqual(['manual_mode_forbids_auto_calibration']);

    const capExhausted = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        mode: 'AUTO',
        explorationSpendMicroUsd: 1_000_001n,
        explorationCapMicroUsd: 1_000_000n,
      }),
    );
    expect(capExhausted.action).toBe('HOLD');
    expect(capExhausted.reasons).toEqual(['exploration_cap_exhausted']);

    // Cold-start holds even if small sample Wilson lower bound is below qualityFloorBps
    const coldStart = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        minSampleSize: 20,
        sampleSize: 3,
        observedPasses: 3,
        unknownCount: 0,
        qualityFloorBps: 8500,
      }),
    );
    expect(coldStart.action).toBe('HOLD');
    expect(coldStart.freezePolicy).toBe(false);
    expect(coldStart.reasons).toEqual(['insufficient_samples_cold_start_unknown']);

    const cooldown = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        cooldownSeconds: 3600,
        elapsedSinceLastCalibrationSec: 3599,
      }),
    );
    expect(cooldown.action).toBe('HOLD');
    expect(cooldown.reasons).toEqual(['cooldown_window_active']);

    const hysteresisBlocked = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 5000,
        proposedWeightBps: 5400,
        candidateNetGainBps: 149,
        hysteresisMinGainBps: 150,
      }),
    );
    expect(hysteresisBlocked.action).toBe('HOLD');
    expect(hysteresisBlocked.reasons).toEqual(['below_hysteresis_min_net_gain']);

    // Downward weight adjustment is NOT blocked by positive hysteresis gate
    const downwardAdjust = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 5000,
        proposedWeightBps: 4700,
        candidateNetGainBps: 0,
        hysteresisMinGainBps: 150,
      }),
    );
    expect(downwardAdjust.action).toBe('ADJUST');
    expect(downwardAdjust.nextWeightBps).toBe(4700);
    expect(downwardAdjust.appliedDeltaBps).toBe(-300);
  });

  it('bounds step delta and clamps within [minWeightBps, maxWeightBps], holding on zero effective change', () => {
    const bounded = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 5000,
        proposedWeightBps: 9500,
        maxStepDeltaBps: 500,
        maxWeightBps: 9000,
      }),
    );
    expect(bounded.action).toBe('ADJUST');
    expect(bounded.nextWeightBps).toBe(5500);
    expect(bounded.appliedDeltaBps).toBe(500);
    expect(bounded.reasons).toEqual([]);

    const clamped = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 8800,
        proposedWeightBps: 9500,
        maxStepDeltaBps: 500,
        maxWeightBps: 9000,
      }),
    );
    expect(clamped.action).toBe('ADJUST');
    expect(clamped.nextWeightBps).toBe(9000);
    expect(clamped.appliedDeltaBps).toBe(200);

    const noChange = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        currentWeightBps: 9000,
        proposedWeightBps: 9500,
        maxWeightBps: 9000,
      }),
    );
    expect(noChange.action).toBe('HOLD');
    expect(noChange.nextWeightBps).toBe(9000);
    expect(noChange.appliedDeltaBps).toBe(0);
    expect(noChange.reasons).toEqual(['no_effective_weight_change']);

    // AUTO within exploration cap adjusts cleanly; HYBRID is not gated by AUTO exploration cap
    const autoAdjust = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        mode: 'AUTO',
        explorationSpendMicroUsd: 1_000_000n,
        explorationCapMicroUsd: 1_000_000n,
        currentWeightBps: 5000,
        proposedWeightBps: 5300,
      }),
    );
    expect(autoAdjust.action).toBe('ADJUST');
    expect(autoAdjust.nextWeightBps).toBe(5300);

    const hybridOverAutoCap = evaluateRoutingWeightCalibration(
      baseCalibrationInput({
        mode: 'HYBRID',
        explorationSpendMicroUsd: 2_000_000n,
        explorationCapMicroUsd: 1_000_000n,
        currentWeightBps: 5000,
        proposedWeightBps: 5300,
      }),
    );
    expect(hybridOverAutoCap.action).toBe('ADJUST');
    expect(hybridOverAutoCap.nextWeightBps).toBe(5300);

    expectOpcError(
      () =>
        evaluateRoutingWeightCalibration(
          baseCalibrationInput({ minWeightBps: 6000, maxWeightBps: 5000 }),
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateRoutingWeightCalibration(
          baseCalibrationInput({
            minWeightBps: 2000,
            maxWeightBps: 8000,
            staticBaselineWeightBps: 1500,
          }),
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateRoutingWeightCalibration(
          baseCalibrationInput({
            minWeightBps: 2000,
            maxWeightBps: 8000,
            currentWeightBps: 8500,
          }),
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('evaluateJointCognitiveStrategy & evaluateSpeculativeSandboxCommit (LIFE-06-02, A36, SCH-009)', () => {
  it('filters Stage-1 hard constraints and returns NO_FEASIBLE_PROFILE when empty', () => {
    const res = evaluateJointCognitiveStrategy({
      requirements: baseStrategyRequirements(),
      candidates: [
        baseStrategyCandidate({ profileId: 'unauth', authorized: false }),
        baseStrategyCandidate({ profileId: 'unpinned', versionPinned: false }),
        baseStrategyCandidate({ profileId: 'no-pool', poolAvailable: false }),
        baseStrategyCandidate({ profileId: 'bad-residency', allowedResidencies: ['PUBLIC_CLOUD'] }),
        baseStrategyCandidate({ profileId: 'no-modality', supportedModalities: ['audio'] }),
        baseStrategyCandidate({ profileId: 'no-json', supportsStructuredOutput: false }),
        baseStrategyCandidate({ profileId: 'no-tools', supportsTools: false }),
        baseStrategyCandidate({ profileId: 'low-qual', qualityLowerBoundBps: 8499 }),
        baseStrategyCandidate({ profileId: 'slow', tailLatencyMs: 3001 }),
        baseStrategyCandidate({
          profileId: 'over-budget',
          inferenceCostMicroUsd: 99_000n,
          reworkProbUpperBps: 1,
          reworkCostMicroUsd: 1n, // ceil(1 * 1 / 10000) = 1n -> pushes over 100_000n
        }),
      ],
    });

    expect(res.status).toBe('NO_FEASIBLE_PROFILE');
    expect(res.selected).toBeNull();
    expect(res.rankedFeasible).toEqual([]);
    expect(res.paretoFrontierIds).toEqual([]);
    expect(res.rejections.find((r) => r.profileId === 'unauth')?.reasons).toContain(
      'unauthorized_profile',
    );
    expect(res.rejections.find((r) => r.profileId === 'over-budget')?.reasons).toContain(
      'expected_cost_exceeds_budget',
    );
  });

  it('protects T0 deterministic profiles against LLM override (SCH-002)', () => {
    const res = evaluateJointCognitiveStrategy({
      requirements: baseStrategyRequirements({ deterministicCapable: true }),
      candidates: [
        baseStrategyCandidate({
          profileId: 'llm-cheap',
          tier: 'T1',
          inferenceCostMicroUsd: 1_000n,
          retrievalCostMicroUsd: 0n,
          toolCostMicroUsd: 0n,
          verificationCostMicroUsd: 0n,
          reworkProbUpperBps: 0,
          reworkCostMicroUsd: 0n,
          delayLossMicroUsd: 0n,
          scarceQuotaOpportunityCostMicroUsd: 0n,
        }),
        baseStrategyCandidate({
          profileId: 't0-script',
          tier: 'T0',
          inferenceCostMicroUsd: 5_000n,
          retrievalCostMicroUsd: 0n,
          toolCostMicroUsd: 0n,
          verificationCostMicroUsd: 0n,
          reworkProbUpperBps: 0,
          reworkCostMicroUsd: 0n,
          delayLossMicroUsd: 0n,
          scarceQuotaOpportunityCostMicroUsd: 0n,
        }),
      ],
    });

    expect(res.status).toBe('SELECTED');
    expect(res.selected?.profileId).toBe('t0-script');
    expect(res.rankedFeasible.map((c) => c.profileId)).toEqual(['t0-script']);
    expect(res.rejections).toContainEqual({
      profileId: 'llm-cheap',
      reasons: ['deterministic_t0_cannot_be_overridden_by_llm'],
    });

    // When no T0 passes Stage 1, feasible non-T0 candidate may still be selected.
    const noFeasibleT0 = evaluateJointCognitiveStrategy({
      requirements: baseStrategyRequirements({ deterministicCapable: true, requiresReasoningEffort: true }),
      candidates: [
        baseStrategyCandidate({ profileId: 't0-no-reason', tier: 'T0', supportsReasoningEffort: false }),
        baseStrategyCandidate({ profileId: 't2-reason', tier: 'T2', supportsReasoningEffort: true }),
      ],
    });
    expect(noFeasibleT0.status).toBe('SELECTED');
    expect(noFeasibleT0.selected?.profileId).toBe('t2-reason');
    expect(noFeasibleT0.rejections).toContainEqual({
      profileId: 't0-no-reason',
      reasons: ['reasoning_effort_unsupported'],
    });

    expectOpcError(
      () =>
        evaluateJointCognitiveStrategy({
          requirements: baseStrategyRequirements(),
          candidates: [
            baseStrategyCandidate({ profileId: 'dup' }),
            baseStrategyCandidate({ profileId: 'dup' }),
          ],
        }),
      'VALIDATION_ERROR',
    );
  });

  it('computes exact Pareto frontier and deterministic Stage-2 ranking', () => {
    const res = evaluateJointCognitiveStrategy({
      requirements: baseStrategyRequirements({ qualityFloorBps: 8000 }),
      candidates: [
        // Cost = 10000 + 2000 + 1000 + 500 + ceil(500*10000/10000)=500 + 200 + 300 = 14500
        baseStrategyCandidate({
          profileId: 'pareto-balanced',
          inferenceCostMicroUsd: 10_000n,
          tailLatencyMs: 900,
          qualityLowerBoundBps: 9000,
          fitScoreBps: 8500,
        }),
        // Dominated by pareto-balanced (higher cost, higher latency, lower quality)
        baseStrategyCandidate({
          profileId: 'dominated',
          inferenceCostMicroUsd: 15_000n,
          tailLatencyMs: 1200,
          qualityLowerBoundBps: 8800,
          fitScoreBps: 9500,
        }),
        // Non-dominated: higher cost, but faster latency and higher quality
        baseStrategyCandidate({
          profileId: 'pareto-fast-high',
          inferenceCostMicroUsd: 20_000n,
          tailLatencyMs: 400,
          qualityLowerBoundBps: 9700,
          fitScoreBps: 9100,
        }),
        // Ties minimum cost with pareto-balanced, lower fitScoreBps, same latency/quality? Make higher latency so dominated on Pareto!
        baseStrategyCandidate({
          profileId: 'tie-cost-lower-fit',
          inferenceCostMicroUsd: 10_000n,
          tailLatencyMs: 1100,
          qualityLowerBoundBps: 9000,
          fitScoreBps: 8000,
        }),
      ],
    });

    expect(res.status).toBe('SELECTED');
    expect(res.selected?.profileId).toBe('pareto-balanced');
    expect(res.selected?.expectedTotalCostMicroUsd).toBe(microUsd(14_500n));
    expect(res.rankedFeasible.map((c) => c.profileId)).toEqual([
      'pareto-balanced',
      'tie-cost-lower-fit',
      'dominated',
      'pareto-fast-high',
    ]);
    expect(res.paretoFrontierIds).toEqual(['pareto-balanced', 'pareto-fast-high']);
  });

  it('picks a Pareto-optimal minimum-cost winner when a minimum-cost candidate with higher fitScore is strictly Pareto-dominated', () => {
    const res = evaluateJointCognitiveStrategy({
      requirements: baseStrategyRequirements({ qualityFloorBps: 8000 }),
      candidates: [
        baseStrategyCandidate({
          profileId: 'a-dominated',
          inferenceCostMicroUsd: 10_000n,
          tailLatencyMs: 1200,
          qualityLowerBoundBps: 8600,
          fitScoreBps: 9500,
        }),
        baseStrategyCandidate({
          profileId: 'b-pareto',
          inferenceCostMicroUsd: 10_000n,
          tailLatencyMs: 600,
          qualityLowerBoundBps: 9200,
          fitScoreBps: 8000,
        }),
      ],
    });

    expect(res.status).toBe('SELECTED');
    expect(res.rankedFeasible[0]?.profileId).toBe('a-dominated');
    expect(res.rankedFeasible[0]?.paretoOptimal).toBe(false);
    expect(res.selected?.profileId).toBe('b-pareto');
    expect(res.selected?.paretoOptimal).toBe(true);
    expect(res.paretoFrontierIds).toEqual(['b-pareto']);
  });

  it('enforces sandbox isolation, zero side effects, all-branch billing, and single winner commit (SCH-009)', () => {
    const committed = evaluateSpeculativeSandboxCommit({
      sandboxIsolated: true,
      externalSideEffectsBlocked: true,
      rootBudgetCapMicroUsd: 100_000n,
      branches: [
        {
          branchRef: 'b-2',
          costMicroUsd: 25_000n,
          verifiedPassed: true,
          qualityScoreBps: 9200,
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-1',
          costMicroUsd: 20_000n,
          verifiedPassed: true,
          qualityScoreBps: 9200, // tie quality -> cheaper cost wins
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-3',
          costMicroUsd: 15_000n,
          verifiedPassed: false,
          qualityScoreBps: 9900, // unverified cannot win
          attemptedExternalSideEffect: false,
        },
      ],
    });

    expect(committed).toEqual({
      allowed: true,
      code: 'OK',
      winnerBranchRef: 'b-1',
      discardedBranchRefs: ['b-2', 'b-3'],
      totalBranchesCostMicroUsd: microUsd(60_000n),
      losersMustNotPublish: true,
      reasons: [],
    });

    const overBudget = evaluateSpeculativeSandboxCommit({
      sandboxIsolated: true,
      externalSideEffectsBlocked: true,
      rootBudgetCapMicroUsd: 59_999n,
      branches: [
        {
          branchRef: 'b-1',
          costMicroUsd: 30_000n,
          verifiedPassed: true,
          qualityScoreBps: 9000,
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-2',
          costMicroUsd: 30_000n,
          verifiedPassed: true,
          qualityScoreBps: 8500,
          attemptedExternalSideEffect: false,
        },
      ],
    });
    expect(overBudget.allowed).toBe(false);
    expect(overBudget.code).toBe('BUDGET_EXCEEDED');
    expect(overBudget.winnerBranchRef).toBeNull();
    expect(overBudget.totalBranchesCostMicroUsd).toBe(microUsd(60_000n));

    const sideEffect = evaluateSpeculativeSandboxCommit({
      sandboxIsolated: true,
      externalSideEffectsBlocked: true,
      rootBudgetCapMicroUsd: 100_000n,
      branches: [
        {
          branchRef: 'b-1',
          costMicroUsd: 10_000n,
          verifiedPassed: true,
          qualityScoreBps: 9000,
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-2',
          costMicroUsd: 10_000n,
          verifiedPassed: false,
          qualityScoreBps: 5000,
          attemptedExternalSideEffect: true,
        },
      ],
    });
    expect(sideEffect.allowed).toBe(false);
    expect(sideEffect.code).toBe('FORBIDDEN');
    expect(sideEffect.winnerBranchRef).toBeNull();

    const nonePassed = evaluateSpeculativeSandboxCommit({
      sandboxIsolated: true,
      externalSideEffectsBlocked: true,
      rootBudgetCapMicroUsd: 100_000n,
      branches: [
        {
          branchRef: 'b-1',
          costMicroUsd: 10_000n,
          verifiedPassed: false,
          qualityScoreBps: 4000,
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-2',
          costMicroUsd: 12_000n,
          verifiedPassed: false,
          qualityScoreBps: 5000,
          attemptedExternalSideEffect: false,
        },
      ],
    });
    expect(nonePassed.allowed).toBe(true);
    expect(nonePassed.winnerBranchRef).toBeNull();
    expect(nonePassed.discardedBranchRefs).toEqual(['b-1', 'b-2']);
    expect(nonePassed.totalBranchesCostMicroUsd).toBe(microUsd(22_000n));

    expectOpcError(
      () =>
        evaluateSpeculativeSandboxCommit({
          sandboxIsolated: true,
          externalSideEffectsBlocked: true,
          rootBudgetCapMicroUsd: 100_000n,
          branches: [
            {
              branchRef: 'only-one',
              costMicroUsd: 10_000n,
              verifiedPassed: true,
              qualityScoreBps: 9000,
              attemptedExternalSideEffect: false,
            },
          ],
        }),
      'VALIDATION_ERROR',
    );

    const unisolated = evaluateSpeculativeSandboxCommit({
      sandboxIsolated: false,
      externalSideEffectsBlocked: false,
      rootBudgetCapMicroUsd: 100_000n,
      branches: [
        {
          branchRef: 'b-a',
          costMicroUsd: 10_000n,
          verifiedPassed: true,
          qualityScoreBps: 9000,
          attemptedExternalSideEffect: false,
        },
        {
          branchRef: 'b-b',
          costMicroUsd: 10_000n,
          verifiedPassed: true,
          qualityScoreBps: 9000,
          attemptedExternalSideEffect: false,
        },
      ],
    });
    expect(unisolated.allowed).toBe(false);
    expect(unisolated.code).toBe('FORBIDDEN');
    expect(unisolated.reasons).toEqual([
      'sandbox_isolation_required',
      'external_side_effects_must_be_blocked',
    ]);

    expectOpcError(
      () =>
        evaluateSpeculativeSandboxCommit({
          sandboxIsolated: true,
          externalSideEffectsBlocked: true,
          rootBudgetCapMicroUsd: 100_000n,
          branches: [
            {
              branchRef: 'dup',
              costMicroUsd: 10_000n,
              verifiedPassed: true,
              qualityScoreBps: 9000,
              attemptedExternalSideEffect: false,
            },
            {
              branchRef: 'dup',
              costMicroUsd: 10_000n,
              verifiedPassed: true,
              qualityScoreBps: 9000,
              attemptedExternalSideEffect: false,
            },
          ],
        }),
      'VALIDATION_ERROR',
    );
  });
});

describe('evaluateComputePlacementAndFallback & computeAmortizedComputeCostMicroUsd (LIFE-06-04, ENGX-03, GSE-02)', () => {
  it('admits primary GPU placement and protects emergencyReserveSlots for non-emergency requests', () => {
    const primary = evaluateComputePlacementAndFallback(baseComputePlacementInput());
    expect(primary).toEqual({
      decision: 'ADMIT_PRIMARY',
      admitted: true,
      freezePool: false,
      projectedVramReservedMb: 12288,
      projectedSlotsReserved: 4,
      preservedVramReservedMb: 8192,
      preservedSlotsReserved: 3,
      primaryRejectionReasons: [],
      reasons: [],
    });

    // 8 capacity, 6 reserved, 2 emergencyReserveSlots -> non-emergency blocked, emergency admitted
    const nonEmergencyBlocked = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'ONLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 8192,
          slotsCapacity: 8,
          slotsReserved: 6,
          emergencyReserveSlots: 2,
          observedVramMb: 24576,
          observedSlots: 8,
          observationAgeSec: 5,
          maxObservationAgeSec: 30,
          observedTempCelsius: 68,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'LOCAL_ONLY',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        },
      }),
    );
    expect(nonEmergencyBlocked.decision).toBe('DENY_FREEZE');
    expect(nonEmergencyBlocked.admitted).toBe(false);
    expect(nonEmergencyBlocked.reasons).toContain('emergency_reserve_slots_protected');

    const emergencyAdmitted = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'ONLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 8192,
          slotsCapacity: 8,
          slotsReserved: 6,
          emergencyReserveSlots: 2,
          observedVramMb: 24576,
          observedSlots: 8,
          observationAgeSec: 5,
          maxObservationAgeSec: 30,
          observedTempCelsius: 68,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'LOCAL_ONLY',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: true,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        },
      }),
    );
    expect(emergencyAdmitted.decision).toBe('ADMIT_PRIMARY');
    expect(emergencyAdmitted.projectedSlotsReserved).toBe(7);
  });

  it('freezes without truncating reserved on stale/thermal/dropped observation and enforces all 4 remote fallback checks', () => {
    const droppedObservation = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'ONLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 12000,
          slotsCapacity: 8,
          slotsReserved: 4,
          emergencyReserveSlots: 1,
          observedVramMb: 8000, // dropped below reserved 12000!
          observedSlots: 8,
          observationAgeSec: 5,
          maxObservationAgeSec: 30,
          observedTempCelsius: 70,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'LOCAL_ONLY',
        },
      }),
    );
    expect(droppedObservation.decision).toBe('DENY_FREEZE');
    expect(droppedObservation.freezePool).toBe(true);
    expect(droppedObservation.preservedVramReservedMb).toBe(12000);
    expect(droppedObservation.preservedSlotsReserved).toBe(4);
    expect(droppedObservation.reasons).toContain('observed_vram_below_reserved_freeze');

    // Private/LOCAL_ONLY data MUST NOT fall back to REMOTE_GATEWAY
    const blockedExfil = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'OFFLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 0,
          slotsCapacity: 8,
          slotsReserved: 0,
          emergencyReserveSlots: 1,
          observedVramMb: 24576,
          observedSlots: 8,
          observationAgeSec: 2,
          maxObservationAgeSec: 30,
          observedTempCelsius: 55,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'LOCAL_ONLY',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: true,
          remoteResidencyAllowed: false,
        },
        fallback: {
          targetResidencyPolicy: 'REGIONAL_CLOUD',
          remoteResidencyAllowed: false,
          contextRebuilt: true,
          tokenizerRecalculated: true,
          qualityFloorVerified: true,
        },
      }),
    );
    expect(blockedExfil.decision).toBe('DENY_FREEZE');
    expect(blockedExfil.reasons).toContain('fallback_residency_or_export_forbidden');

    // Compliant remote fallback with all 4 gates verified succeeds
    const validFallback = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'DEGRADED',
          vramCapacityMb: 24576,
          vramReservedMb: 0,
          slotsCapacity: 8,
          slotsReserved: 0,
          emergencyReserveSlots: 1,
          observedVramMb: 24576,
          observedSlots: 8,
          observationAgeSec: 2,
          maxObservationAgeSec: 30,
          observedTempCelsius: 90, // thermal limit exceeded on local
          maxTempCelsius: 85,
          dataResidencyPolicy: 'PRIVATE_VPC',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
        },
        fallback: {
          targetResidencyPolicy: 'PRIVATE_VPC',
          remoteResidencyAllowed: true,
          contextRebuilt: true,
          tokenizerRecalculated: true,
          qualityFloorVerified: true,
        },
      }),
    );
    expect(validFallback.decision).toBe('FALLBACK_REMOTE');
    expect(validFallback.admitted).toBe(true);
    expect(validFallback.freezePool).toBe(true);
    expect(validFallback.primaryRejectionReasons).toContain('thermal_limit_exceeded');

    // Missing any rebuild/tokenizer/quality/targetResidency check blocks fallback
    const incompleteFallback = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'ONLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 0,
          slotsCapacity: 8,
          slotsReserved: 0,
          emergencyReserveSlots: 1,
          observedVramMb: null,
          observedSlots: null,
          observationAgeSec: 31, // also stale
          maxObservationAgeSec: 30,
          observedTempCelsius: 60,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'PRIVATE_VPC',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
        },
        fallback: {
          targetResidencyPolicy: 'PRIVATE_VPC',
          remoteResidencyAllowed: true,
          contextRebuilt: false,
          tokenizerRecalculated: false,
          qualityFloorVerified: false,
        },
      }),
    );
    expect(incompleteFallback.decision).toBe('DENY_FREEZE');
    expect(incompleteFallback.freezePool).toBe(true);
    expect(incompleteFallback.reasons).toEqual([
      'missing_pool_observation',
      'stale_pool_observation',
      'fallback_context_not_rebuilt',
      'fallback_tokenizer_not_recalculated',
      'fallback_quality_floor_unverified',
    ]);

    // Unconditionally forbids remote fallback for LOCAL_ONLY / PRIVATE_LOCAL / AIR_GAPPED even when flags are true
    for (const restrictedResidency of ['LOCAL_ONLY', 'local_only', 'PRIVATE_LOCAL', 'AIR_GAPPED']) {
      const restrictedFallback = evaluateComputePlacementAndFallback(
        baseComputePlacementInput({
          pool: {
            status: 'OFFLINE',
            vramCapacityMb: 24576,
            vramReservedMb: 0,
            slotsCapacity: 8,
            slotsReserved: 0,
            emergencyReserveSlots: 1,
            observedVramMb: 24576,
            observedSlots: 8,
            observationAgeSec: 2,
            maxObservationAgeSec: 30,
            observedTempCelsius: 60,
            maxTempCelsius: 85,
            dataResidencyPolicy: restrictedResidency,
          },
          request: {
            requiredVramMb: 4096,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: restrictedResidency,
            allowRemoteFallback: true,
            remoteResidencyAllowed: true,
          },
          fallback: {
            targetResidencyPolicy: restrictedResidency,
            remoteResidencyAllowed: true,
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
          },
        }),
      );
      expect(restrictedFallback.decision).toBe('DENY_FREEZE');
      expect(restrictedFallback.reasons).toContain('fallback_residency_or_export_forbidden');
    }

    // Fallback context alone cannot authorize remote export when request omitted remoteResidencyAllowed
    const requestOmittedOptIn = evaluateComputePlacementAndFallback(
      baseComputePlacementInput({
        pool: {
          status: 'OFFLINE',
          vramCapacityMb: 24576,
          vramReservedMb: 0,
          slotsCapacity: 8,
          slotsReserved: 0,
          emergencyReserveSlots: 1,
          observedVramMb: 24576,
          observedSlots: 8,
          observationAgeSec: 2,
          maxObservationAgeSec: 30,
          observedTempCelsius: 60,
          maxTempCelsius: 85,
          dataResidencyPolicy: 'PRIVATE_VPC',
        },
        request: {
          requiredVramMb: 4096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: undefined,
        },
        fallback: {
          targetResidencyPolicy: 'PRIVATE_VPC',
          remoteResidencyAllowed: true,
          contextRebuilt: true,
          tokenizerRecalculated: true,
          qualityFloorVerified: true,
        },
      }),
    );
    expect(requestOmittedOptIn.decision).toBe('DENY_FREEZE');
    expect(requestOmittedOptIn.reasons).toContain('fallback_residency_or_export_forbidden');

    // Null thermal observation freezes LOCAL_GPU / EDGE / undefined placement, while REMOTE_GATEWAY / LOCAL_CPU allow null
    for (const thermalRequiredPlacement of ['LOCAL_GPU', 'EDGE', undefined] as const) {
      const missingThermal = evaluateComputePlacementAndFallback(
        baseComputePlacementInput({
          pool: {
            status: 'ONLINE',
            placement: thermalRequiredPlacement,
            vramCapacityMb: 24576,
            vramReservedMb: 0,
            slotsCapacity: 8,
            slotsReserved: 0,
            emergencyReserveSlots: 1,
            observedVramMb: 24576,
            observedSlots: 8,
            observationAgeSec: 2,
            maxObservationAgeSec: 30,
            observedTempCelsius: null,
            maxTempCelsius: 85,
            dataResidencyPolicy: 'LOCAL_ONLY',
          },
        }),
      );
      expect(missingThermal.decision).toBe('DENY_FREEZE');
      expect(missingThermal.freezePool).toBe(true);
      expect(missingThermal.reasons).toContain('missing_thermal_observation');
    }

    for (const nonThermalPlacement of ['REMOTE_GATEWAY', 'LOCAL_CPU'] as const) {
      const allowedWithoutThermal = evaluateComputePlacementAndFallback(
        baseComputePlacementInput({
          pool: {
            status: 'ONLINE',
            placement: nonThermalPlacement,
            vramCapacityMb: 24576,
            vramReservedMb: 0,
            slotsCapacity: 8,
            slotsReserved: 0,
            emergencyReserveSlots: 1,
            observedVramMb: 24576,
            observedSlots: 8,
            observationAgeSec: 2,
            maxObservationAgeSec: 30,
            observedTempCelsius: null,
            maxTempCelsius: 85,
            dataResidencyPolicy: 'LOCAL_ONLY',
          },
        }),
      );
      expect(allowedWithoutThermal.decision).toBe('ADMIT_PRIMARY');
      expect(allowedWithoutThermal.admitted).toBe(true);
    }
  });

  it('computes exact BigInt ceiling amortized compute cost and conserves largest-remainder allocation', () => {
    // 1000ms * (3_600_000n + 720_000n) / 3_600_000n = 1000n + 200n = 1200n
    // Odd duration to force ceiling + remainder tie-break: 1000ms with 10n/hr -> ceil(10000 / 3600000) = 1n
    const res = computeAmortizedComputeCostMicroUsd({
      durationMs: 1_800_000, // 0.5h
      hardwareHourlyRateMicroUsd: 10_001n, // ceil(10001 * 0.5) = 5001n
      energyHourlyRateMicroUsd: 2_000n, // 1000n
      consumers: [
        { consumerId: 'task-b', weight: 1n },
        { consumerId: 'task-a', weight: 1n },
      ],
    });
    expect(res.hardwareCostMicroUsd).toBe(microUsd(5_001n));
    expect(res.energyCostMicroUsd).toBe(microUsd(1_000n));
    expect(res.totalMicroUsd).toBe(microUsd(6_001n));
    expect(res.suspenseMicroUsd).toBe(microUsd(0n));
    // Remainder 1 goes to 'task-a' via consumerId ASC tie-break
    expect(res.allocations).toEqual([
      { consumerId: 'task-a', weight: 1n, allocatedMicroUsd: microUsd(3_001n) },
      { consumerId: 'task-b', weight: 1n, allocatedMicroUsd: microUsd(3_000n) },
    ]);

    const zeroConsumers = computeAmortizedComputeCostMicroUsd({
      durationMs: 3_600_000,
      hardwareHourlyRateMicroUsd: 500n,
      energyHourlyRateMicroUsd: 100n,
      consumers: [],
    });
    expect(zeroConsumers.totalMicroUsd).toBe(microUsd(600n));
    expect(zeroConsumers.suspenseMicroUsd).toBe(microUsd(600n));
    expect(zeroConsumers.allocations).toEqual([]);

    const zeroWeights = computeAmortizedComputeCostMicroUsd({
      durationMs: 123_456,
      hardwareHourlyRateMicroUsd: 9_999n,
      energyHourlyRateMicroUsd: 1_111n,
      consumers: [{ consumerId: 'idle', weight: 0n }],
    });
    expect(zeroWeights.suspenseMicroUsd).toBe(zeroWeights.totalMicroUsd);
    expect(zeroWeights.allocations).toEqual([]);

    const primeSplit = computeAmortizedComputeCostMicroUsd({
      durationMs: 123_457,
      hardwareHourlyRateMicroUsd: 1_234_567n,
      energyHourlyRateMicroUsd: 98_765n,
      consumers: [
        { consumerId: 'c3', weight: 7n },
        { consumerId: 'c1', weight: 3n },
        { consumerId: 'c2', weight: 5n },
      ],
    });
    const allocatedSum = primeSplit.allocations.reduce(
      (acc, line) => acc + line.allocatedMicroUsd,
      0n,
    );
    expect(allocatedSum + primeSplit.suspenseMicroUsd).toBe(primeSplit.totalMicroUsd);
  });
});

describe('Distillation Dataset Eligibility & Checkpoint Promotion (LIFE-06-03, R-02, ADV-09)', () => {
  it('blocks HOLDOUT split, invalid splits, missing rights/ToS/PII, revoked upstream, zero sources, or expired dataset', () => {
    const clean = evaluateDistillationDatasetEligibility({
      split: 'TRAIN',
      rightsRef: 'license:internal-commercial-v1',
      providerTosAllowsDistillation: true,
      piiCleared: true,
      upstreamRevokedCount: 0,
      sourceCount: 5,
      expired: false,
    });
    expect(clean).toEqual({
      eligible: true,
      recommendedStatus: 'VERIFIED',
      reasons: [],
    });

    const holdout = evaluateDistillationDatasetEligibility({
      split: 'HOLDOUT',
      rightsRef: '   ',
      providerTosAllowsDistillation: false,
      piiCleared: false,
      upstreamRevokedCount: 2,
      sourceCount: 0,
      expired: true,
    });
    expect(holdout.eligible).toBe(false);
    expect(holdout.recommendedStatus).toBe('TAINTED_REVOKED');
    expect(holdout.reasons).toEqual([
      'holdout_split_strictly_forbidden_for_training',
      'missing_dataset_rights_reference',
      'provider_tos_forbids_distillation',
      'pii_clearance_required',
      'upstream_source_revoked_tainted',
      'dataset_requires_at_least_one_source',
      'training_dataset_expired',
    ]);

    const unknownSplit = evaluateDistillationDatasetEligibility({
      split: 'TEST',
      rightsRef: 'license:ok',
      providerTosAllowsDistillation: true,
      piiCleared: true,
      upstreamRevokedCount: 0,
      sourceCount: 1,
      expired: false,
    });
    expect(unknownSplit.eligible).toBe(false);
    expect(unknownSplit.reasons).toEqual(['invalid_training_dataset_split']);

    const lowercaseHoldout = evaluateDistillationDatasetEligibility({
      split: ' holdout ',
      rightsRef: 'license:ok',
      providerTosAllowsDistillation: true,
      piiCleared: true,
      upstreamRevokedCount: 0,
      sourceCount: 1,
      expired: false,
    });
    expect(lowercaseHoldout.eligible).toBe(false);
    expect(lowercaseHoldout.reasons).toEqual(['holdout_split_strictly_forbidden_for_training']);
  });

  it('enforces anti-fake-unlearning quarantine, human-only approval, SoD, holdout non-inferiority, economic gain, and budget cap', () => {
    const approved = evaluateDistillationCheckpointPromotion(baseCheckpointPromotionInput());
    expect(approved).toEqual({
      eligible: true,
      mustQuarantine: false,
      reasons: [],
    });

    const tainted = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({
        datasetStatus: 'TAINTED_REVOKED',
        lineageClosureComplete: false,
        upstreamRevokedCount: 1,
      }),
    );
    expect(tainted.eligible).toBe(false);
    expect(tainted.mustQuarantine).toBe(true);
    expect(tainted.reasons).toContain('training_dataset_not_verified');
    expect(tainted.reasons).toContain('training_lineage_closure_incomplete');
    expect(tainted.reasons).toContain('upstream_training_source_revoked_quarantine_required');

    const alreadyQuarantined = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({ checkpointStatus: 'QUARANTINED' }),
    );
    expect(alreadyQuarantined.eligible).toBe(false);
    expect(alreadyQuarantined.mustQuarantine).toBe(true);
    expect(alreadyQuarantined.reasons).toEqual(['checkpoint_already_quarantined']);

    const registeredModel = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({ checkpointStatus: 'REGISTERED_MODEL' }),
    );
    expect(registeredModel.eligible).toBe(false);
    expect(registeredModel.mustQuarantine).toBe(false);
    expect(registeredModel.reasons).toEqual(['checkpoint_already_registered_model']);

    const evaluatingCheckpoint = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({ checkpointStatus: 'EVALUATING' }),
    );
    expect(evaluatingCheckpoint.eligible).toBe(false);
    expect(evaluatingCheckpoint.mustQuarantine).toBe(false);
    expect(evaluatingCheckpoint.reasons).toEqual(['checkpoint_not_yet_approved_candidate']);

    const retiredCheckpoint = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({ checkpointStatus: 'RETIRED' }),
    );
    expect(retiredCheckpoint.eligible).toBe(false);
    expect(retiredCheckpoint.mustQuarantine).toBe(false);
    expect(retiredCheckpoint.reasons).toEqual(['checkpoint_already_retired']);

    const agentApprove = evaluateDistillationCheckpointPromotion(
      baseCheckpointPromotionInput({
        approverKind: 'agent',
        evaluatorDifferentFromOwner: false,
        holdoutSampleSize: 10,
        minHoldoutSamples: 50,
        holdoutUnknownCount: 11,
        holdoutNonInferior: false,
        netEconomicGainMicroUsd: 0n,
        researchBudgetUsedMicroUsd: 1_000_001n,
      }),
    );
    expect(agentApprove.eligible).toBe(false);
    expect(agentApprove.mustQuarantine).toBe(false);
    expect(agentApprove.reasons).toEqual([
      'human_only_distilled_model_approval_required',
      'evaluator_must_differ_from_distillation_owner',
      'insufficient_holdout_evaluation_samples',
      'holdout_unknown_count_exceeds_sample_size',
      'holdout_non_inferiority_failed',
      'non_positive_net_economic_gain',
      'research_budget_cap_exceeded',
    ]);
  });
});
