import { OpcError, microUsd, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import { ACTOR_KINDS, type ActorKind } from './commands.js';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const WEIGHT_POLICY_MODES = Object.freeze(['MANUAL', 'HYBRID', 'AUTO'] as const);

export type WeightPolicyMode = (typeof WEIGHT_POLICY_MODES)[number];

export const CALIBRATION_ACTIONS = Object.freeze(['HOLD', 'ADJUST', 'FREEZE_ROLLBACK'] as const);

export type CalibrationAction = (typeof CALIBRATION_ACTIONS)[number];

export const COGNITIVE_TIERS = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const);

export type CognitiveTier = (typeof COGNITIVE_TIERS)[number];

export const COGNITIVE_STRATEGY_STATUSES = Object.freeze([
  'DRAFT',
  'CANDIDATE',
  'ACTIVE',
  'FROZEN',
  'RETIRED',
] as const);

export type CognitiveStrategyStatus = (typeof COGNITIVE_STRATEGY_STATUSES)[number];

export const COGNITIVE_STRATEGY_TRANSITIONS: TransitionMap<CognitiveStrategyStatus> =
  buildTransitionMap<CognitiveStrategyStatus>({
    DRAFT: ['CANDIDATE', 'RETIRED'],
    CANDIDATE: ['ACTIVE', 'FROZEN', 'RETIRED'],
    ACTIVE: ['FROZEN', 'RETIRED'],
    FROZEN: ['CANDIDATE', 'ACTIVE', 'RETIRED'],
    RETIRED: [],
  });

/**
 * Validates a `CognitiveStrategyStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertCognitiveStrategyTransition(
  from: CognitiveStrategyStatus,
  to: CognitiveStrategyStatus,
): void {
  assertTransition('CognitiveStrategyStatus', COGNITIVE_STRATEGY_TRANSITIONS, from, to);
}

export const COMPUTE_PLACEMENTS = Object.freeze([
  'LOCAL_GPU',
  'LOCAL_CPU',
  'REMOTE_GATEWAY',
  'EDGE',
] as const);

export type ComputePlacement = (typeof COMPUTE_PLACEMENTS)[number];

export const COMPUTE_POOL_STATUSES = Object.freeze([
  'ONLINE',
  'DRAINING',
  'DEGRADED',
  'ISOLATED',
  'OFFLINE',
] as const);

export type ComputePoolStatus = (typeof COMPUTE_POOL_STATUSES)[number];

export const COMPUTE_NODE_STATUSES = Object.freeze([
  'ACTIVE',
  'DRAINING',
  'FENCED',
  'OFFLINE',
] as const);

export type ComputeNodeStatus = (typeof COMPUTE_NODE_STATUSES)[number];

export const COMPUTE_LEASE_STATES = Object.freeze([
  'ACTIVE',
  'RELEASED',
  'UNKNOWN_DISCONNECTED',
  'FENCED',
] as const);

export type ComputeLeaseState = (typeof COMPUTE_LEASE_STATES)[number];

export const TRAINING_DATASET_SPLITS = Object.freeze(['TRAIN', 'VALIDATION'] as const);

export type TrainingDatasetSplit = (typeof TRAINING_DATASET_SPLITS)[number];

export const TRAINING_DATASET_STATUSES = Object.freeze([
  'DRAFT',
  'VERIFIED',
  'TAINTED_REVOKED',
  'EXPIRED',
] as const);

export type TrainingDatasetStatus = (typeof TRAINING_DATASET_STATUSES)[number];

export const DISTILLATION_JOB_STATUSES = Object.freeze([
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'STOPPED_BUDGET',
  'STOPPED_NO_GAIN',
  'TAINTED_ABORTED',
] as const);

export type DistillationJobStatus = (typeof DISTILLATION_JOB_STATUSES)[number];

export const DISTILLATION_CHECKPOINT_STATUSES = Object.freeze([
  'EVALUATING',
  'APPROVED_CANDIDATE',
  'REGISTERED_MODEL',
  'QUARANTINED',
  'RETIRED',
] as const);

export type DistillationCheckpointStatus = (typeof DISTILLATION_CHECKPOINT_STATUSES)[number];

export const MS_PER_HOUR = 3_600_000n;
export const MAX_COMPUTE_ALLOCATION_CONSUMERS = 4096;

const FULL_BPS = 10_000;
const FULL_BPS_BIGINT = 10_000n;
// Wilson 95% z = 1.96 = 196 / 100 -> z^2 = 38416 / 10000
const WILSON_Z2_NUM = 38_416n;
const WILSON_Z2_DEN = 10_000n;

const WEIGHT_POLICY_MODE_SET: ReadonlySet<string> = new Set(WEIGHT_POLICY_MODES);
const COGNITIVE_TIER_SET: ReadonlySet<string> = new Set(COGNITIVE_TIERS);
const COMPUTE_PLACEMENT_SET: ReadonlySet<string> = new Set(COMPUTE_PLACEMENTS);
const COMPUTE_POOL_STATUS_SET: ReadonlySet<string> = new Set(COMPUTE_POOL_STATUSES);
const TRAINING_DATASET_SPLIT_SET: ReadonlySet<string> = new Set(TRAINING_DATASET_SPLITS);
const TRAINING_DATASET_STATUS_SET: ReadonlySet<string> = new Set(TRAINING_DATASET_STATUSES);
const DISTILLATION_CHECKPOINT_STATUS_SET: ReadonlySet<string> = new Set(
  DISTILLATION_CHECKPOINT_STATUSES,
);
const ACTOR_KIND_SET: ReadonlySet<string> = new Set(ACTOR_KINDS);
const LOCAL_ONLY_RESIDENCY_POLICIES: ReadonlySet<string> = new Set([
  'LOCAL_ONLY',
  'PRIVATE_LOCAL',
  'AIR_GAPPED',
]);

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

function assertNonNegativeSafeInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertPositiveSafeInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a positive safe integer`, {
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

function assertNonNegativeBigInt(field: string, value: unknown): MicroUsd {
  return nonNegativeMicroUsd(assertBigIntValue(field, value));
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

function assertStringArray(field: string, value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array`, { field });
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    result.push(assertNonBlankString(`${field}[${i}]`, value[i]));
  }
  return result;
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Exact Newton's method integer square root: returns `floor(sqrt(n))` for `n >= 0n`.
 */
export function isqrtBigInt(n: bigint): bigint {
  const valid = assertBigIntValue('n', n);
  if (valid < 0n) {
    throw new OpcError('VALIDATION_ERROR', 'isqrtBigInt requires a non-negative bigint', {
      n: valid.toString(),
    });
  }
  if (valid < 2n) {
    return valid;
  }

  let x0 = 1n << BigInt((valid.toString(2).length + 1) >> 1);
  let x1 = (x0 + valid / x0) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + valid / x0) >> 1n;
  }
  return x0;
}

/**
 * Computes the exact `BigInt` Wilson 95% (`z = 1.96`) conservative lower bound in basis points (`0..10000`),
 * keeping `unknownCount` in the `sampleSize` denominator and never counting `UNKNOWN` as passed.
 */
export function computeConservativeLowerBoundBps(
  observedPasses: number,
  sampleSize: number,
  unknownCount: number,
): number {
  const kNum = assertNonNegativeSafeInt('observedPasses', observedPasses);
  const nNum = assertNonNegativeSafeInt('sampleSize', sampleSize);
  const uNum = assertNonNegativeSafeInt('unknownCount', unknownCount);

  const k = BigInt(kNum);
  const n = BigInt(nNum);
  const u = BigInt(uNum);

  if (u > n || k > n - u) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount are required',
      {
        observedPasses: kNum,
        sampleSize: nNum,
        unknownCount: uNum,
      },
    );
  }

  if (n === 0n || k === 0n) {
    return 0;
  }

  const numCenter = n * (2n * WILSON_Z2_DEN * k + WILSON_Z2_NUM);
  const radicand = WILSON_Z2_NUM * (4n * WILSON_Z2_DEN * n * k * (n - k) + WILSON_Z2_NUM * n * n);
  const sqrtFloor = isqrtBigInt(radicand);
  const ceilSqrt = sqrtFloor * sqrtFloor === radicand ? sqrtFloor : sqrtFloor + 1n;
  const numerator = numCenter - ceilSqrt;
  if (numerator <= 0n) {
    return 0;
  }

  const denominator = 2n * n * (n * WILSON_Z2_DEN + WILSON_Z2_NUM);
  return Number((numerator * FULL_BPS_BIGINT) / denominator);
}

export interface RoutingWeightCalibrationInput {
  readonly mode: WeightPolicyMode;
  readonly policyFrozen: boolean;
  readonly currentWeightBps: number;
  readonly staticBaselineWeightBps: number;
  readonly minWeightBps: number;
  readonly maxWeightBps: number;
  readonly maxStepDeltaBps: number;
  readonly minSampleSize: number;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly qualityFloorBps: number;
  readonly candidateNetGainBps: number;
  readonly hysteresisMinGainBps: number;
  readonly cooldownSeconds: number;
  readonly elapsedSinceLastCalibrationSec: number;
  readonly versionDriftDetected: boolean;
  readonly explorationSpendMicroUsd: bigint;
  readonly explorationCapMicroUsd: bigint;
  readonly proposedWeightBps: number;
}

export interface RoutingWeightCalibrationDecision {
  readonly action: CalibrationAction;
  readonly nextWeightBps: number;
  readonly appliedDeltaBps: number;
  readonly freezePolicy: boolean;
  readonly qualityLowerBoundBps: number;
  readonly reasons: readonly string[];
}

/**
 * Evaluates feedback-driven routing weight calibration (`LIFE-06-01`, `WGT-012`, `INT-014`)
 * with version-drift and quality non-inferiority rollback, cold-start refusal, cooldown,
 * hysteresis anti-flap, and bounded step clamping.
 */
export function evaluateRoutingWeightCalibration(
  input: RoutingWeightCalibrationInput,
): RoutingWeightCalibrationDecision {
  const obj = assertPlainObject('input', input);
  const mode = assertEnumMember<WeightPolicyMode>('mode', WEIGHT_POLICY_MODE_SET, obj['mode']);
  const policyFrozen = assertBoolean('policyFrozen', obj['policyFrozen']);
  const currentWeightBps = assertBoundedInt(
    'currentWeightBps',
    obj['currentWeightBps'],
    0,
    FULL_BPS,
  );
  const staticBaselineWeightBps = assertBoundedInt(
    'staticBaselineWeightBps',
    obj['staticBaselineWeightBps'],
    0,
    FULL_BPS,
  );
  const minWeightBps = assertBoundedInt('minWeightBps', obj['minWeightBps'], 0, FULL_BPS);
  const maxWeightBps = assertBoundedInt('maxWeightBps', obj['maxWeightBps'], 0, FULL_BPS);
  if (minWeightBps > maxWeightBps) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `minWeightBps (${minWeightBps}) cannot exceed maxWeightBps (${maxWeightBps})`,
      { minWeightBps, maxWeightBps },
    );
  }
  if (staticBaselineWeightBps < minWeightBps || staticBaselineWeightBps > maxWeightBps) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `staticBaselineWeightBps (${staticBaselineWeightBps}) must be within [minWeightBps (${minWeightBps}), maxWeightBps (${maxWeightBps})]`,
      { staticBaselineWeightBps, minWeightBps, maxWeightBps },
    );
  }
  if (currentWeightBps < minWeightBps || currentWeightBps > maxWeightBps) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `currentWeightBps (${currentWeightBps}) must be within [minWeightBps (${minWeightBps}), maxWeightBps (${maxWeightBps})]`,
      { currentWeightBps, minWeightBps, maxWeightBps },
    );
  }
  const maxStepDeltaBps = assertBoundedInt('maxStepDeltaBps', obj['maxStepDeltaBps'], 0, FULL_BPS);
  const minSampleSize = assertPositiveSafeInt('minSampleSize', obj['minSampleSize']);
  const sampleSize = assertNonNegativeSafeInt('sampleSize', obj['sampleSize']);
  const observedPasses = assertNonNegativeSafeInt('observedPasses', obj['observedPasses']);
  const unknownCount = assertNonNegativeSafeInt('unknownCount', obj['unknownCount']);
  const qualityFloorBps = assertBoundedInt('qualityFloorBps', obj['qualityFloorBps'], 0, FULL_BPS);
  const candidateNetGainBps = assertSafeInteger(
    'candidateNetGainBps',
    obj['candidateNetGainBps'],
  );
  const hysteresisMinGainBps = assertNonNegativeSafeInt(
    'hysteresisMinGainBps',
    obj['hysteresisMinGainBps'],
  );
  const cooldownSeconds = assertNonNegativeSafeInt('cooldownSeconds', obj['cooldownSeconds']);
  const elapsedSinceLastCalibrationSec = assertNonNegativeSafeInt(
    'elapsedSinceLastCalibrationSec',
    obj['elapsedSinceLastCalibrationSec'],
  );
  const versionDriftDetected = assertBoolean('versionDriftDetected', obj['versionDriftDetected']);
  const explorationSpendMicroUsd = assertNonNegativeBigInt(
    'explorationSpendMicroUsd',
    obj['explorationSpendMicroUsd'],
  );
  const explorationCapMicroUsd = assertNonNegativeBigInt(
    'explorationCapMicroUsd',
    obj['explorationCapMicroUsd'],
  );
  const proposedWeightBps = assertBoundedInt(
    'proposedWeightBps',
    obj['proposedWeightBps'],
    0,
    FULL_BPS,
  );

  const qualityLowerBoundBps = computeConservativeLowerBoundBps(
    observedPasses,
    sampleSize,
    unknownCount,
  );

  const rollbackReasons: string[] = [];
  if (versionDriftDetected) {
    rollbackReasons.push('provider_or_profile_version_drift_detected');
  }
  if (sampleSize >= minSampleSize && qualityLowerBoundBps < qualityFloorBps) {
    rollbackReasons.push('quality_non_inferiority_floor_breached');
  }
  if (rollbackReasons.length > 0) {
    return {
      action: 'FREEZE_ROLLBACK',
      nextWeightBps: staticBaselineWeightBps,
      appliedDeltaBps: staticBaselineWeightBps - currentWeightBps,
      freezePolicy: true,
      qualityLowerBoundBps,
      reasons: rollbackReasons,
    };
  }

  const hold = (freeze: boolean, reason: string): RoutingWeightCalibrationDecision => ({
    action: 'HOLD',
    nextWeightBps: currentWeightBps,
    appliedDeltaBps: 0,
    freezePolicy: freeze,
    qualityLowerBoundBps,
    reasons: [reason],
  });

  if (policyFrozen) {
    return hold(true, 'weight_policy_frozen');
  }
  if (mode === 'MANUAL') {
    return hold(false, 'manual_mode_forbids_auto_calibration');
  }
  if (mode === 'AUTO' && explorationSpendMicroUsd > explorationCapMicroUsd) {
    return hold(false, 'exploration_cap_exhausted');
  }
  if (sampleSize < minSampleSize) {
    return hold(false, 'insufficient_samples_cold_start_unknown');
  }
  if (elapsedSinceLastCalibrationSec < cooldownSeconds) {
    return hold(false, 'cooldown_window_active');
  }
  if (proposedWeightBps > currentWeightBps && candidateNetGainBps < hysteresisMinGainBps) {
    return hold(false, 'below_hysteresis_min_net_gain');
  }

  const clampedProposal = Math.min(maxWeightBps, Math.max(minWeightBps, proposedWeightBps));
  const rawDelta = clampedProposal - currentWeightBps;
  const boundedDelta = Math.max(-maxStepDeltaBps, Math.min(maxStepDeltaBps, rawDelta));
  const nextWeightBps = Math.min(
    maxWeightBps,
    Math.max(minWeightBps, currentWeightBps + boundedDelta),
  );
  const appliedDeltaBps = nextWeightBps - currentWeightBps;

  if (nextWeightBps === currentWeightBps) {
    return hold(false, 'no_effective_weight_change');
  }

  return {
    action: 'ADJUST',
    nextWeightBps,
    appliedDeltaBps,
    freezePolicy: false,
    qualityLowerBoundBps,
    reasons: [],
  };
}

export interface CognitiveTaskRequirements {
  readonly requiredResidency: string;
  readonly requiredModalities: readonly string[];
  readonly requiresStructuredOutput: boolean;
  readonly requiresTools: boolean;
  readonly requiresReasoningEffort: boolean;
  readonly deterministicCapable: boolean;
  readonly qualityFloorBps: number;
  readonly deadlineMs: number;
  readonly maxBudgetMicroUsd: bigint;
}

export interface CognitiveStrategyCandidate {
  readonly profileId: string;
  readonly tier: CognitiveTier;
  readonly authorized: boolean;
  readonly versionPinned: boolean;
  readonly poolAvailable: boolean;
  readonly allowedResidencies: readonly string[];
  readonly supportedModalities: readonly string[];
  readonly supportsStructuredOutput: boolean;
  readonly supportsTools: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly qualityLowerBoundBps: number;
  readonly tailLatencyMs: number;
  readonly fitScoreBps: number;
  readonly inferenceCostMicroUsd: bigint;
  readonly retrievalCostMicroUsd: bigint;
  readonly toolCostMicroUsd: bigint;
  readonly verificationCostMicroUsd: bigint;
  readonly reworkProbUpperBps: number;
  readonly reworkCostMicroUsd: bigint;
  readonly delayLossMicroUsd: bigint;
  readonly scarceQuotaOpportunityCostMicroUsd: bigint;
}

export interface JointCognitiveStrategyInput {
  readonly requirements: CognitiveTaskRequirements;
  readonly candidates: readonly CognitiveStrategyCandidate[];
}

export interface CognitiveStrategyRejection {
  readonly profileId: string;
  readonly reasons: readonly string[];
}

export interface RankedCognitiveStrategyProfile {
  readonly profileId: string;
  readonly tier: CognitiveTier;
  readonly expectedTotalCostMicroUsd: MicroUsd;
  readonly reworkExpectedCostMicroUsd: MicroUsd;
  readonly qualityLowerBoundBps: number;
  readonly qualityMarginBps: number;
  readonly tailLatencyMs: number;
  readonly fitScoreBps: number;
  readonly paretoOptimal: boolean;
}

export interface JointCognitiveStrategyDecision {
  readonly status: 'SELECTED' | 'NO_FEASIBLE_PROFILE';
  readonly selected: RankedCognitiveStrategyProfile | null;
  readonly rankedFeasible: readonly RankedCognitiveStrategyProfile[];
  readonly paretoFrontierIds: readonly string[];
  readonly rejections: readonly CognitiveStrategyRejection[];
}

interface InternalFeasibleCandidate {
  readonly profileId: string;
  readonly tier: CognitiveTier;
  readonly expectedTotalCostMicroUsd: MicroUsd;
  readonly reworkExpectedCostMicroUsd: MicroUsd;
  readonly qualityLowerBoundBps: number;
  readonly qualityMarginBps: number;
  readonly tailLatencyMs: number;
  readonly fitScoreBps: number;
}

function strictlyDominatesPareto(
  a: InternalFeasibleCandidate,
  b: InternalFeasibleCandidate,
): boolean {
  return (
    a.expectedTotalCostMicroUsd <= b.expectedTotalCostMicroUsd &&
    a.tailLatencyMs <= b.tailLatencyMs &&
    a.qualityLowerBoundBps >= b.qualityLowerBoundBps &&
    (a.expectedTotalCostMicroUsd < b.expectedTotalCostMicroUsd ||
      a.tailLatencyMs < b.tailLatencyMs ||
      a.qualityLowerBoundBps > b.qualityLowerBoundBps)
  );
}

/**
 * Evaluates Stage-1 hard filtering, `T0` deterministic non-override (`SCH-002`), and Stage-2
 * Pareto expected-full-cost optimization (`LIFE-06-02`, `A36`) using exact `BigInt` math.
 */
export function evaluateJointCognitiveStrategy(
  input: JointCognitiveStrategyInput,
): JointCognitiveStrategyDecision {
  const rootObj = assertPlainObject('input', input);
  const reqObj = assertPlainObject('requirements', rootObj['requirements']);

  const requiredResidency = assertNonBlankString(
    'requirements.requiredResidency',
    reqObj['requiredResidency'],
  );
  const requiredModalities = assertStringArray(
    'requirements.requiredModalities',
    reqObj['requiredModalities'],
  );
  const requiresStructuredOutput = assertBoolean(
    'requirements.requiresStructuredOutput',
    reqObj['requiresStructuredOutput'],
  );
  const requiresTools = assertBoolean('requirements.requiresTools', reqObj['requiresTools']);
  const requiresReasoningEffort = assertBoolean(
    'requirements.requiresReasoningEffort',
    reqObj['requiresReasoningEffort'],
  );
  const deterministicCapable = assertBoolean(
    'requirements.deterministicCapable',
    reqObj['deterministicCapable'],
  );
  const qualityFloorBps = assertBoundedInt(
    'requirements.qualityFloorBps',
    reqObj['qualityFloorBps'],
    0,
    FULL_BPS,
  );
  const deadlineMs = assertNonNegativeSafeInt('requirements.deadlineMs', reqObj['deadlineMs']);
  const maxBudgetMicroUsd = assertNonNegativeBigInt(
    'requirements.maxBudgetMicroUsd',
    reqObj['maxBudgetMicroUsd'],
  );

  if (!Array.isArray(rootObj['candidates'])) {
    throw new OpcError('VALIDATION_ERROR', 'candidates must be an array');
  }

  const seenIds = new Set<string>();
  const stage1Passed: InternalFeasibleCandidate[] = [];
  const rejections: CognitiveStrategyRejection[] = [];

  for (let i = 0; i < rootObj['candidates'].length; i += 1) {
    const raw = assertPlainObject(`candidates[${i}]`, rootObj['candidates'][i]);
    const profileId = assertNonBlankString(`candidates[${i}].profileId`, raw['profileId']);
    if (seenIds.has(profileId)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate profileId in candidates: ${profileId}`, {
        profileId,
      });
    }
    seenIds.add(profileId);

    const tier = assertEnumMember<CognitiveTier>(
      `candidates[${i}].tier`,
      COGNITIVE_TIER_SET,
      raw['tier'],
    );
    const authorized = assertBoolean(`candidates[${i}].authorized`, raw['authorized']);
    const versionPinned = assertBoolean(`candidates[${i}].versionPinned`, raw['versionPinned']);
    const poolAvailable = assertBoolean(`candidates[${i}].poolAvailable`, raw['poolAvailable']);
    const allowedResidencies = assertStringArray(
      `candidates[${i}].allowedResidencies`,
      raw['allowedResidencies'],
    );
    const supportedModalities = assertStringArray(
      `candidates[${i}].supportedModalities`,
      raw['supportedModalities'],
    );
    const supportsStructuredOutput = assertBoolean(
      `candidates[${i}].supportsStructuredOutput`,
      raw['supportsStructuredOutput'],
    );
    const supportsTools = assertBoolean(`candidates[${i}].supportsTools`, raw['supportsTools']);
    const supportsReasoningEffort = assertBoolean(
      `candidates[${i}].supportsReasoningEffort`,
      raw['supportsReasoningEffort'],
    );
    const qualityLowerBoundBps = assertBoundedInt(
      `candidates[${i}].qualityLowerBoundBps`,
      raw['qualityLowerBoundBps'],
      0,
      FULL_BPS,
    );
    const tailLatencyMs = assertNonNegativeSafeInt(
      `candidates[${i}].tailLatencyMs`,
      raw['tailLatencyMs'],
    );
    const fitScoreBps = assertBoundedInt(
      `candidates[${i}].fitScoreBps`,
      raw['fitScoreBps'],
      0,
      FULL_BPS,
    );
    const inferenceCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].inferenceCostMicroUsd`,
      raw['inferenceCostMicroUsd'],
    );
    const retrievalCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].retrievalCostMicroUsd`,
      raw['retrievalCostMicroUsd'],
    );
    const toolCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].toolCostMicroUsd`,
      raw['toolCostMicroUsd'],
    );
    const verificationCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].verificationCostMicroUsd`,
      raw['verificationCostMicroUsd'],
    );
    const reworkProbUpperBps = assertBoundedInt(
      `candidates[${i}].reworkProbUpperBps`,
      raw['reworkProbUpperBps'],
      0,
      FULL_BPS,
    );
    const reworkCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].reworkCostMicroUsd`,
      raw['reworkCostMicroUsd'],
    );
    const delayLossMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].delayLossMicroUsd`,
      raw['delayLossMicroUsd'],
    );
    const scarceQuotaOpportunityCostMicroUsd = assertNonNegativeBigInt(
      `candidates[${i}].scarceQuotaOpportunityCostMicroUsd`,
      raw['scarceQuotaOpportunityCostMicroUsd'],
    );

    const reworkExpectedCostMicroUsd = microUsd(
      ceilDivBigInt(BigInt(reworkProbUpperBps) * reworkCostMicroUsd, FULL_BPS_BIGINT),
    );
    const expectedTotalCostMicroUsd = microUsd(
      inferenceCostMicroUsd +
        retrievalCostMicroUsd +
        toolCostMicroUsd +
        verificationCostMicroUsd +
        reworkExpectedCostMicroUsd +
        delayLossMicroUsd +
        scarceQuotaOpportunityCostMicroUsd,
    );

    const allowedResidencySet = new Set(allowedResidencies);
    const supportedModalitySet = new Set(supportedModalities);
    const reasons: string[] = [];

    if (!authorized) {
      reasons.push('unauthorized_profile');
    }
    if (!versionPinned) {
      reasons.push('unpinned_profile_or_model_version');
    }
    if (!poolAvailable) {
      reasons.push('compute_pool_unavailable');
    }
    if (!allowedResidencySet.has(requiredResidency)) {
      reasons.push('data_residency_or_export_forbidden');
    }
    if (requiredModalities.some((modality) => !supportedModalitySet.has(modality))) {
      reasons.push('missing_required_modality');
    }
    if (requiresStructuredOutput && !supportsStructuredOutput) {
      reasons.push('structured_output_unsupported');
    }
    if (requiresTools && !supportsTools) {
      reasons.push('tool_calling_unsupported');
    }
    if (requiresReasoningEffort && !supportsReasoningEffort) {
      reasons.push('reasoning_effort_unsupported');
    }
    if (qualityLowerBoundBps < qualityFloorBps) {
      reasons.push('quality_below_floor');
    }
    if (tailLatencyMs > deadlineMs) {
      reasons.push('tail_latency_exceeds_deadline');
    }
    if (expectedTotalCostMicroUsd > maxBudgetMicroUsd) {
      reasons.push('expected_cost_exceeds_budget');
    }

    if (reasons.length > 0) {
      rejections.push({ profileId, reasons });
      continue;
    }

    stage1Passed.push({
      profileId,
      tier,
      expectedTotalCostMicroUsd,
      reworkExpectedCostMicroUsd,
      qualityLowerBoundBps,
      qualityMarginBps: qualityLowerBoundBps - qualityFloorBps,
      tailLatencyMs,
      fitScoreBps,
    });
  }

  let feasible = stage1Passed;
  if (deterministicCapable && stage1Passed.some((candidate) => candidate.tier === 'T0')) {
    const t0Only: InternalFeasibleCandidate[] = [];
    for (const candidate of stage1Passed) {
      if (candidate.tier === 'T0') {
        t0Only.push(candidate);
      } else {
        rejections.push({
          profileId: candidate.profileId,
          reasons: ['deterministic_t0_cannot_be_overridden_by_llm'],
        });
      }
    }
    feasible = t0Only;
  }

  if (feasible.length === 0) {
    return {
      status: 'NO_FEASIBLE_PROFILE',
      selected: null,
      rankedFeasible: [],
      paretoFrontierIds: [],
      rejections,
    };
  }

  const sorted = [...feasible].sort((a, b) => {
    if (a.expectedTotalCostMicroUsd !== b.expectedTotalCostMicroUsd) {
      return a.expectedTotalCostMicroUsd < b.expectedTotalCostMicroUsd ? -1 : 1;
    }
    if (b.fitScoreBps !== a.fitScoreBps) {
      return b.fitScoreBps - a.fitScoreBps;
    }
    if (b.qualityMarginBps !== a.qualityMarginBps) {
      return b.qualityMarginBps - a.qualityMarginBps;
    }
    return compareCodeUnits(a.profileId, b.profileId);
  });

  const rankedFeasible: RankedCognitiveStrategyProfile[] = sorted.map((candidate) => {
    const dominated = sorted.some(
      (other) => other.profileId !== candidate.profileId && strictlyDominatesPareto(other, candidate),
    );
    return {
      ...candidate,
      paretoOptimal: !dominated,
    };
  });

  const paretoFrontierIds = rankedFeasible
    .filter((candidate) => candidate.paretoOptimal)
    .map((candidate) => candidate.profileId);

  const selected =
    rankedFeasible.find((candidate) => candidate.paretoOptimal) ?? rankedFeasible[0]!;

  return {
    status: 'SELECTED',
    selected,
    rankedFeasible,
    paretoFrontierIds,
    rejections,
  };
}

export interface SpeculativeBranchInput {
  readonly branchRef: string;
  readonly costMicroUsd: bigint;
  readonly verifiedPassed: boolean;
  readonly qualityScoreBps: number;
  readonly attemptedExternalSideEffect: boolean;
}

export interface SpeculativeSandboxCommitInput {
  readonly sandboxIsolated: boolean;
  readonly externalSideEffectsBlocked: boolean;
  readonly rootBudgetCapMicroUsd: bigint;
  readonly branches: readonly SpeculativeBranchInput[];
}

export interface SpeculativeSandboxCommitDecision {
  readonly allowed: boolean;
  readonly code: 'OK' | 'FORBIDDEN' | 'BUDGET_EXCEEDED';
  readonly winnerBranchRef: string | null;
  readonly discardedBranchRefs: readonly string[];
  readonly totalBranchesCostMicroUsd: MicroUsd;
  readonly losersMustNotPublish: true;
  readonly reasons: readonly string[];
}

/**
 * Evaluates strictly sandboxed speculative execution (`SCH-009`), billing ALL branch costs in
 * exact `BigInt`, forbidding any side-effect leakage, and permitting at most one verified winner.
 */
export function evaluateSpeculativeSandboxCommit(
  input: SpeculativeSandboxCommitInput,
): SpeculativeSandboxCommitDecision {
  const obj = assertPlainObject('input', input);
  const sandboxIsolated = assertBoolean('sandboxIsolated', obj['sandboxIsolated']);
  const externalSideEffectsBlocked = assertBoolean(
    'externalSideEffectsBlocked',
    obj['externalSideEffectsBlocked'],
  );
  const rootBudgetCapMicroUsd = assertNonNegativeBigInt(
    'rootBudgetCapMicroUsd',
    obj['rootBudgetCapMicroUsd'],
  );

  if (!Array.isArray(obj['branches'])) {
    throw new OpcError('VALIDATION_ERROR', 'branches must be an array');
  }
  if (obj['branches'].length < 2) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Speculative execution requires at least 2 branches',
      { branchCount: obj['branches'].length },
    );
  }

  interface ValidatedBranch {
    readonly branchRef: string;
    readonly costMicroUsd: MicroUsd;
    readonly verifiedPassed: boolean;
    readonly qualityScoreBps: number;
    readonly attemptedExternalSideEffect: boolean;
  }

  const seenRefs = new Set<string>();
  const branches: ValidatedBranch[] = [];
  let totalCost = 0n;

  for (let i = 0; i < obj['branches'].length; i += 1) {
    const raw = assertPlainObject(`branches[${i}]`, obj['branches'][i]);
    const branchRef = assertNonBlankString(`branches[${i}].branchRef`, raw['branchRef']);
    if (seenRefs.has(branchRef)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate branchRef in branches: ${branchRef}`, {
        branchRef,
      });
    }
    seenRefs.add(branchRef);

    const costMicroUsd = assertNonNegativeBigInt(
      `branches[${i}].costMicroUsd`,
      raw['costMicroUsd'],
    );
    const verifiedPassed = assertBoolean(`branches[${i}].verifiedPassed`, raw['verifiedPassed']);
    const qualityScoreBps = assertBoundedInt(
      `branches[${i}].qualityScoreBps`,
      raw['qualityScoreBps'],
      0,
      FULL_BPS,
    );
    const attemptedExternalSideEffect = assertBoolean(
      `branches[${i}].attemptedExternalSideEffect`,
      raw['attemptedExternalSideEffect'],
    );

    totalCost += costMicroUsd;
    branches.push({
      branchRef,
      costMicroUsd,
      verifiedPassed,
      qualityScoreBps,
      attemptedExternalSideEffect,
    });
  }

  const totalBranchesCostMicroUsd = microUsd(totalCost);
  const allRefs = branches.map((b) => b.branchRef);

  const forbiddenReasons: string[] = [];
  if (!sandboxIsolated) {
    forbiddenReasons.push('sandbox_isolation_required');
  }
  if (!externalSideEffectsBlocked) {
    forbiddenReasons.push('external_side_effects_must_be_blocked');
  }
  if (branches.some((b) => b.attemptedExternalSideEffect)) {
    forbiddenReasons.push('speculative_branch_attempted_external_side_effect');
  }

  if (forbiddenReasons.length > 0) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      winnerBranchRef: null,
      discardedBranchRefs: allRefs,
      totalBranchesCostMicroUsd,
      losersMustNotPublish: true,
      reasons: forbiddenReasons,
    };
  }

  if (totalBranchesCostMicroUsd > rootBudgetCapMicroUsd) {
    return {
      allowed: false,
      code: 'BUDGET_EXCEEDED',
      winnerBranchRef: null,
      discardedBranchRefs: allRefs,
      totalBranchesCostMicroUsd,
      losersMustNotPublish: true,
      reasons: ['speculative_total_branches_cost_exceeds_root_budget_cap'],
    };
  }

  const passing = branches
    .filter((b) => b.verifiedPassed)
    .sort((a, b) => {
      if (b.qualityScoreBps !== a.qualityScoreBps) {
        return b.qualityScoreBps - a.qualityScoreBps;
      }
      if (a.costMicroUsd !== b.costMicroUsd) {
        return a.costMicroUsd < b.costMicroUsd ? -1 : 1;
      }
      return compareCodeUnits(a.branchRef, b.branchRef);
    });

  const winner = passing[0];
  if (winner === undefined) {
    return {
      allowed: true,
      code: 'OK',
      winnerBranchRef: null,
      discardedBranchRefs: allRefs,
      totalBranchesCostMicroUsd,
      losersMustNotPublish: true,
      reasons: ['no_verified_winning_branch'],
    };
  }

  return {
    allowed: true,
    code: 'OK',
    winnerBranchRef: winner.branchRef,
    discardedBranchRefs: allRefs.filter((ref) => ref !== winner.branchRef),
    totalBranchesCostMicroUsd,
    losersMustNotPublish: true,
    reasons: [],
  };
}

export interface ComputePoolPlacementSnapshot {
  readonly status: ComputePoolStatus;
  readonly placement?: ComputePlacement | undefined;
  readonly vramCapacityMb: number;
  readonly vramReservedMb: number;
  readonly slotsCapacity: number;
  readonly slotsReserved: number;
  readonly emergencyReserveSlots: number;
  readonly observedVramMb: number | null;
  readonly observedSlots: number | null;
  readonly observationAgeSec: number | null;
  readonly maxObservationAgeSec: number;
  readonly observedTempCelsius: number | null;
  readonly maxTempCelsius: number;
  readonly dataResidencyPolicy: string;
}

export interface ComputePlacementRequest {
  readonly requiredVramMb: number;
  readonly requiredSlots: number;
  readonly isEmergency: boolean;
  readonly requiredResidency: string;
  readonly allowRemoteFallback: boolean;
  readonly remoteResidencyAllowed?: boolean | undefined;
}

export interface ComputeRemoteFallbackContext {
  readonly targetResidencyPolicy: string;
  readonly remoteResidencyAllowed?: boolean | undefined;
  readonly contextRebuilt: boolean;
  readonly tokenizerRecalculated: boolean;
  readonly qualityFloorVerified: boolean;
}

export interface ComputePlacementInput {
  readonly pool: ComputePoolPlacementSnapshot;
  readonly request: ComputePlacementRequest;
  readonly fallback?: ComputeRemoteFallbackContext | undefined;
}

export interface ComputePlacementDecision {
  readonly decision: 'ADMIT_PRIMARY' | 'FALLBACK_REMOTE' | 'DENY_FREEZE';
  readonly admitted: boolean;
  readonly freezePool: boolean;
  readonly projectedVramReservedMb?: number;
  readonly projectedSlotsReserved?: number;
  readonly preservedVramReservedMb: number;
  readonly preservedSlotsReserved: number;
  readonly primaryRejectionReasons: readonly string[];
  readonly reasons: readonly string[];
}

function assertNullableNonNegativeSafeInt(field: string, value: unknown): number | null {
  if (value === null) {
    return null;
  }
  return assertNonNegativeSafeInt(field, value);
}

function assertNullableSafeInteger(field: string, value: unknown): number | null {
  if (value === null) {
    return null;
  }
  return assertSafeInteger(field, value);
}

/**
 * Evaluates atomic VRAM/slot placement on a heterogeneous compute pool (`LIFE-06-04`, `ENGX-03`,
 * `GSE-02`), freezing on stale/thermal/dropped observation without truncating existing holds,
 * protecting `emergencyReserveSlots`, and gating local-to-remote fallback on residency & rebuild checks.
 */
export function evaluateComputePlacementAndFallback(
  input: ComputePlacementInput,
): ComputePlacementDecision {
  const rootObj = assertPlainObject('input', input);
  const poolObj = assertPlainObject('pool', rootObj['pool']);
  const reqObj = assertPlainObject('request', rootObj['request']);

  const status = assertEnumMember<ComputePoolStatus>(
    'pool.status',
    COMPUTE_POOL_STATUS_SET,
    poolObj['status'],
  );
  const placement =
    poolObj['placement'] !== undefined
      ? assertEnumMember<ComputePlacement>(
          'pool.placement',
          COMPUTE_PLACEMENT_SET,
          poolObj['placement'],
        )
      : undefined;
  const vramCapacityMb = assertNonNegativeSafeInt('pool.vramCapacityMb', poolObj['vramCapacityMb']);
  const vramReservedMb = assertNonNegativeSafeInt('pool.vramReservedMb', poolObj['vramReservedMb']);
  const slotsCapacity = assertNonNegativeSafeInt('pool.slotsCapacity', poolObj['slotsCapacity']);
  const slotsReserved = assertNonNegativeSafeInt('pool.slotsReserved', poolObj['slotsReserved']);
  const emergencyReserveSlots = assertNonNegativeSafeInt(
    'pool.emergencyReserveSlots',
    poolObj['emergencyReserveSlots'],
  );
  if (emergencyReserveSlots > slotsCapacity) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `pool.emergencyReserveSlots (${emergencyReserveSlots}) cannot exceed pool.slotsCapacity (${slotsCapacity})`,
      { emergencyReserveSlots, slotsCapacity },
    );
  }
  const observedVramMb = assertNullableNonNegativeSafeInt(
    'pool.observedVramMb',
    poolObj['observedVramMb'],
  );
  const observedSlots = assertNullableNonNegativeSafeInt(
    'pool.observedSlots',
    poolObj['observedSlots'],
  );
  const observationAgeSec = assertNullableNonNegativeSafeInt(
    'pool.observationAgeSec',
    poolObj['observationAgeSec'],
  );
  const maxObservationAgeSec = assertNonNegativeSafeInt(
    'pool.maxObservationAgeSec',
    poolObj['maxObservationAgeSec'],
  );
  const observedTempCelsius = assertNullableSafeInteger(
    'pool.observedTempCelsius',
    poolObj['observedTempCelsius'],
  );
  const maxTempCelsius = assertSafeInteger('pool.maxTempCelsius', poolObj['maxTempCelsius']);
  const poolDataResidencyPolicy = assertNonBlankString(
    'pool.dataResidencyPolicy',
    poolObj['dataResidencyPolicy'],
  );

  const requiredVramMb = assertNonNegativeSafeInt(
    'request.requiredVramMb',
    reqObj['requiredVramMb'],
  );
  const requiredSlots = assertPositiveSafeInt('request.requiredSlots', reqObj['requiredSlots']);
  const isEmergency = assertBoolean('request.isEmergency', reqObj['isEmergency']);
  const requiredResidency = assertNonBlankString(
    'request.requiredResidency',
    reqObj['requiredResidency'],
  );
  const allowRemoteFallback = assertBoolean(
    'request.allowRemoteFallback',
    reqObj['allowRemoteFallback'],
  );
  const requestRemoteResidencyAllowed =
    reqObj['remoteResidencyAllowed'] !== undefined
      ? assertBoolean('request.remoteResidencyAllowed', reqObj['remoteResidencyAllowed'])
      : undefined;

  const primaryReasons: string[] = [];
  let freezeAnomaly = false;

  if (status !== 'ONLINE') {
    primaryReasons.push('compute_pool_not_online');
    freezeAnomaly = true;
  }
  if (observedVramMb === null || observedSlots === null || observationAgeSec === null) {
    primaryReasons.push('missing_pool_observation');
    freezeAnomaly = true;
  }
  if (observationAgeSec !== null && observationAgeSec > maxObservationAgeSec) {
    primaryReasons.push('stale_pool_observation');
    freezeAnomaly = true;
  }
  const requiresThermalTelemetry =
    placement === undefined || placement === 'LOCAL_GPU' || placement === 'EDGE';
  if (observedTempCelsius === null) {
    if (requiresThermalTelemetry) {
      primaryReasons.push('missing_thermal_observation');
      freezeAnomaly = true;
    }
  } else if (observedTempCelsius > maxTempCelsius) {
    primaryReasons.push('thermal_limit_exceeded');
    freezeAnomaly = true;
  }
  if (observedVramMb !== null && observedVramMb < vramReservedMb) {
    primaryReasons.push('observed_vram_below_reserved_freeze');
    freezeAnomaly = true;
  }
  if (observedSlots !== null && observedSlots < slotsReserved) {
    primaryReasons.push('observed_slots_below_reserved_freeze');
    freezeAnomaly = true;
  }
  if (poolDataResidencyPolicy !== requiredResidency) {
    primaryReasons.push('primary_pool_residency_mismatch');
  }

  if (observedVramMb !== null) {
    const effectiveVramCap = Math.min(vramCapacityMb, observedVramMb);
    if (vramReservedMb + requiredVramMb > effectiveVramCap) {
      primaryReasons.push('insufficient_vram_capacity');
    }
  }
  if (observedSlots !== null) {
    const effectiveSlotCap = Math.min(slotsCapacity, observedSlots);
    const projectedSlots = slotsReserved + requiredSlots;
    if (projectedSlots > effectiveSlotCap) {
      primaryReasons.push('insufficient_compute_slots');
    } else if (!isEmergency && projectedSlots + emergencyReserveSlots > effectiveSlotCap) {
      primaryReasons.push('emergency_reserve_slots_protected');
    }
  }

  if (primaryReasons.length === 0) {
    return {
      decision: 'ADMIT_PRIMARY',
      admitted: true,
      freezePool: false,
      projectedVramReservedMb: vramReservedMb + requiredVramMb,
      projectedSlotsReserved: slotsReserved + requiredSlots,
      preservedVramReservedMb: vramReservedMb,
      preservedSlotsReserved: slotsReserved,
      primaryRejectionReasons: [],
      reasons: [],
    };
  }

  if (allowRemoteFallback && rootObj['fallback'] !== undefined) {
    const fbObj = assertPlainObject('fallback', rootObj['fallback']);
    const targetResidencyPolicy = assertNonBlankString(
      'fallback.targetResidencyPolicy',
      fbObj['targetResidencyPolicy'],
    );
    const fallbackRemoteResidencyAllowed =
      fbObj['remoteResidencyAllowed'] !== undefined
        ? assertBoolean('fallback.remoteResidencyAllowed', fbObj['remoteResidencyAllowed'])
        : undefined;
    const contextRebuilt = assertBoolean('fallback.contextRebuilt', fbObj['contextRebuilt']);
    const tokenizerRecalculated = assertBoolean(
      'fallback.tokenizerRecalculated',
      fbObj['tokenizerRecalculated'],
    );
    const qualityFloorVerified = assertBoolean(
      'fallback.qualityFloorVerified',
      fbObj['qualityFloorVerified'],
    );

    const normalizedRequiredResidency = requiredResidency.trim().toUpperCase();
    const normalizedPoolResidency = poolDataResidencyPolicy.trim().toUpperCase();
    const localOnlyRestricted =
      LOCAL_ONLY_RESIDENCY_POLICIES.has(normalizedRequiredResidency) ||
      LOCAL_ONLY_RESIDENCY_POLICIES.has(normalizedPoolResidency);
    const remoteResidencyAllowed =
      requestRemoteResidencyAllowed === true && fallbackRemoteResidencyAllowed !== false;

    const fallbackReasons: string[] = [];
    if (
      localOnlyRestricted ||
      !remoteResidencyAllowed ||
      targetResidencyPolicy !== requiredResidency
    ) {
      fallbackReasons.push('fallback_residency_or_export_forbidden');
    }
    if (!contextRebuilt) {
      fallbackReasons.push('fallback_context_not_rebuilt');
    }
    if (!tokenizerRecalculated) {
      fallbackReasons.push('fallback_tokenizer_not_recalculated');
    }
    if (!qualityFloorVerified) {
      fallbackReasons.push('fallback_quality_floor_unverified');
    }

    if (fallbackReasons.length === 0) {
      return {
        decision: 'FALLBACK_REMOTE',
        admitted: true,
        freezePool: freezeAnomaly,
        preservedVramReservedMb: vramReservedMb,
        preservedSlotsReserved: slotsReserved,
        primaryRejectionReasons: primaryReasons,
        reasons: [],
      };
    }

    return {
      decision: 'DENY_FREEZE',
      admitted: false,
      freezePool: freezeAnomaly,
      preservedVramReservedMb: vramReservedMb,
      preservedSlotsReserved: slotsReserved,
      primaryRejectionReasons: primaryReasons,
      reasons: [...primaryReasons, ...fallbackReasons],
    };
  }

  return {
    decision: 'DENY_FREEZE',
    admitted: false,
    freezePool: freezeAnomaly,
    preservedVramReservedMb: vramReservedMb,
    preservedSlotsReserved: slotsReserved,
    primaryRejectionReasons: primaryReasons,
    reasons: primaryReasons,
  };
}

export interface ComputeCostConsumerWeight {
  readonly consumerId: string;
  readonly weight: bigint;
}

export interface AmortizedComputeCostInput {
  readonly durationMs: number;
  readonly hardwareHourlyRateMicroUsd: bigint;
  readonly energyHourlyRateMicroUsd: bigint;
  readonly consumers: readonly ComputeCostConsumerWeight[];
}

export interface AmortizedComputeCostAllocation {
  readonly consumerId: string;
  readonly weight: bigint;
  readonly allocatedMicroUsd: MicroUsd;
}

export interface AmortizedComputeCostResult {
  readonly durationMs: number;
  readonly hardwareCostMicroUsd: MicroUsd;
  readonly energyCostMicroUsd: MicroUsd;
  readonly totalMicroUsd: MicroUsd;
  readonly totalWeight: bigint;
  readonly allocations: readonly AmortizedComputeCostAllocation[];
  readonly suspenseMicroUsd: MicroUsd;
}

/**
 * Computes exact `BigInt` ceiling hardware amortization + energy cost over `durationMs`
 * (`MS_PER_HOUR = 3_600_000n`) and distributes `totalMicroUsd` across consumers using
 * deterministic largest-remainder allocation (`consumerId ASC` tie-break) with exact conservation.
 */
export function computeAmortizedComputeCostMicroUsd(
  input: AmortizedComputeCostInput,
): AmortizedComputeCostResult {
  const obj = assertPlainObject('input', input);
  const durationMs = assertNonNegativeSafeInt('durationMs', obj['durationMs']);
  const hardwareHourlyRateMicroUsd = assertNonNegativeBigInt(
    'hardwareHourlyRateMicroUsd',
    obj['hardwareHourlyRateMicroUsd'],
  );
  const energyHourlyRateMicroUsd = assertNonNegativeBigInt(
    'energyHourlyRateMicroUsd',
    obj['energyHourlyRateMicroUsd'],
  );

  if (!Array.isArray(obj['consumers'])) {
    throw new OpcError('VALIDATION_ERROR', 'consumers must be an array');
  }
  if (obj['consumers'].length > MAX_COMPUTE_ALLOCATION_CONSUMERS) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `consumers length (${obj['consumers'].length}) exceeds maximum (${MAX_COMPUTE_ALLOCATION_CONSUMERS})`,
      { length: obj['consumers'].length, max: MAX_COMPUTE_ALLOCATION_CONSUMERS },
    );
  }

  const seenConsumers = new Set<string>();
  const normalizedConsumers: ComputeCostConsumerWeight[] = [];
  let totalWeight = 0n;

  for (let i = 0; i < obj['consumers'].length; i += 1) {
    const raw = assertPlainObject(`consumers[${i}]`, obj['consumers'][i]);
    const consumerId = assertNonBlankString(`consumers[${i}].consumerId`, raw['consumerId']);
    if (seenConsumers.has(consumerId)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate consumerId in consumers: ${consumerId}`, {
        consumerId,
      });
    }
    seenConsumers.add(consumerId);
    const weight = assertNonNegativeBigInt(`consumers[${i}].weight`, raw['weight']);
    totalWeight += weight;
    normalizedConsumers.push({ consumerId, weight });
  }

  const durationBig = BigInt(durationMs);
  const hardwareCostMicroUsd = microUsd(
    ceilDivBigInt(hardwareHourlyRateMicroUsd * durationBig, MS_PER_HOUR),
  );
  const energyCostMicroUsd = microUsd(
    ceilDivBigInt(energyHourlyRateMicroUsd * durationBig, MS_PER_HOUR),
  );
  const totalMicroUsd = microUsd(hardwareCostMicroUsd + energyCostMicroUsd);

  if (normalizedConsumers.length === 0 || totalWeight === 0n) {
    return {
      durationMs,
      hardwareCostMicroUsd,
      energyCostMicroUsd,
      totalMicroUsd,
      totalWeight: 0n,
      allocations: [],
      suspenseMicroUsd: totalMicroUsd,
    };
  }

  normalizedConsumers.sort((a, b) => compareCodeUnits(a.consumerId, b.consumerId));

  interface WorkingShare {
    readonly consumerId: string;
    readonly weight: bigint;
    readonly base: bigint;
    readonly remainder: bigint;
    readonly index: number;
  }

  const shares: WorkingShare[] = [];
  let baseSum = 0n;

  for (let i = 0; i < normalizedConsumers.length; i += 1) {
    const entry = normalizedConsumers[i]!;
    const product = totalMicroUsd * entry.weight;
    const base = product / totalWeight;
    const remainder = product % totalWeight;
    baseSum += base;
    shares.push({
      consumerId: entry.consumerId,
      weight: entry.weight,
      base,
      remainder,
      index: i,
    });
  }

  const leftover = totalMicroUsd - baseSum;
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
  const allocations: AmortizedComputeCostAllocation[] = shares.map((share) => {
    const allocatedMicroUsd = microUsd(share.base + extraUnits[share.index]!);
    allocatedSum += allocatedMicroUsd;
    return {
      consumerId: share.consumerId,
      weight: share.weight,
      allocatedMicroUsd,
    };
  });

  if (allocatedSum !== totalMicroUsd) {
    throw new OpcError('VALIDATION_ERROR', 'Compute cost allocation conservation invariant failed', {
      totalMicroUsd: totalMicroUsd.toString(),
      allocatedSum: allocatedSum.toString(),
    });
  }

  return {
    durationMs,
    hardwareCostMicroUsd,
    energyCostMicroUsd,
    totalMicroUsd,
    totalWeight,
    allocations,
    suspenseMicroUsd: microUsd(0n),
  };
}

export interface DistillationDatasetEligibilityInput {
  readonly split: string;
  readonly rightsRef: string;
  readonly providerTosAllowsDistillation: boolean;
  readonly piiCleared: boolean;
  readonly upstreamRevokedCount: number;
  readonly sourceCount: number;
  readonly expired: boolean;
}

export interface DistillationDatasetEligibilityDecision {
  readonly eligible: boolean;
  readonly recommendedStatus: TrainingDatasetStatus;
  readonly reasons: readonly string[];
}

/**
 * Evaluates training dataset eligibility (`LIFE-06-03`, `R-02`): strictly forbids `HOLDOUT`
 * splits, requires rights/ToS/PII clearance, at least one source, zero revoked upstream sources,
 * and non-expiration.
 */
export function evaluateDistillationDatasetEligibility(
  input: DistillationDatasetEligibilityInput,
): DistillationDatasetEligibilityDecision {
  const obj = assertPlainObject('input', input);
  if (typeof obj['split'] !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'split must be a string', { field: 'split' });
  }
  if (typeof obj['rightsRef'] !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'rightsRef must be a string', { field: 'rightsRef' });
  }
  const split = obj['split'];
  const rightsRef = obj['rightsRef'];
  const providerTosAllowsDistillation = assertBoolean(
    'providerTosAllowsDistillation',
    obj['providerTosAllowsDistillation'],
  );
  const piiCleared = assertBoolean('piiCleared', obj['piiCleared']);
  const upstreamRevokedCount = assertNonNegativeSafeInt(
    'upstreamRevokedCount',
    obj['upstreamRevokedCount'],
  );
  const sourceCount = assertNonNegativeSafeInt('sourceCount', obj['sourceCount']);
  const expired = assertBoolean('expired', obj['expired']);

  const reasons: string[] = [];
  if (split.trim().toUpperCase() === 'HOLDOUT') {
    reasons.push('holdout_split_strictly_forbidden_for_training');
  } else if (!TRAINING_DATASET_SPLIT_SET.has(split)) {
    reasons.push('invalid_training_dataset_split');
  }
  if (rightsRef.trim().length === 0) {
    reasons.push('missing_dataset_rights_reference');
  }
  if (!providerTosAllowsDistillation) {
    reasons.push('provider_tos_forbids_distillation');
  }
  if (!piiCleared) {
    reasons.push('pii_clearance_required');
  }
  if (upstreamRevokedCount > 0) {
    reasons.push('upstream_source_revoked_tainted');
  }
  if (sourceCount <= 0) {
    reasons.push('dataset_requires_at_least_one_source');
  }
  if (expired) {
    reasons.push('training_dataset_expired');
  }

  let recommendedStatus: TrainingDatasetStatus = 'DRAFT';
  if (upstreamRevokedCount > 0) {
    recommendedStatus = 'TAINTED_REVOKED';
  } else if (expired) {
    recommendedStatus = 'EXPIRED';
  } else if (reasons.length === 0) {
    recommendedStatus = 'VERIFIED';
  }

  return {
    eligible: reasons.length === 0,
    recommendedStatus,
    reasons,
  };
}

export interface DistillationCheckpointPromotionInput {
  readonly datasetStatus: TrainingDatasetStatus;
  readonly lineageClosureComplete: boolean;
  readonly upstreamRevokedCount: number;
  readonly checkpointStatus: DistillationCheckpointStatus;
  readonly approverKind: ActorKind;
  readonly evaluatorDifferentFromOwner: boolean;
  readonly holdoutSampleSize: number;
  readonly minHoldoutSamples: number;
  readonly holdoutUnknownCount: number;
  readonly holdoutNonInferior: boolean;
  readonly netEconomicGainMicroUsd: bigint;
  readonly researchBudgetUsedMicroUsd: bigint;
  readonly researchBudgetCapMicroUsd: bigint;
}

export interface DistillationCheckpointPromotionDecision {
  readonly eligible: boolean;
  readonly mustQuarantine: boolean;
  readonly reasons: readonly string[];
}

/**
 * Evaluates distillation checkpoint promotion (`LIFE-06-03`, `ADV-09`), enforcing anti-"fake
 * unlearning" mandatory quarantine on tainted/incomplete lineage, human-only approval, SoD,
 * holdout non-inferiority, positive net economic gain, and research budget bounds.
 */
export function evaluateDistillationCheckpointPromotion(
  input: DistillationCheckpointPromotionInput,
): DistillationCheckpointPromotionDecision {
  const obj = assertPlainObject('input', input);
  const datasetStatus = assertEnumMember<TrainingDatasetStatus>(
    'datasetStatus',
    TRAINING_DATASET_STATUS_SET,
    obj['datasetStatus'],
  );
  const lineageClosureComplete = assertBoolean(
    'lineageClosureComplete',
    obj['lineageClosureComplete'],
  );
  const upstreamRevokedCount = assertNonNegativeSafeInt(
    'upstreamRevokedCount',
    obj['upstreamRevokedCount'],
  );
  const checkpointStatus = assertEnumMember<DistillationCheckpointStatus>(
    'checkpointStatus',
    DISTILLATION_CHECKPOINT_STATUS_SET,
    obj['checkpointStatus'],
  );
  const approverKind = assertEnumMember<ActorKind>(
    'approverKind',
    ACTOR_KIND_SET,
    obj['approverKind'],
  );
  const evaluatorDifferentFromOwner = assertBoolean(
    'evaluatorDifferentFromOwner',
    obj['evaluatorDifferentFromOwner'],
  );
  const holdoutSampleSize = assertNonNegativeSafeInt(
    'holdoutSampleSize',
    obj['holdoutSampleSize'],
  );
  const minHoldoutSamples = assertPositiveSafeInt('minHoldoutSamples', obj['minHoldoutSamples']);
  const holdoutUnknownCount = assertNonNegativeSafeInt(
    'holdoutUnknownCount',
    obj['holdoutUnknownCount'],
  );
  const holdoutNonInferior = assertBoolean('holdoutNonInferior', obj['holdoutNonInferior']);
  const netEconomicGainMicroUsd = assertBigIntValue(
    'netEconomicGainMicroUsd',
    obj['netEconomicGainMicroUsd'],
  );
  const researchBudgetUsedMicroUsd = assertNonNegativeBigInt(
    'researchBudgetUsedMicroUsd',
    obj['researchBudgetUsedMicroUsd'],
  );
  const researchBudgetCapMicroUsd = assertNonNegativeBigInt(
    'researchBudgetCapMicroUsd',
    obj['researchBudgetCapMicroUsd'],
  );

  const mustQuarantine =
    datasetStatus !== 'VERIFIED' ||
    !lineageClosureComplete ||
    upstreamRevokedCount > 0 ||
    checkpointStatus === 'QUARANTINED';

  const reasons: string[] = [];
  if (datasetStatus !== 'VERIFIED') {
    reasons.push('training_dataset_not_verified');
  }
  if (!lineageClosureComplete) {
    reasons.push('training_lineage_closure_incomplete');
  }
  if (upstreamRevokedCount > 0) {
    reasons.push('upstream_training_source_revoked_quarantine_required');
  }
  if (checkpointStatus === 'QUARANTINED') {
    reasons.push('checkpoint_already_quarantined');
  } else if (checkpointStatus === 'RETIRED') {
    reasons.push('checkpoint_already_retired');
  } else if (checkpointStatus === 'REGISTERED_MODEL') {
    reasons.push('checkpoint_already_registered_model');
  } else if (checkpointStatus !== 'APPROVED_CANDIDATE') {
    reasons.push('checkpoint_not_yet_approved_candidate');
  }
  if (approverKind !== 'human') {
    reasons.push('human_only_distilled_model_approval_required');
  }
  if (!evaluatorDifferentFromOwner) {
    reasons.push('evaluator_must_differ_from_distillation_owner');
  }
  if (holdoutSampleSize < minHoldoutSamples) {
    reasons.push('insufficient_holdout_evaluation_samples');
  }
  if (holdoutUnknownCount > holdoutSampleSize) {
    reasons.push('holdout_unknown_count_exceeds_sample_size');
  }
  if (!holdoutNonInferior) {
    reasons.push('holdout_non_inferiority_failed');
  }
  if (netEconomicGainMicroUsd <= 0n) {
    reasons.push('non_positive_net_economic_gain');
  }
  if (researchBudgetUsedMicroUsd > researchBudgetCapMicroUsd) {
    reasons.push('research_budget_cap_exceeded');
  }

  return {
    eligible: !mustQuarantine && reasons.length === 0,
    mustQuarantine,
    reasons,
  };
}
