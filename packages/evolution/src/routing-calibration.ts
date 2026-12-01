import { createHash, randomUUID } from 'node:crypto';
import {
  CALIBRATION_ACTIONS,
  COGNITIVE_STRATEGY_STATUSES,
  COGNITIVE_TIERS,
  WEIGHT_POLICY_MODES,
  assertCognitiveStrategyTransition,
  computeConservativeLowerBoundBps,
  evaluateJointCognitiveStrategy,
  evaluateRoutingWeightCalibration,
  evaluateSpeculativeSandboxCommit,
  type CalibrationAction,
  type CognitiveStrategyCandidate,
  type CognitiveStrategyStatus,
  type CognitiveTaskRequirements,
  type CognitiveTier,
  type JointCognitiveStrategyDecision,
  type RankedCognitiveStrategyProfile,
  type RoutingWeightCalibrationDecision,
  type SpeculativeBranchInput,
  type WeightPolicyMode,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  calibrationSnapshotId,
  canonicalizeJson,
  cognitiveStrategyId,
  companyId,
  experimentId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  speculativeRunId,
  stepId,
  taskId,
  weightPolicyId,
  type CalibrationSnapshotId,
  type CognitiveStrategyId,
  type CompanyId,
  type ExperimentId,
  type MicroUsd,
  type PrincipalId,
  type SpeculativeRunId,
  type StepId,
  type TaskId,
  type WeightPolicyId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const FULL_BPS = 10_000;
const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const WEIGHT_POLICY_MODE_SET: ReadonlySet<string> = new Set(WEIGHT_POLICY_MODES);
const CALIBRATION_ACTION_SET: ReadonlySet<string> = new Set(CALIBRATION_ACTIONS);
const COGNITIVE_TIER_SET: ReadonlySet<string> = new Set(COGNITIVE_TIERS);
const COGNITIVE_STRATEGY_STATUS_SET: ReadonlySet<string> = new Set(COGNITIVE_STRATEGY_STATUSES);

export const WEIGHT_POLICY_OPERATIONS = Object.freeze([
  'FREEZE',
  'ROLLBACK_TO_BASELINE',
  'UNFREEZE',
] as const);
export type WeightPolicyOperation = (typeof WEIGHT_POLICY_OPERATIONS)[number];
const WEIGHT_POLICY_OPERATION_SET: ReadonlySet<string> = new Set(WEIGHT_POLICY_OPERATIONS);

export type InitialCognitiveStrategyStatus = 'DRAFT' | 'CANDIDATE';
const INITIAL_STRATEGY_STATUS_SET: ReadonlySet<string> = new Set(['DRAFT', 'CANDIDATE']);

export type PromotableCognitiveStrategyStatus = 'CANDIDATE' | 'ACTIVE' | 'FROZEN' | 'RETIRED';
const PROMOTABLE_STRATEGY_STATUS_SET: ReadonlySet<string> = new Set([
  'CANDIDATE',
  'ACTIVE',
  'FROZEN',
  'RETIRED',
]);

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface WeightBounds {
  readonly minWeightBps: number;
  readonly maxWeightBps: number;
  readonly maxStepDeltaBps: number;
}

export interface RoutingWeightPolicyRecord {
  readonly policyId: WeightPolicyId;
  readonly companyId: CompanyId;
  readonly scope: string;
  readonly mode: WeightPolicyMode;
  readonly frozen: boolean;
  readonly bounds: WeightBounds;
  readonly fixedWeights: Readonly<Record<string, number>>;
  readonly activeWeights: Readonly<Record<string, number>>;
  readonly explorationCapMicroUsd: MicroUsd;
  readonly explorationSpentMicroUsd: MicroUsd;
  readonly cooldownSeconds: number;
  readonly minSampleSize: number;
  readonly hysteresisMinGainBps: number;
  readonly qualityFloorBps: number;
  readonly approvalRef: string;
  readonly policyDigest: string;
  readonly lastCalibratedAtIso: string | null;
  readonly approvedByPrincipalId: PrincipalId;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CalibrationSnapshotRecord {
  readonly snapshotId: CalibrationSnapshotId;
  readonly companyId: CompanyId;
  readonly policyId: WeightPolicyId;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerVersionTag: string;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly qualityLowerBoundBps: number;
  readonly action: CalibrationAction;
  readonly previousWeightBps: number;
  readonly nextWeightBps: number;
  readonly deltaBps: number;
  readonly reasons: readonly string[];
  readonly snapshotDigest: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RegisterWeightPolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly scope: string;
  readonly mode: WeightPolicyMode;
  readonly bounds: WeightBounds;
  readonly fixedWeights: Readonly<Record<string, number>>;
  readonly explorationCapMicroUsd: MicroUsd;
  readonly cooldownSeconds: number;
  readonly minSampleSize: number;
  readonly hysteresisMinGainBps: number;
  readonly qualityFloorBps: number;
  readonly approvalRef: string;
  readonly expectedVersion?: number | undefined;
}

export interface RunRoutingWeightCalibrationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly policyId: WeightPolicyId;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerVersionTag: string;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly proposedWeightBps: number;
  readonly candidateNetGainBps: number;
  readonly versionDriftDetected: boolean;
  readonly explorationCostMicroUsd?: MicroUsd | undefined;
}

export interface RunRoutingWeightCalibrationResult {
  readonly policy: RoutingWeightPolicyRecord;
  readonly snapshot: CalibrationSnapshotRecord;
  readonly decision: RoutingWeightCalibrationDecision;
}

export interface FreezeOrRollbackWeightPolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly policyId: WeightPolicyId;
  readonly expectedVersion: number;
  readonly operation: WeightPolicyOperation;
  readonly reason: string;
}

export interface ListWeightPoliciesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly mode?: WeightPolicyMode | undefined;
  readonly frozen?: boolean | undefined;
  readonly scope?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ListCalibrationSnapshotsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly policyId?: WeightPolicyId | undefined;
  readonly domain?: string | undefined;
  readonly profileKey?: string | undefined;
  readonly action?: CalibrationAction | undefined;
  readonly limit?: number | undefined;
}

export interface CognitiveStrategyRagConfig {
  readonly rrfK?: number | undefined;
  readonly maxRetrievalRounds?: number | undefined;
  readonly useReranker?: boolean | undefined;
  readonly contextTokenBudget?: number | undefined;
}

export interface CognitiveStrategyCapabilities {
  readonly allowedResidencies: readonly string[];
  readonly supportedModalities: readonly string[];
  readonly supportsStructuredOutput: boolean;
  readonly supportsTools: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly versionPinned: boolean;
}

export interface CognitiveStrategyCostProfileInput {
  readonly inferenceCostMicroUsd: MicroUsd | bigint | string;
  readonly retrievalCostMicroUsd: MicroUsd | bigint | string;
  readonly toolCostMicroUsd: MicroUsd | bigint | string;
  readonly verificationCostMicroUsd: MicroUsd | bigint | string;
  readonly reworkProbUpperBps: number;
  readonly reworkCostMicroUsd: MicroUsd | bigint | string;
  readonly delayLossMicroUsd: MicroUsd | bigint | string;
  readonly scarceQuotaOpportunityCostMicroUsd: MicroUsd | bigint | string;
  readonly tailLatencyMs: number;
}

export interface CognitiveStrategyCostProfile {
  readonly inferenceCostMicroUsd: MicroUsd;
  readonly retrievalCostMicroUsd: MicroUsd;
  readonly toolCostMicroUsd: MicroUsd;
  readonly verificationCostMicroUsd: MicroUsd;
  readonly reworkProbUpperBps: number;
  readonly reworkCostMicroUsd: MicroUsd;
  readonly delayLossMicroUsd: MicroUsd;
  readonly scarceQuotaOpportunityCostMicroUsd: MicroUsd;
  readonly tailLatencyMs: number;
}

export interface CognitiveStrategyRecord {
  readonly strategyId: CognitiveStrategyId;
  readonly companyId: CompanyId;
  readonly name: string;
  readonly domain: string;
  readonly tier: CognitiveTier;
  readonly modelRef: string | null;
  readonly deterministicProgramRef: string | null;
  readonly ragConfig: CognitiveStrategyRagConfig;
  readonly capabilities: CognitiveStrategyCapabilities;
  readonly costProfile: CognitiveStrategyCostProfile;
  readonly verificationTier: string;
  readonly reasoningEffort: string;
  readonly dataResidency: string;
  readonly qualityLowerBoundBps: number;
  readonly fitScoreBps: number;
  readonly status: CognitiveStrategyStatus;
  readonly experimentId: ExperimentId | null;
  readonly approvedByPrincipalId: PrincipalId | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterCognitiveStrategyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly domain: string;
  readonly tier: CognitiveTier;
  readonly modelRef?: string | null | undefined;
  readonly deterministicProgramRef?: string | null | undefined;
  readonly ragConfig: CognitiveStrategyRagConfig;
  readonly capabilities: CognitiveStrategyCapabilities;
  readonly costProfile: CognitiveStrategyCostProfileInput;
  readonly verificationTier: string;
  readonly reasoningEffort: string;
  readonly dataResidency: string;
  readonly qualityLowerBoundBps: number;
  readonly fitScoreBps: number;
  readonly initialStatus?: InitialCognitiveStrategyStatus | undefined;
}

export interface PromoteCognitiveStrategyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly strategyId: CognitiveStrategyId;
  readonly expectedVersion: number;
  readonly nextStatus: PromotableCognitiveStrategyStatus;
  readonly experimentId?: ExperimentId | undefined;
  readonly minHoldoutSamples?: number | undefined;
  readonly qualityFloorBps?: number | undefined;
  readonly reason?: string | undefined;
}

export interface SelectOptimalCognitiveStrategyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly domain: string;
  readonly requirements: CognitiveTaskRequirements;
  readonly includeCandidates?: boolean | undefined;
  readonly unavailablePoolResidencies?: readonly string[] | undefined;
  readonly authorizedStrategyIds?: readonly string[] | undefined;
}

export interface ListCognitiveStrategiesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly domain?: string | undefined;
  readonly status?: CognitiveStrategyStatus | undefined;
  readonly tier?: CognitiveTier | undefined;
  readonly limit?: number | undefined;
}

export interface SpeculativeBranchRecord {
  readonly branchRef: string;
  readonly costMicroUsd: MicroUsd;
  readonly verifiedPassed: boolean;
  readonly qualityScoreBps: number;
  readonly attemptedExternalSideEffect: boolean;
}

export interface SpeculativeExecutionRunRecord {
  readonly speculativeRunId: SpeculativeRunId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly sandboxIsolated: true;
  readonly externalSideEffectsBlocked: true;
  readonly branchCount: number;
  readonly winnerBranchRef: string | null;
  readonly discardedBranchRefs: readonly string[];
  readonly rootBudgetCapMicroUsd: MicroUsd;
  readonly totalBranchesCostMicroUsd: MicroUsd;
  readonly losersMustNotPublish: true;
  readonly branches: readonly SpeculativeBranchRecord[];
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RecordSpeculativeExecutionRunInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly sandboxIsolated: boolean;
  readonly externalSideEffectsBlocked: boolean;
  readonly rootBudgetCapMicroUsd: MicroUsd;
  readonly branches: readonly SpeculativeBranchInput[];
}

export interface ListSpeculativeRunsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId | undefined;
  readonly stepId?: StepId | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PostgreSQL Row Shapes & Column Lists
// ============================================================================

interface RawRoutingWeightPolicyRow {
  readonly id: string;
  readonly company_id: string;
  readonly scope: string;
  readonly mode: WeightPolicyMode;
  readonly frozen: boolean;
  readonly bounds_json: unknown;
  readonly fixed_weights_json: unknown;
  readonly active_weights_json: unknown;
  readonly exploration_cap_micro_usd: string | number;
  readonly exploration_spent_micro_usd: string | number;
  readonly cooldown_seconds: string | number;
  readonly min_sample_size: string | number;
  readonly hysteresis_min_gain_bps: string | number;
  readonly quality_floor_bps: string | number;
  readonly approval_ref: string;
  readonly policy_digest: string;
  readonly last_calibrated_at: Date | string | null;
  readonly approved_by_principal_id: string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawCalibrationSnapshotRow {
  readonly id: string;
  readonly company_id: string;
  readonly policy_id: string;
  readonly profile_key: string;
  readonly domain: string;
  readonly provider_version_tag: string;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly quality_lower_bound_bps: string | number;
  readonly action: CalibrationAction;
  readonly previous_weight_bps: string | number;
  readonly next_weight_bps: string | number;
  readonly delta_bps: string | number;
  readonly reasons_json: unknown;
  readonly snapshot_digest: string;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawCognitiveStrategyRow {
  readonly id: string;
  readonly company_id: string;
  readonly name: string;
  readonly domain: string;
  readonly tier: CognitiveTier;
  readonly model_ref: string | null;
  readonly deterministic_program_ref: string | null;
  readonly rag_config_json: unknown;
  readonly capabilities_json: unknown;
  readonly cost_profile_json: unknown;
  readonly verification_tier: string;
  readonly reasoning_effort: string;
  readonly data_residency: string;
  readonly quality_lower_bound_bps: string | number;
  readonly fit_score_bps: string | number;
  readonly status: CognitiveStrategyStatus;
  readonly experiment_id: string | null;
  readonly approved_by_principal_id: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawSpeculativeRunRow {
  readonly id: string;
  readonly company_id: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly sandbox_isolated: boolean;
  readonly external_side_effects_blocked: boolean;
  readonly branch_count: string | number;
  readonly winner_branch_ref: string | null;
  readonly root_budget_cap_micro_usd: string | number;
  readonly total_branches_cost_micro_usd: string | number;
  readonly branches_json: unknown;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

const WEIGHT_POLICY_COLUMNS = `
  id, company_id, scope, mode, frozen, bounds_json, fixed_weights_json, active_weights_json,
  exploration_cap_micro_usd, exploration_spent_micro_usd, cooldown_seconds, min_sample_size,
  hysteresis_min_gain_bps, quality_floor_bps, approval_ref, policy_digest, last_calibrated_at,
  approved_by_principal_id, version, created_at, updated_at
`;

const CALIBRATION_SNAPSHOT_COLUMNS = `
  id, company_id, policy_id, profile_key, domain, provider_version_tag,
  sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
  action, previous_weight_bps, next_weight_bps, delta_bps,
  reasons_json, snapshot_digest, recorded_by_principal_id, recorded_at
`;

const COGNITIVE_STRATEGY_COLUMNS = `
  id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
  rag_config_json, capabilities_json, cost_profile_json,
  verification_tier, reasoning_effort, data_residency,
  quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id,
  version, created_at, updated_at
`;

const SPECULATIVE_RUN_COLUMNS = `
  id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
  branch_count, winner_branch_ref, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
  branches_json, recorded_by_principal_id, recorded_at
`;

// ============================================================================
// Validation, Serialization & Revival Helpers
// ============================================================================

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertValidEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  field: string,
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${field}: ${String(value)}`, {
      field,
      value,
    });
  }
  return value as T;
}

function assertSafeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a safe integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertBoundedInt(value: unknown, field: string, min: number, max: number): number {
  const num = assertSafeInteger(value, field);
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

function assertBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, {
      field,
      value,
    });
  }
  return value;
}

function assertPgPositiveInt32(value: number, field: string): number {
  const valid = assertPositiveSafeInt(value, field);
  if (valid > 2_147_483_647) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value,
    });
  }
  return valid;
}

function assertMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
}

function parseExactNonNegativeMicroUsd(value: unknown, field: string): MicroUsd {
  if (typeof value === 'bigint') {
    return nonNegativeMicroUsd(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return nonNegativeMicroUsd(BigInt(value.trim()));
  }
  throw new OpcError(
    'VALIDATION_ERROR',
    `${field} must be an exact non-negative MicroUsd bigint or decimal integer string`,
    { field },
  );
}

function normalizeOptionalNonEmptyText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
}

function assertStringArrayField(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array`, { field });
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a non-empty string`);
    }
    out.push(assertNonEmptyText(item, `${field}[${i}]`));
  }
  return out;
}

function parseLimit(
  value: number | undefined,
  defaultLimit: number,
  maxLimit: number,
  field = 'limit',
): number {
  if (value === undefined) {
    return defaultLimit;
  }
  const valid = assertPositiveSafeInt(value, field);
  if (valid > maxLimit) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds maximum (${maxLimit})`, {
      field,
      limit: valid,
      maxLimit,
    });
  }
  return valid;
}

function computeCanonicalSha256(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

function isPgUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { readonly code?: unknown }).code === '23505';
}

function serializeForCommandReceipt(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeForCommandReceipt(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = serializeForCommandReceipt(v);
  }
  return out;
}

function reviveBigIntField(raw: unknown, field: string): bigint {
  if (typeof raw === 'bigint') {
    return raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    return BigInt(raw);
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
    return BigInt(raw);
  }
  throw new OpcError('VALIDATION_ERROR', `Corrupted BigInt receipt field: ${field}`, { field });
}

function reviveRoutingWeightPolicyRecord(
  record: RoutingWeightPolicyRecord,
): RoutingWeightPolicyRecord {
  return {
    ...record,
    explorationCapMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.explorationCapMicroUsd, 'explorationCapMicroUsd'),
    ),
    explorationSpentMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.explorationSpentMicroUsd, 'explorationSpentMicroUsd'),
    ),
  };
}

function reviveRunCalibrationResult(
  result: RunRoutingWeightCalibrationResult,
): RunRoutingWeightCalibrationResult {
  return {
    ...result,
    policy: reviveRoutingWeightPolicyRecord(result.policy),
  };
}

function reviveCostProfile(profile: CognitiveStrategyCostProfile): CognitiveStrategyCostProfile {
  return {
    ...profile,
    inferenceCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.inferenceCostMicroUsd, 'costProfile.inferenceCostMicroUsd'),
    ),
    retrievalCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.retrievalCostMicroUsd, 'costProfile.retrievalCostMicroUsd'),
    ),
    toolCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.toolCostMicroUsd, 'costProfile.toolCostMicroUsd'),
    ),
    verificationCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.verificationCostMicroUsd, 'costProfile.verificationCostMicroUsd'),
    ),
    reworkCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.reworkCostMicroUsd, 'costProfile.reworkCostMicroUsd'),
    ),
    delayLossMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(profile.delayLossMicroUsd, 'costProfile.delayLossMicroUsd'),
    ),
    scarceQuotaOpportunityCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(
        profile.scarceQuotaOpportunityCostMicroUsd,
        'costProfile.scarceQuotaOpportunityCostMicroUsd',
      ),
    ),
  };
}

function reviveCognitiveStrategyRecord(record: CognitiveStrategyRecord): CognitiveStrategyRecord {
  return {
    ...record,
    costProfile: reviveCostProfile(record.costProfile),
  };
}

function reviveRankedProfile(profile: RankedCognitiveStrategyProfile): RankedCognitiveStrategyProfile {
  return {
    ...profile,
    expectedTotalCostMicroUsd: microUsd(
      reviveBigIntField(profile.expectedTotalCostMicroUsd, 'expectedTotalCostMicroUsd'),
    ),
    reworkExpectedCostMicroUsd: microUsd(
      reviveBigIntField(profile.reworkExpectedCostMicroUsd, 'reworkExpectedCostMicroUsd'),
    ),
  };
}

function reviveJointCognitiveStrategyDecision(
  decision: JointCognitiveStrategyDecision,
): JointCognitiveStrategyDecision {
  return {
    ...decision,
    selected: decision.selected !== null ? reviveRankedProfile(decision.selected) : null,
    rankedFeasible: decision.rankedFeasible.map(reviveRankedProfile),
  };
}

function reviveSpeculativeExecutionRunRecord(
  record: SpeculativeExecutionRunRecord,
): SpeculativeExecutionRunRecord {
  return {
    ...record,
    rootBudgetCapMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.rootBudgetCapMicroUsd, 'rootBudgetCapMicroUsd'),
    ),
    totalBranchesCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.totalBranchesCostMicroUsd, 'totalBranchesCostMicroUsd'),
    ),
    branches: record.branches.map((branch, idx) => ({
      ...branch,
      costMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(branch.costMicroUsd, `branches[${idx}].costMicroUsd`),
      ),
    })),
  };
}

type TenantRefTable =
  | 'opc.routing_weight_policy'
  | 'opc.cognitive_strategy_profile'
  | 'opc.experiment'
  | 'opc.task'
  | 'opc.step';

async function collectNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly { readonly table: TenantRefTable; readonly id: string | null | undefined }[],
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds: CompanyId[] = [];
  for (const ref of refs) {
    if (ref.id === undefined || ref.id === null) {
      continue;
    }
    const res = await client.query<{ readonly company_id: string }>(
      `SELECT company_id FROM ${ref.table} WHERE id = $1`,
      [ref.id],
    );
    const found = res.rows[0];
    if (found !== undefined) {
      nestedCompanyIds.push(companyId(found.company_id));
    }
  }
  if (nestedCompanyIds.length === 0) {
    return {};
  }
  return {
    resource: {
      companyId: targetCompanyId,
      nestedCompanyIds,
    },
  };
}

async function executeWithDeniedAudit<TResult>(
  fn: (setDeniedAudit: (entry: DeniedAuditEntry) => void) => Promise<CommandExecutionResult<TResult>>,
  bus: CommandBus,
): Promise<CommandExecutionResult<TResult>> {
  let deniedAuditEntry: DeniedAuditEntry | null = null;
  try {
    return await fn((entry) => {
      deniedAuditEntry = entry;
    });
  } catch (error) {
    if (deniedAuditEntry !== null) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
}

// ============================================================================
// Normalization & Row Mapping
// ============================================================================

function normalizeWeightBounds(raw: unknown): WeightBounds {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'bounds must be a plain object');
  }
  const minWeightBps = assertBoundedInt(raw['minWeightBps'], 'bounds.minWeightBps', 0, FULL_BPS);
  const maxWeightBps = assertBoundedInt(raw['maxWeightBps'], 'bounds.maxWeightBps', 0, FULL_BPS);
  if (minWeightBps > maxWeightBps) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `bounds.minWeightBps (${minWeightBps}) cannot exceed bounds.maxWeightBps (${maxWeightBps})`,
      { minWeightBps, maxWeightBps },
    );
  }
  const maxStepDeltaBps = assertBoundedInt(
    raw['maxStepDeltaBps'],
    'bounds.maxStepDeltaBps',
    0,
    FULL_BPS,
  );
  return { minWeightBps, maxWeightBps, maxStepDeltaBps };
}

function normalizeWeightMap(
  raw: unknown,
  bounds: WeightBounds,
  field: string,
  requireNonEmpty: boolean,
): Record<string, number> {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`);
  }
  const keys = Object.keys(raw);
  if (requireNonEmpty && keys.length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must contain at least one profile weight`, {
      field,
    });
  }
  const normalized: Record<string, number> = {};
  for (const key of keys) {
    if (PROTOTYPE_KEY_SET.has(key.toLowerCase())) {
      throw new OpcError('VALIDATION_ERROR', `Forbidden key "${key}" in ${field}`, { field, key });
    }
    const cleanKey = assertNonEmptyText(key, `${field}.key`);
    if (Object.hasOwn(normalized, cleanKey)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate trimmed profileKey "${cleanKey}" in ${field}`, {
        field,
        key: cleanKey,
      });
    }
    const val = assertBoundedInt(
      raw[key],
      `${field}.${cleanKey}`,
      bounds.minWeightBps,
      bounds.maxWeightBps,
    );
    Object.defineProperty(normalized, cleanKey, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return normalized;
}

function parseWeightMapFromDb(raw: unknown, field: string): Record<string, number> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (PROTOTYPE_KEY_SET.has(key.toLowerCase())) {
      continue;
    }
    if (typeof val === 'number' && Number.isSafeInteger(val)) {
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  if (Object.keys(out).length === 0 && Object.keys(raw).length > 0) {
    throw new OpcError('VALIDATION_ERROR', `Invalid weight map stored in ${field}`, { field });
  }
  return out;
}

function mapRoutingWeightPolicyRow(row: RawRoutingWeightPolicyRow): RoutingWeightPolicyRecord {
  const bounds = normalizeWeightBounds(row.bounds_json);
  const fixedWeights = parseWeightMapFromDb(
    row.fixed_weights_json,
    'routing_weight_policy.fixed_weights_json',
  );
  const activeWeights = parseWeightMapFromDb(
    row.active_weights_json,
    'routing_weight_policy.active_weights_json',
  );

  return {
    policyId: weightPolicyId(row.id),
    companyId: companyId(row.company_id),
    scope: row.scope,
    mode: row.mode,
    frozen: row.frozen,
    bounds,
    fixedWeights,
    activeWeights,
    explorationCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.exploration_cap_micro_usd, 'routing_weight_policy.exploration_cap_micro_usd'),
    ),
    explorationSpentMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.exploration_spent_micro_usd,
        'routing_weight_policy.exploration_spent_micro_usd',
      ),
    ),
    cooldownSeconds: parseSafeIntColumn(
      row.cooldown_seconds,
      'routing_weight_policy.cooldown_seconds',
    ),
    minSampleSize: parseSafeIntColumn(row.min_sample_size, 'routing_weight_policy.min_sample_size'),
    hysteresisMinGainBps: parseSafeIntColumn(
      row.hysteresis_min_gain_bps,
      'routing_weight_policy.hysteresis_min_gain_bps',
    ),
    qualityFloorBps: parseSafeIntColumn(
      row.quality_floor_bps,
      'routing_weight_policy.quality_floor_bps',
    ),
    approvalRef: row.approval_ref,
    policyDigest: row.policy_digest,
    lastCalibratedAtIso:
      row.last_calibrated_at !== null
        ? parseTimestampColumn(row.last_calibrated_at, 'routing_weight_policy.last_calibrated_at').iso
        : null,
    approvedByPrincipalId: principalId(row.approved_by_principal_id),
    version: parseSafeIntColumn(row.version, 'routing_weight_policy.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'routing_weight_policy.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'routing_weight_policy.updated_at').iso,
  };
}

function mapCalibrationSnapshotRow(row: RawCalibrationSnapshotRow): CalibrationSnapshotRecord {
  const reasons = Array.isArray(row.reasons_json)
    ? row.reasons_json.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    snapshotId: calibrationSnapshotId(row.id),
    companyId: companyId(row.company_id),
    policyId: weightPolicyId(row.policy_id),
    profileKey: row.profile_key,
    domain: row.domain,
    providerVersionTag: row.provider_version_tag,
    sampleSize: parseSafeIntColumn(row.sample_size, 'calibration_snapshot.sample_size'),
    observedPasses: parseSafeIntColumn(row.observed_passes, 'calibration_snapshot.observed_passes'),
    unknownCount: parseSafeIntColumn(row.unknown_count, 'calibration_snapshot.unknown_count'),
    qualityLowerBoundBps: parseSafeIntColumn(
      row.quality_lower_bound_bps,
      'calibration_snapshot.quality_lower_bound_bps',
    ),
    action: row.action,
    previousWeightBps: parseSafeIntColumn(
      row.previous_weight_bps,
      'calibration_snapshot.previous_weight_bps',
    ),
    nextWeightBps: parseSafeIntColumn(row.next_weight_bps, 'calibration_snapshot.next_weight_bps'),
    deltaBps: parseSafeIntColumn(row.delta_bps, 'calibration_snapshot.delta_bps'),
    reasons,
    snapshotDigest: row.snapshot_digest,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'calibration_snapshot.recorded_at').iso,
  };
}

function normalizeRagConfig(raw: unknown): CognitiveStrategyRagConfig {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'ragConfig must be a plain object');
  }
  const out: {
    rrfK?: number;
    maxRetrievalRounds?: number;
    useReranker?: boolean;
    contextTokenBudget?: number;
  } = {};
  if (raw['rrfK'] !== undefined) {
    out.rrfK = assertPositiveSafeInt(raw['rrfK'] as number, 'ragConfig.rrfK');
  }
  if (raw['maxRetrievalRounds'] !== undefined) {
    out.maxRetrievalRounds = assertNonNegativeSafeInt(
      raw['maxRetrievalRounds'] as number,
      'ragConfig.maxRetrievalRounds',
    );
  }
  if (raw['useReranker'] !== undefined) {
    out.useReranker = assertBooleanField(raw['useReranker'], 'ragConfig.useReranker');
  }
  if (raw['contextTokenBudget'] !== undefined) {
    out.contextTokenBudget = assertNonNegativeSafeInt(
      raw['contextTokenBudget'] as number,
      'ragConfig.contextTokenBudget',
    );
  }
  return out;
}

function normalizeCapabilities(raw: unknown): CognitiveStrategyCapabilities {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'capabilities must be a plain object');
  }
  const allowedResidencies = assertStringArrayField(
    raw['allowedResidencies'],
    'capabilities.allowedResidencies',
  );
  const supportedModalities = assertStringArrayField(
    raw['supportedModalities'],
    'capabilities.supportedModalities',
  );
  const supportsStructuredOutput = assertBooleanField(
    raw['supportsStructuredOutput'],
    'capabilities.supportsStructuredOutput',
  );
  const supportsTools = assertBooleanField(raw['supportsTools'], 'capabilities.supportsTools');
  const supportsReasoningEffort = assertBooleanField(
    raw['supportsReasoningEffort'],
    'capabilities.supportsReasoningEffort',
  );
  const versionPinned = assertBooleanField(raw['versionPinned'], 'capabilities.versionPinned');

  return {
    allowedResidencies,
    supportedModalities,
    supportsStructuredOutput,
    supportsTools,
    supportsReasoningEffort,
    versionPinned,
  };
}

function normalizeCostProfile(raw: unknown): CognitiveStrategyCostProfile {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'costProfile must be a plain object');
  }
  return {
    inferenceCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['inferenceCostMicroUsd'],
      'costProfile.inferenceCostMicroUsd',
    ),
    retrievalCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['retrievalCostMicroUsd'],
      'costProfile.retrievalCostMicroUsd',
    ),
    toolCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['toolCostMicroUsd'],
      'costProfile.toolCostMicroUsd',
    ),
    verificationCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['verificationCostMicroUsd'],
      'costProfile.verificationCostMicroUsd',
    ),
    reworkProbUpperBps: assertBoundedInt(
      raw['reworkProbUpperBps'],
      'costProfile.reworkProbUpperBps',
      0,
      FULL_BPS,
    ),
    reworkCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['reworkCostMicroUsd'],
      'costProfile.reworkCostMicroUsd',
    ),
    delayLossMicroUsd: parseExactNonNegativeMicroUsd(
      raw['delayLossMicroUsd'],
      'costProfile.delayLossMicroUsd',
    ),
    scarceQuotaOpportunityCostMicroUsd: parseExactNonNegativeMicroUsd(
      raw['scarceQuotaOpportunityCostMicroUsd'],
      'costProfile.scarceQuotaOpportunityCostMicroUsd',
    ),
    tailLatencyMs: assertNonNegativeSafeInt(
      raw['tailLatencyMs'] as number,
      'costProfile.tailLatencyMs',
    ),
  };
}

function serializeCostProfileJson(profile: CognitiveStrategyCostProfile): Record<string, unknown> {
  return {
    inferenceCostMicroUsd: profile.inferenceCostMicroUsd.toString(),
    retrievalCostMicroUsd: profile.retrievalCostMicroUsd.toString(),
    toolCostMicroUsd: profile.toolCostMicroUsd.toString(),
    verificationCostMicroUsd: profile.verificationCostMicroUsd.toString(),
    reworkProbUpperBps: profile.reworkProbUpperBps,
    reworkCostMicroUsd: profile.reworkCostMicroUsd.toString(),
    delayLossMicroUsd: profile.delayLossMicroUsd.toString(),
    scarceQuotaOpportunityCostMicroUsd: profile.scarceQuotaOpportunityCostMicroUsd.toString(),
    tailLatencyMs: profile.tailLatencyMs,
  };
}

function mapCognitiveStrategyRow(row: RawCognitiveStrategyRow): CognitiveStrategyRecord {
  return {
    strategyId: cognitiveStrategyId(row.id),
    companyId: companyId(row.company_id),
    name: row.name,
    domain: row.domain,
    tier: row.tier,
    modelRef: row.model_ref,
    deterministicProgramRef: row.deterministic_program_ref,
    ragConfig: normalizeRagConfig(row.rag_config_json),
    capabilities: normalizeCapabilities(row.capabilities_json),
    costProfile: normalizeCostProfile(row.cost_profile_json),
    verificationTier: row.verification_tier,
    reasoningEffort: row.reasoning_effort,
    dataResidency: row.data_residency,
    qualityLowerBoundBps: parseSafeIntColumn(
      row.quality_lower_bound_bps,
      'cognitive_strategy_profile.quality_lower_bound_bps',
    ),
    fitScoreBps: parseSafeIntColumn(row.fit_score_bps, 'cognitive_strategy_profile.fit_score_bps'),
    status: row.status,
    experimentId: row.experiment_id !== null ? experimentId(row.experiment_id) : null,
    approvedByPrincipalId:
      row.approved_by_principal_id !== null ? principalId(row.approved_by_principal_id) : null,
    version: parseSafeIntColumn(row.version, 'cognitive_strategy_profile.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'cognitive_strategy_profile.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'cognitive_strategy_profile.updated_at').iso,
  };
}

function mapSpeculativeRunRow(row: RawSpeculativeRunRow): SpeculativeExecutionRunRecord {
  const rawBranches = Array.isArray(row.branches_json) ? row.branches_json : [];
  const branches: SpeculativeBranchRecord[] = rawBranches.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid speculative branch at index ${idx}`);
    }
    if (typeof entry['branchRef'] !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `branches[${idx}].branchRef must be a non-empty string`,
      );
    }
    const branchRef = assertNonEmptyText(entry['branchRef'], `branches[${idx}].branchRef`);
    const costMicroUsd = parseExactNonNegativeMicroUsd(
      entry['costMicroUsd'],
      `branches[${idx}].costMicroUsd`,
    );
    const verifiedPassed = assertBooleanField(
      entry['verifiedPassed'],
      `branches[${idx}].verifiedPassed`,
    );
    const qualityScoreBps = assertBoundedInt(
      entry['qualityScoreBps'],
      `branches[${idx}].qualityScoreBps`,
      0,
      FULL_BPS,
    );
    const attemptedExternalSideEffect = assertBooleanField(
      entry['attemptedExternalSideEffect'],
      `branches[${idx}].attemptedExternalSideEffect`,
    );
    return {
      branchRef,
      costMicroUsd,
      verifiedPassed,
      qualityScoreBps,
      attemptedExternalSideEffect,
    };
  });

  const discardedBranchRefs = branches
    .map((b) => b.branchRef)
    .filter((ref) => ref !== row.winner_branch_ref);

  return {
    speculativeRunId: speculativeRunId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    stepId: stepId(row.step_id),
    sandboxIsolated: true,
    externalSideEffectsBlocked: true,
    branchCount: parseSafeIntColumn(row.branch_count, 'speculative_execution_run.branch_count'),
    winnerBranchRef: row.winner_branch_ref,
    discardedBranchRefs,
    rootBudgetCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.root_budget_cap_micro_usd,
        'speculative_execution_run.root_budget_cap_micro_usd',
      ),
    ),
    totalBranchesCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.total_branches_cost_micro_usd,
        'speculative_execution_run.total_branches_cost_micro_usd',
      ),
    ),
    losersMustNotPublish: true,
    branches,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'speculative_execution_run.recorded_at').iso,
  };
}

// ============================================================================
// 1. Feedback-Driven Routing Weight Calibration (LIFE-06-01, WGT-012, INT-014)
// ============================================================================

/**
 * Registers or updates a routing weight policy (`PublishCapability`, `human | service` ONLY)
 * with bounded weights, exploration cap, cooldown, hysteresis, and static baseline rollback.
 * Never mutates grants, quotas, budgets, envelopes, or capability heads (`INV-002`, `INV-011`).
 */
export async function registerWeightPolicy(
  bus: CommandBus,
  input: RegisterWeightPolicyInput,
): Promise<CommandExecutionResult<RoutingWeightPolicyRecord>> {
  const scope = assertNonEmptyText(input.scope, 'scope');
  const mode = assertValidEnum<WeightPolicyMode>(input.mode, WEIGHT_POLICY_MODE_SET, 'mode');
  const bounds = normalizeWeightBounds(input.bounds);
  const fixedWeights = normalizeWeightMap(input.fixedWeights, bounds, 'fixedWeights', true);
  const explorationCapMicroUsd = assertMicroUsdBigInt(
    input.explorationCapMicroUsd,
    'explorationCapMicroUsd',
  );
  const cooldownSeconds = assertNonNegativePgInt32(input.cooldownSeconds, 'cooldownSeconds');
  const minSampleSize = assertPgPositiveInt32(input.minSampleSize, 'minSampleSize');
  const hysteresisMinGainBps = assertBoundedInt(
    input.hysteresisMinGainBps,
    'hysteresisMinGainBps',
    0,
    FULL_BPS,
  );
  const qualityFloorBps = assertBoundedInt(input.qualityFloorBps, 'qualityFloorBps', 0, FULL_BPS);
  const approvalRef = assertNonEmptyText(input.approvalRef, 'approvalRef');
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  const policyDigest = computeCanonicalSha256({
    scope,
    mode,
    bounds,
    fixedWeights,
    explorationCapMicroUsd: explorationCapMicroUsd.toString(),
    cooldownSeconds,
    minSampleSize,
    hysteresisMinGainBps,
    qualityFloorBps,
    approvalRef,
  });

  const boundsJson = serializeJsonObject(
    bounds as unknown as Record<string, unknown>,
    'bounds',
  );
  const fixedWeightsJson = serializeJsonObject(fixedWeights, 'fixedWeights');

  const execResult = await bus.execute<RoutingWeightPolicyRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_weight_policy',
      scope,
      mode,
      bounds,
      fixedWeights,
      explorationCapMicroUsd: explorationCapMicroUsd.toString(),
      cooldownSeconds,
      minSampleSize,
      hysteresisMinGainBps,
      qualityFloorBps,
      approvalRef,
      expectedVersion: expectedVersion ?? null,
    },
    handler: async (tx) => {
      const existingRes = await tx.client.query<RawRoutingWeightPolicyRow>(
        `SELECT ${WEIGHT_POLICY_COLUMNS}
         FROM opc.routing_weight_policy
         WHERE company_id = $1 AND scope = $2
         FOR UPDATE`,
        [tx.companyId, scope],
      );
      const existingRow = existingRes.rows[0];

      let savedRow: RawRoutingWeightPolicyRow;
      if (existingRow === undefined) {
        if (expectedVersion !== undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cannot update weight policy '${scope}' with expectedVersion=${expectedVersion}: policy does not exist`,
            { scope, expectedVersion },
          );
        }
        const newPolicyId = weightPolicyId(randomUUID());
        const insertRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `INSERT INTO opc.routing_weight_policy (
             id, company_id, scope, mode, frozen, bounds_json, fixed_weights_json, active_weights_json,
             exploration_cap_micro_usd, exploration_spent_micro_usd, cooldown_seconds, min_sample_size,
             hysteresis_min_gain_bps, quality_floor_bps, approval_ref, policy_digest, last_calibrated_at,
             approved_by_principal_id, version, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, false, $5::jsonb, $6::jsonb, $6::jsonb,
             $7, 0, $8, $9,
             $10, $11, $12, $13, NULL,
             $14, 1, $15::timestamptz, $15::timestamptz
           )
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [
            newPolicyId,
            tx.companyId,
            scope,
            mode,
            boundsJson,
            fixedWeightsJson,
            explorationCapMicroUsd.toString(),
            cooldownSeconds,
            minSampleSize,
            hysteresisMinGainBps,
            qualityFloorBps,
            approvalRef,
            policyDigest,
            tx.actor.principalId,
            tx.nowIso,
          ],
        );
        savedRow = insertRes.rows[0]!;
      } else {
        const existingVersion = parseSafeIntColumn(
          existingRow.version,
          'routing_weight_policy.version',
        );
        if (expectedVersion === undefined || expectedVersion !== existingVersion) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Weight policy '${scope}' version conflict: expected ${String(expectedVersion)}, found ${existingVersion}`,
            { scope, expectedVersion: expectedVersion ?? null, actualVersion: existingVersion },
          );
        }

        const existingActive = parseWeightMapFromDb(
          existingRow.active_weights_json,
          'routing_weight_policy.active_weights_json',
        );
        const nextActive: Record<string, number> = {};
        for (const [k, baselineVal] of Object.entries(fixedWeights)) {
          const prevVal = Object.hasOwn(existingActive, k) ? existingActive[k] : undefined;
          const nextVal =
            prevVal !== undefined
              ? Math.min(bounds.maxWeightBps, Math.max(bounds.minWeightBps, prevVal))
              : baselineVal;
          Object.defineProperty(nextActive, k, {
            value: nextVal,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const nextActiveJson = serializeJsonObject(nextActive, 'activeWeights');

        const updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `UPDATE opc.routing_weight_policy
           SET mode = $3,
               bounds_json = $4::jsonb,
               fixed_weights_json = $5::jsonb,
               active_weights_json = $6::jsonb,
               exploration_cap_micro_usd = $7,
               cooldown_seconds = $8,
               min_sample_size = $9,
               hysteresis_min_gain_bps = $10,
               quality_floor_bps = $11,
               approval_ref = $12,
               policy_digest = $13,
               approved_by_principal_id = $14,
               version = version + 1,
               updated_at = $15::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [
            tx.companyId,
            existingRow.id,
            mode,
            boundsJson,
            fixedWeightsJson,
            nextActiveJson,
            explorationCapMicroUsd.toString(),
            cooldownSeconds,
            minSampleSize,
            hysteresisMinGainBps,
            qualityFloorBps,
            approvalRef,
            policyDigest,
            tx.actor.principalId,
            tx.nowIso,
          ],
        );
        savedRow = updateRes.rows[0]!;
      }

      const record = mapRoutingWeightPolicyRow(savedRow);
      return {
        result: record,
        receiptResult: serializeForCommandReceipt(record) as RoutingWeightPolicyRecord,
        targetType: 'routing_weight_policy',
        targetId: record.policyId,
        auditSummary: `Registered routing weight policy '${record.scope}' (${record.mode}, v${record.version})`,
        auditMetadata: {
          scope: record.scope,
          mode: record.mode,
          version: record.version,
          policyDigest: record.policyDigest,
        },
        events: [
          {
            eventType: 'WEIGHT_POLICY_REGISTERED',
            aggregateType: 'routing_weight_policy',
            aggregateId: record.policyId,
            correlationKey: record.scope,
            payload: {
              policyId: record.policyId,
              scope: record.scope,
              mode: record.mode,
              version: record.version,
              policyDigest: record.policyDigest,
              explorationCapMicroUsd: record.explorationCapMicroUsd.toString(),
            },
          },
        ],
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveRoutingWeightPolicyRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Evaluates and records feedback-driven routing weight calibration (`PublishCapability`, `human | service` ONLY).
 * Persists an immutable `opc.calibration_snapshot` and adjusts weights, holds on cold-start/cooldown/hysteresis/cap,
 * or immediately freezes & rolls back to static baseline on version drift or quality non-inferiority breach.
 */
export async function runRoutingWeightCalibration(
  bus: CommandBus,
  input: RunRoutingWeightCalibrationInput,
): Promise<CommandExecutionResult<RunRoutingWeightCalibrationResult>> {
  const targetPolicyId = weightPolicyId(input.policyId);
  const profileKey = assertNonEmptyText(input.profileKey, 'profileKey');
  const domain = assertNonEmptyText(input.domain, 'domain');
  const providerVersionTag = assertNonEmptyText(input.providerVersionTag, 'providerVersionTag');
  const sampleSize = assertNonNegativePgInt32(input.sampleSize, 'sampleSize');
  const observedPasses = assertNonNegativePgInt32(input.observedPasses, 'observedPasses');
  const unknownCount = assertNonNegativePgInt32(input.unknownCount, 'unknownCount');
  if (unknownCount > sampleSize || observedPasses > sampleSize - unknownCount) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount are required',
      { sampleSize, observedPasses, unknownCount },
    );
  }
  const proposedWeightBps = assertBoundedInt(
    input.proposedWeightBps,
    'proposedWeightBps',
    0,
    FULL_BPS,
  );
  const candidateNetGainBps = assertSafeInteger(input.candidateNetGainBps, 'candidateNetGainBps');
  const versionDriftDetected = assertBooleanField(
    input.versionDriftDetected,
    'versionDriftDetected',
  );
  const explorationCostMicroUsd =
    input.explorationCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.explorationCostMicroUsd, 'explorationCostMicroUsd')
      : microUsd(0n);

  const execResult = await bus.execute<RunRoutingWeightCalibrationResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'run_routing_weight_calibration',
      policyId: targetPolicyId,
      profileKey,
      domain,
      providerVersionTag,
      sampleSize,
      observedPasses,
      unknownCount,
      proposedWeightBps,
      candidateNetGainBps,
      versionDriftDetected,
      explorationCostMicroUsd: explorationCostMicroUsd.toString(),
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.routing_weight_policy', id: targetPolicyId },
      ]),
    handler: async (tx) => {
      const policyRes = await tx.client.query<RawRoutingWeightPolicyRow>(
        `SELECT ${WEIGHT_POLICY_COLUMNS}
         FROM opc.routing_weight_policy
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetPolicyId],
      );
      const policyRow = policyRes.rows[0];
      if (policyRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Routing weight policy not found or access denied');
      }

      const policy = mapRoutingWeightPolicyRow(policyRow);
      if (!Object.hasOwn(policy.fixedWeights, profileKey)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `profileKey '${profileKey}' does not exist in policy fixedWeights`,
          { policyId: targetPolicyId, profileKey },
        );
      }

      const staticBaselineWeightBps = policy.fixedWeights[profileKey]!;
      const currentWeightBps = Object.hasOwn(policy.activeWeights, profileKey)
        ? policy.activeWeights[profileKey]!
        : staticBaselineWeightBps;

      const elapsedSinceLastCalibrationSec =
        policyRow.last_calibrated_at === null
          ? policy.cooldownSeconds
          : Math.max(
              0,
              Math.floor(
                (tx.nowMs -
                  parseTimestampColumn(
                    policyRow.last_calibrated_at,
                    'routing_weight_policy.last_calibrated_at',
                  ).ms) /
                  1000,
              ),
            );

      const projectedExplorationSpend = nonNegativeMicroUsd(
        policy.explorationSpentMicroUsd + explorationCostMicroUsd,
      );

      const decision = evaluateRoutingWeightCalibration({
        mode: policy.mode,
        policyFrozen: policy.frozen,
        currentWeightBps,
        staticBaselineWeightBps,
        minWeightBps: policy.bounds.minWeightBps,
        maxWeightBps: policy.bounds.maxWeightBps,
        maxStepDeltaBps: policy.bounds.maxStepDeltaBps,
        minSampleSize: policy.minSampleSize,
        sampleSize,
        observedPasses,
        unknownCount,
        qualityFloorBps: policy.qualityFloorBps,
        candidateNetGainBps,
        hysteresisMinGainBps: policy.hysteresisMinGainBps,
        cooldownSeconds: policy.cooldownSeconds,
        elapsedSinceLastCalibrationSec,
        versionDriftDetected,
        explorationSpendMicroUsd: projectedExplorationSpend,
        explorationCapMicroUsd: policy.explorationCapMicroUsd,
        proposedWeightBps,
      });

      const snapshotId = calibrationSnapshotId(randomUUID());
      const snapshotDigest = computeCanonicalSha256({
        snapshotId,
        policyId: targetPolicyId,
        profileKey,
        domain,
        providerVersionTag,
        sampleSize,
        observedPasses,
        unknownCount,
        qualityLowerBoundBps: decision.qualityLowerBoundBps,
        action: decision.action,
        previousWeightBps: currentWeightBps,
        nextWeightBps: decision.nextWeightBps,
        deltaBps: decision.appliedDeltaBps,
        reasons: decision.reasons,
        projectedExplorationSpendMicroUsd: projectedExplorationSpend.toString(),
        recordedByPrincipalId: tx.actor.principalId,
        recordedAtIso: tx.nowIso,
      });

      const snapRes = await tx.client.query<RawCalibrationSnapshotRow>(
        `INSERT INTO opc.calibration_snapshot (
           id, company_id, policy_id, profile_key, domain, provider_version_tag,
           sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
           action, previous_weight_bps, next_weight_bps, delta_bps,
           reasons_json, snapshot_digest, recorded_by_principal_id, recorded_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14,
           $15::jsonb, $16, $17, $18::timestamptz
         )
         RETURNING ${CALIBRATION_SNAPSHOT_COLUMNS}`,
        [
          snapshotId,
          tx.companyId,
          targetPolicyId,
          profileKey,
          domain,
          providerVersionTag,
          sampleSize,
          observedPasses,
          unknownCount,
          decision.qualityLowerBoundBps,
          decision.action,
          currentWeightBps,
          decision.nextWeightBps,
          decision.appliedDeltaBps,
          JSON.stringify(decision.reasons),
          snapshotDigest,
          tx.actor.principalId,
          tx.nowIso,
        ],
      );
      const snapshot = mapCalibrationSnapshotRow(snapRes.rows[0]!);

      let updatedPolicy = policy;
      let eventType: string;

      if (decision.action === 'FREEZE_ROLLBACK') {
        const updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `UPDATE opc.routing_weight_policy
           SET frozen = true,
               active_weights_json = fixed_weights_json,
               last_calibrated_at = $3::timestamptz,
               version = version + 1,
               updated_at = $3::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [tx.companyId, targetPolicyId, tx.nowIso],
        );
        updatedPolicy = mapRoutingWeightPolicyRow(updateRes.rows[0]!);
        eventType = 'ROUTING_CALIBRATION_FROZEN_ROLLBACK';
      } else if (decision.action === 'ADJUST') {
        const nextActive: Record<string, number> = {};
        for (const [k, v] of Object.entries(policy.activeWeights)) {
          Object.defineProperty(nextActive, k, {
            value: v,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        Object.defineProperty(nextActive, profileKey, {
          value: decision.nextWeightBps,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const nextActiveJson = serializeJsonObject(nextActive, 'activeWeights');
        const nextSpent =
          policy.mode === 'AUTO' ? projectedExplorationSpend : policy.explorationSpentMicroUsd;

        const updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `UPDATE opc.routing_weight_policy
           SET active_weights_json = $3::jsonb,
               exploration_spent_micro_usd = $4,
               last_calibrated_at = $5::timestamptz,
               version = version + 1,
               updated_at = $5::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [tx.companyId, targetPolicyId, nextActiveJson, nextSpent.toString(), tx.nowIso],
        );
        updatedPolicy = mapRoutingWeightPolicyRow(updateRes.rows[0]!);
        eventType = 'ROUTING_CALIBRATION_ADJUSTED';
      } else {
        eventType = 'ROUTING_CALIBRATION_HELD';
      }

      const result: RunRoutingWeightCalibrationResult = {
        policy: updatedPolicy,
        snapshot,
        decision,
      };

      return {
        result,
        receiptResult: serializeForCommandReceipt(result) as RunRoutingWeightCalibrationResult,
        targetType: 'routing_weight_policy',
        targetId: targetPolicyId,
        auditSummary: `Calibration ${decision.action} for policy ${targetPolicyId} profile '${profileKey}' (${currentWeightBps} -> ${decision.nextWeightBps})`,
        auditMetadata: {
          snapshotId,
          profileKey,
          domain,
          providerVersionTag,
          action: decision.action,
          frozen: updatedPolicy.frozen,
          qualityLowerBoundBps: decision.qualityLowerBoundBps,
          reasons: decision.reasons,
        },
        events: [
          {
            eventType,
            aggregateType: 'routing_weight_policy',
            aggregateId: targetPolicyId,
            correlationKey: `${policy.scope}:${profileKey}`,
            payload: {
              policyId: targetPolicyId,
              snapshotId,
              profileKey,
              domain,
              providerVersionTag,
              action: decision.action,
              previousWeightBps: currentWeightBps,
              nextWeightBps: decision.nextWeightBps,
              appliedDeltaBps: decision.appliedDeltaBps,
              frozen: updatedPolicy.frozen,
              qualityLowerBoundBps: decision.qualityLowerBoundBps,
              reasons: decision.reasons,
            },
          },
        ],
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveRunCalibrationResult(execResult.result),
    };
  }
  return execResult;
}

/**
 * Manually freezes, rolls back to static baseline, or unfreezes a routing weight policy
 * (`PublishCapability`, `human | service` ONLY) with optimistic CAS (`expectedVersion`).
 */
export async function freezeOrRollbackWeightPolicy(
  bus: CommandBus,
  input: FreezeOrRollbackWeightPolicyInput,
): Promise<CommandExecutionResult<RoutingWeightPolicyRecord>> {
  const targetPolicyId = weightPolicyId(input.policyId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const operation = assertValidEnum<WeightPolicyOperation>(
    input.operation,
    WEIGHT_POLICY_OPERATION_SET,
    'operation',
  );
  const reason = assertNonEmptyText(input.reason, 'reason');

  const execResult = await bus.execute<RoutingWeightPolicyRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'freeze_or_rollback_weight_policy',
      policyId: targetPolicyId,
      expectedVersion,
      operation,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.routing_weight_policy', id: targetPolicyId },
      ]),
    handler: async (tx) => {
      const existingRes = await tx.client.query<RawRoutingWeightPolicyRow>(
        `SELECT ${WEIGHT_POLICY_COLUMNS}
         FROM opc.routing_weight_policy
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetPolicyId],
      );
      const existingRow = existingRes.rows[0];
      if (existingRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Routing weight policy not found or access denied');
      }

      const existingVersion = parseSafeIntColumn(
        existingRow.version,
        'routing_weight_policy.version',
      );
      if (existingVersion !== expectedVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Routing weight policy ${targetPolicyId} version conflict: expected ${expectedVersion}, found ${existingVersion}`,
          { policyId: targetPolicyId, expectedVersion, actualVersion: existingVersion },
        );
      }

      let updateRes;
      if (operation === 'ROLLBACK_TO_BASELINE') {
        updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `UPDATE opc.routing_weight_policy
           SET frozen = true,
               active_weights_json = fixed_weights_json,
               version = version + 1,
               updated_at = $3::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [tx.companyId, targetPolicyId, tx.nowIso],
        );
      } else {
        const nextFrozen = operation === 'FREEZE';
        updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
          `UPDATE opc.routing_weight_policy
           SET frozen = $3,
               version = version + 1,
               updated_at = $4::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${WEIGHT_POLICY_COLUMNS}`,
          [tx.companyId, targetPolicyId, nextFrozen, tx.nowIso],
        );
      }

      const record = mapRoutingWeightPolicyRow(updateRes.rows[0]!);
      return {
        result: record,
        receiptResult: serializeForCommandReceipt(record) as RoutingWeightPolicyRecord,
        targetType: 'routing_weight_policy',
        targetId: record.policyId,
        auditSummary: `Applied ${operation} on routing weight policy ${record.policyId} (${reason})`,
        auditMetadata: {
          operation,
          reason,
          frozen: record.frozen,
          version: record.version,
        },
        events: [
          {
            eventType: 'WEIGHT_POLICY_FROZEN_OR_ROLLED_BACK',
            aggregateType: 'routing_weight_policy',
            aggregateId: record.policyId,
            correlationKey: record.scope,
            payload: {
              policyId: record.policyId,
              scope: record.scope,
              operation,
              reason,
              frozen: record.frozen,
              version: record.version,
            },
          },
        ],
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveRoutingWeightPolicyRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists tenant routing weight policies (`QueryAuthorizedView`).
 */
export async function listWeightPolicies(
  bus: CommandBus,
  input: ListWeightPoliciesInput,
): Promise<CommandExecutionResult<readonly RoutingWeightPolicyRecord[]>> {
  const modeFilter =
    input.mode !== undefined
      ? assertValidEnum<WeightPolicyMode>(input.mode, WEIGHT_POLICY_MODE_SET, 'mode')
      : null;
  const frozenFilter =
    input.frozen !== undefined ? assertBooleanField(input.frozen, 'frozen') : null;
  const scopeFilter = normalizeOptionalNonEmptyText(input.scope, 'scope');
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly RoutingWeightPolicyRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListWeightPolicies',
      mode: modeFilter,
      frozen: frozenFilter,
      scope: scopeFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawRoutingWeightPolicyRow>(
        `SELECT ${WEIGHT_POLICY_COLUMNS}
         FROM opc.routing_weight_policy
         WHERE company_id = $1
           AND ($2::text IS NULL OR mode = $2)
           AND ($3::boolean IS NULL OR frozen = $3)
           AND ($4::text IS NULL OR scope = $4)
         ORDER BY updated_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, modeFilter, frozenFilter, scopeFilter, limit],
      );
      const records = res.rows.map(mapRoutingWeightPolicyRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly RoutingWeightPolicyRecord[],
        targetType: 'routing_weight_policy',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} routing weight policy record(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveRoutingWeightPolicyRecord),
    };
  }
  return execResult;
}

/**
 * Lists immutable calibration snapshots for the tenant (`QueryAuthorizedView`).
 */
export async function listCalibrationSnapshots(
  bus: CommandBus,
  input: ListCalibrationSnapshotsInput,
): Promise<CommandExecutionResult<readonly CalibrationSnapshotRecord[]>> {
  const policyFilter = input.policyId !== undefined ? weightPolicyId(input.policyId) : null;
  const domainFilter = normalizeOptionalNonEmptyText(input.domain, 'domain');
  const profileKeyFilter = normalizeOptionalNonEmptyText(input.profileKey, 'profileKey');
  const actionFilter =
    input.action !== undefined
      ? assertValidEnum<CalibrationAction>(input.action, CALIBRATION_ACTION_SET, 'action')
      : null;
  const limit = parseLimit(input.limit, 100, 500);

  return await bus.execute<readonly CalibrationSnapshotRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCalibrationSnapshots',
      policyId: policyFilter,
      domain: domainFilter,
      profileKey: profileKeyFilter,
      action: actionFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.routing_weight_policy', id: policyFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawCalibrationSnapshotRow>(
        `SELECT ${CALIBRATION_SNAPSHOT_COLUMNS}
         FROM opc.calibration_snapshot
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR policy_id = $2)
           AND ($3::text IS NULL OR domain = $3)
           AND ($4::text IS NULL OR profile_key = $4)
           AND ($5::text IS NULL OR action = $5)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $6`,
        [tx.companyId, policyFilter, domainFilter, profileKeyFilter, actionFilter, limit],
      );
      const records = res.rows.map(mapCalibrationSnapshotRow);
      return {
        result: records,
        targetType: 'calibration_snapshot',
        targetId: policyFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} calibration snapshot(s)`,
      };
    },
  });
}

// ============================================================================
// 2. Joint Cognitive Strategy Optimization & Speculative Sandbox (LIFE-06-02)
// ============================================================================

/**
 * Registers a joint cognitive strategy profile in `DRAFT` or `CANDIDATE` status
 * (`PublishCapability`, `human | service` ONLY). Cannot enter `ACTIVE` without A/B/C holdout promotion.
 */
export async function registerCognitiveStrategy(
  bus: CommandBus,
  input: RegisterCognitiveStrategyInput,
): Promise<CommandExecutionResult<CognitiveStrategyRecord>> {
  const name = assertNonEmptyText(input.name, 'name');
  const domain = assertNonEmptyText(input.domain, 'domain');
  const tier = assertValidEnum<CognitiveTier>(input.tier, COGNITIVE_TIER_SET, 'tier');
  const modelRef = normalizeOptionalNonEmptyText(input.modelRef, 'modelRef');
  const deterministicProgramRef = normalizeOptionalNonEmptyText(
    input.deterministicProgramRef,
    'deterministicProgramRef',
  );
  if (tier === 'T0' && deterministicProgramRef === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'deterministicProgramRef is required for T0 deterministic strategies',
      { tier, name },
    );
  }

  const ragConfig = normalizeRagConfig(input.ragConfig);
  const capabilities = normalizeCapabilities(input.capabilities);
  const costProfile = normalizeCostProfile(input.costProfile);
  const verificationTier = assertNonEmptyText(input.verificationTier, 'verificationTier');
  const reasoningEffort = assertNonEmptyText(input.reasoningEffort, 'reasoningEffort');
  const dataResidency = assertNonEmptyText(input.dataResidency, 'dataResidency');
  const qualityLowerBoundBps = assertBoundedInt(
    input.qualityLowerBoundBps,
    'qualityLowerBoundBps',
    0,
    FULL_BPS,
  );
  const fitScoreBps = assertBoundedInt(input.fitScoreBps, 'fitScoreBps', 0, FULL_BPS);
  const initialStatus =
    input.initialStatus !== undefined
      ? assertValidEnum<InitialCognitiveStrategyStatus>(
          input.initialStatus,
          INITIAL_STRATEGY_STATUS_SET,
          'initialStatus',
        )
      : 'CANDIDATE';

  const serializedCostProfile = serializeCostProfileJson(costProfile);
  const ragConfigJson = serializeJsonObject(
    ragConfig as unknown as Record<string, unknown>,
    'ragConfig',
  );
  const capabilitiesJson = serializeJsonObject(
    capabilities as unknown as Record<string, unknown>,
    'capabilities',
  );
  const costProfileJson = serializeJsonObject(serializedCostProfile, 'costProfile');

  const execResult = await bus.execute<CognitiveStrategyRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_cognitive_strategy',
      name,
      domain,
      tier,
      modelRef,
      deterministicProgramRef,
      ragConfig,
      capabilities,
      costProfile: serializedCostProfile,
      verificationTier,
      reasoningEffort,
      dataResidency,
      qualityLowerBoundBps,
      fitScoreBps,
      initialStatus,
    },
    handler: async (tx) => {
      const newStrategyId = cognitiveStrategyId(randomUUID());
      let insertedRes;
      try {
        insertedRes = await tx.client.query<RawCognitiveStrategyRow>(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id,
             version, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::jsonb, $9::jsonb, $10::jsonb,
             $11, $12, $13,
             $14, $15, $16, NULL, NULL,
             1, $17::timestamptz, $17::timestamptz
           )
           RETURNING ${COGNITIVE_STRATEGY_COLUMNS}`,
          [
            newStrategyId,
            tx.companyId,
            name,
            domain,
            tier,
            modelRef,
            deterministicProgramRef,
            ragConfigJson,
            capabilitiesJson,
            costProfileJson,
            verificationTier,
            reasoningEffort,
            dataResidency,
            qualityLowerBoundBps,
            fitScoreBps,
            initialStatus,
            tx.nowIso,
          ],
        );
      } catch (error: unknown) {
        if (isPgUniqueViolation(error)) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cognitive strategy '${name}' already exists in domain '${domain}'`,
            { domain, name },
          );
        }
        throw error;
      }

      const record = mapCognitiveStrategyRow(insertedRes.rows[0]!);
      return {
        result: record,
        receiptResult: serializeForCommandReceipt(record) as CognitiveStrategyRecord,
        targetType: 'cognitive_strategy_profile',
        targetId: record.strategyId,
        auditSummary: `Registered cognitive strategy '${record.name}' (${record.tier}, ${record.status}) in domain '${record.domain}'`,
        auditMetadata: {
          name: record.name,
          domain: record.domain,
          tier: record.tier,
          status: record.status,
          dataResidency: record.dataResidency,
        },
        events: [
          {
            eventType: 'COGNITIVE_STRATEGY_REGISTERED',
            aggregateType: 'cognitive_strategy_profile',
            aggregateId: record.strategyId,
            correlationKey: record.domain,
            payload: {
              strategyId: record.strategyId,
              name: record.name,
              domain: record.domain,
              tier: record.tier,
              status: record.status,
              dataResidency: record.dataResidency,
              qualityLowerBoundBps: record.qualityLowerBoundBps,
              fitScoreBps: record.fitScoreBps,
              version: record.version,
            },
          },
        ],
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveCognitiveStrategyRecord(execResult.result),
    };
  }
  return execResult;
}

interface VariantHoldoutStats {
  readonly variantId: string;
  readonly armCode: string;
  readonly role: 'BASELINE' | 'VARIANT';
  readonly sampleSize: number;
  readonly recordedOutcomes: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly unknownCount: number;
  readonly lowerBoundBps: number;
}

/**
 * Transitions a cognitive strategy profile (`PublishCapability`, `human | service` ONLY)
 * with optimistic CAS (`expectedVersion`). Promoting to `ACTIVE` requires a `COMPLETED`
 * A/B/C holdout `opc.experiment` whose treatment satisfies conservative Wilson lower-bound
 * non-inferiority (`UNKNOWN` kept in denominator); rejections record a durable `DENY` audit.
 */
export async function promoteCognitiveStrategy(
  bus: CommandBus,
  input: PromoteCognitiveStrategyInput,
): Promise<CommandExecutionResult<CognitiveStrategyRecord>> {
  const targetStrategyId = cognitiveStrategyId(input.strategyId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const nextStatus = assertValidEnum<PromotableCognitiveStrategyStatus>(
    input.nextStatus,
    PROMOTABLE_STRATEGY_STATUS_SET,
    'nextStatus',
  );
  const targetExperimentId =
    input.experimentId !== undefined ? experimentId(input.experimentId) : null;
  const minHoldoutSamples =
    input.minHoldoutSamples !== undefined
      ? assertPositiveSafeInt(input.minHoldoutSamples, 'minHoldoutSamples')
      : 1;
  const qualityFloorBps =
    input.qualityFloorBps !== undefined
      ? assertBoundedInt(input.qualityFloorBps, 'qualityFloorBps', 0, FULL_BPS)
      : undefined;
  const reason = input.reason !== undefined ? input.reason.trim() : '';

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<CognitiveStrategyRecord>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'promote_cognitive_strategy',
          strategyId: targetStrategyId,
          expectedVersion,
          nextStatus,
          experimentId: targetExperimentId,
          minHoldoutSamples,
          qualityFloorBps: qualityFloorBps ?? null,
          reason,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.cognitive_strategy_profile', id: targetStrategyId },
            { table: 'opc.experiment', id: targetExperimentId },
          ]),
        handler: async (tx) => {
          const existingRes = await tx.client.query<RawCognitiveStrategyRow>(
            `SELECT ${COGNITIVE_STRATEGY_COLUMNS}
             FROM opc.cognitive_strategy_profile
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetStrategyId],
          );
          const existingRow = existingRes.rows[0];
          if (existingRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Cognitive strategy profile not found or access denied',
            );
          }

          const existingVersion = parseSafeIntColumn(
            existingRow.version,
            'cognitive_strategy_profile.version',
          );
          if (existingVersion !== expectedVersion) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Cognitive strategy ${targetStrategyId} version conflict: expected ${expectedVersion}, found ${existingVersion}`,
              { strategyId: targetStrategyId, expectedVersion, actualVersion: existingVersion },
            );
          }

          assertCognitiveStrategyTransition(existingRow.status, nextStatus);

          const denyPromotion = (denyReason: string, metadata: Record<string, unknown>): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'cognitive_strategy_profile',
              targetId: targetStrategyId,
              reason: denyReason,
              metadata: {
                strategyId: targetStrategyId,
                nextStatus,
                experimentId: targetExperimentId,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              strategyId: targetStrategyId,
              experimentId: targetExperimentId,
              ...metadata,
            });
          };

          let updatedRes;
          let holdoutAuditDetail: Record<string, unknown> = {};

          if (nextStatus === 'ACTIVE') {
            if (targetExperimentId === null) {
              denyPromotion(
                'Promoting a cognitive strategy to ACTIVE requires a completed A/B/C holdout experimentId',
                {},
              );
            }
            const verifiedExpId = targetExperimentId!;

            const expRes = await tx.client.query<{
              readonly id: string;
              readonly status: string;
              readonly max_allowed_regression_bps: string | number;
            }>(
              `SELECT id, status, max_allowed_regression_bps
               FROM opc.experiment
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, verifiedExpId],
            );
            const expRow = expRes.rows[0];
            if (expRow === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
            }
            if (expRow.status !== 'COMPLETED') {
              denyPromotion(
                `Cognitive strategy cannot enter ACTIVE with experiment ${verifiedExpId} in ${expRow.status} status (COMPLETED required)`,
                { experimentStatus: expRow.status },
              );
            }

            const varRes = await tx.client.query<{
              readonly id: string;
              readonly arm_code: string;
              readonly role: 'BASELINE' | 'VARIANT';
            }>(
              `SELECT id, arm_code, role
               FROM opc.experiment_variant
               WHERE company_id = $1 AND experiment_id = $2
               ORDER BY id ASC`,
              [tx.companyId, verifiedExpId],
            );

            const assignRes = await tx.client.query<{
              readonly id: string;
              readonly variant_id: string;
            }>(
              `SELECT id, variant_id
               FROM opc.experiment_assignment
               WHERE company_id = $1 AND experiment_id = $2
               ORDER BY id ASC`,
              [tx.companyId, verifiedExpId],
            );

            const latestOutcomeRes = await tx.client.query<{
              readonly assignment_id: string;
              readonly variant_id: string;
              readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
            }>(
              `SELECT DISTINCT ON (eo.assignment_id)
                 eo.assignment_id,
                 ev.id AS variant_id,
                 eo.verdict
               FROM opc.experiment_outcome eo
               JOIN opc.experiment_variant ev
                 ON ev.company_id = eo.company_id
                AND ev.id = eo.variant_id
               WHERE eo.company_id = $1 AND eo.experiment_id = $2
               ORDER BY eo.assignment_id ASC, eo.revision DESC`,
              [tx.companyId, verifiedExpId],
            );

            const outcomeByAssignment = new Map<
              string,
              { readonly variantId: string; readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN' }
            >();
            for (const oRow of latestOutcomeRes.rows) {
              outcomeByAssignment.set(oRow.assignment_id, {
                variantId: oRow.variant_id,
                verdict: oRow.verdict,
              });
            }

            const assignmentsByVariant = new Map<string, string[]>();
            for (const aRow of assignRes.rows) {
              const list = assignmentsByVariant.get(aRow.variant_id);
              if (list !== undefined) {
                list.push(aRow.id);
              } else {
                assignmentsByVariant.set(aRow.variant_id, [aRow.id]);
              }
            }

            const variantStats: VariantHoldoutStats[] = varRes.rows.map((vRow) => {
              const varAssignIds = assignmentsByVariant.get(vRow.id) ?? [];
              let passCount = 0;
              let failCount = 0;
              let unknownCount = 0;
              let recordedOutcomes = 0;

              for (const assignId of varAssignIds) {
                const outcome = outcomeByAssignment.get(assignId);
                if (outcome === undefined) {
                  unknownCount += 1;
                } else {
                  recordedOutcomes += 1;
                  if (outcome.verdict === 'PASS') {
                    passCount += 1;
                  } else if (outcome.verdict === 'FAIL') {
                    failCount += 1;
                  } else {
                    unknownCount += 1;
                  }
                }
              }

              const sampleSize = varAssignIds.length;
              const lowerBoundBps = computeConservativeLowerBoundBps(
                passCount,
                sampleSize,
                unknownCount,
              );

              return {
                variantId: vRow.id,
                armCode: vRow.arm_code,
                role: vRow.role,
                sampleSize,
                recordedOutcomes,
                passCount,
                failCount,
                unknownCount,
                lowerBoundBps,
              };
            });

            const baselineStats = variantStats.find((s) => s.role === 'BASELINE');
            if (
              baselineStats === undefined ||
              baselineStats.recordedOutcomes === 0 ||
              baselineStats.sampleSize < minHoldoutSamples
            ) {
              denyPromotion(
                `Holdout experiment ${verifiedExpId} lacks sufficient recorded BASELINE outcomes (sampleSize=${baselineStats?.sampleSize ?? 0}, minHoldoutSamples=${minHoldoutSamples})`,
                { variantStats, minHoldoutSamples },
              );
            }
            const verifiedBaseline = baselineStats!;

            const treatmentStats = variantStats.filter((s) => s.role === 'VARIANT');
            if (treatmentStats.length === 0) {
              denyPromotion(
                `Holdout experiment ${verifiedExpId} lacks any VARIANT treatment arm`,
                { variantStats },
              );
            }

            const matchedArm = treatmentStats.find(
              (s) => s.armCode === existingRow.name || s.armCode === existingRow.id,
            );
            if (matchedArm === undefined) {
              denyPromotion(
                `Holdout experiment ${verifiedExpId} has no matching VARIANT arm for strategy '${existingRow.name}' (${existingRow.id})`,
                {
                  strategyName: existingRow.name,
                  strategyId: existingRow.id,
                  availableArms: treatmentStats.map((s) => s.armCode),
                },
              );
            }
            const winnerArm = matchedArm!;

            const maxAllowedRegressionBps = parseSafeIntColumn(
              expRow.max_allowed_regression_bps,
              'experiment.max_allowed_regression_bps',
            );
            const nonInferiorFloorBps = Math.max(
              0,
              verifiedBaseline.lowerBoundBps - maxAllowedRegressionBps,
            );
            const requiredFloorBps =
              qualityFloorBps !== undefined
                ? Math.max(qualityFloorBps, nonInferiorFloorBps)
                : nonInferiorFloorBps;

            if (
              winnerArm.sampleSize < minHoldoutSamples ||
              winnerArm.recordedOutcomes === 0 ||
              winnerArm.passCount === 0 ||
              winnerArm.lowerBoundBps < requiredFloorBps
            ) {
              denyPromotion(
                `Holdout non-inferiority gate failed for experiment ${verifiedExpId} arm '${winnerArm.armCode}' (lowerBoundBps=${winnerArm.lowerBoundBps}, requiredFloorBps=${requiredFloorBps}, sampleSize=${winnerArm.sampleSize}, minHoldoutSamples=${minHoldoutSamples})`,
                {
                  requiredFloorBps,
                  nonInferiorFloorBps,
                  maxAllowedRegressionBps,
                  minHoldoutSamples,
                  baselineLowerBoundBps: verifiedBaseline.lowerBoundBps,
                  treatmentArm: winnerArm,
                },
              );
            }

            holdoutAuditDetail = {
              experimentId: verifiedExpId,
              winningArmCode: winnerArm.armCode,
              treatmentLowerBoundBps: winnerArm.lowerBoundBps,
              baselineLowerBoundBps: verifiedBaseline.lowerBoundBps,
              requiredFloorBps,
              treatmentSampleSize: winnerArm.sampleSize,
            };

            updatedRes = await tx.client.query<RawCognitiveStrategyRow>(
              `UPDATE opc.cognitive_strategy_profile
               SET status = 'ACTIVE',
                   experiment_id = $3,
                   approved_by_principal_id = $4,
                   version = version + 1,
                   updated_at = $5::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${COGNITIVE_STRATEGY_COLUMNS}`,
              [tx.companyId, targetStrategyId, verifiedExpId, tx.actor.principalId, tx.nowIso],
            );
          } else {
            updatedRes = await tx.client.query<RawCognitiveStrategyRow>(
              `UPDATE opc.cognitive_strategy_profile
               SET status = $3,
                   version = version + 1,
                   updated_at = $4::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${COGNITIVE_STRATEGY_COLUMNS}`,
              [tx.companyId, targetStrategyId, nextStatus, tx.nowIso],
            );
          }

          const record = mapCognitiveStrategyRow(updatedRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as CognitiveStrategyRecord,
            targetType: 'cognitive_strategy_profile',
            targetId: record.strategyId,
            auditSummary: `Transitioned cognitive strategy '${record.name}' from ${existingRow.status} to ${record.status} (v${record.version})`,
            auditMetadata: {
              previousStatus: existingRow.status,
              nextStatus: record.status,
              version: record.version,
              reason,
              ...holdoutAuditDetail,
            },
            events: [
              {
                eventType: 'COGNITIVE_STRATEGY_TRANSITIONED',
                aggregateType: 'cognitive_strategy_profile',
                aggregateId: record.strategyId,
                correlationKey: record.domain,
                payload: {
                  strategyId: record.strategyId,
                  name: record.name,
                  domain: record.domain,
                  previousStatus: existingRow.status,
                  status: record.status,
                  experimentId: record.experimentId,
                  approvedByPrincipalId: record.approvedByPrincipalId,
                  version: record.version,
                  reason,
                },
              },
            ],
          };
        },
      }),
    bus,
  );

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveCognitiveStrategyRecord(execResult.result),
    };
  }
  return execResult;
}

interface RawComputePoolHealthRow {
  readonly data_residency_policy: string;
  readonly placement: string;
  readonly vram_capacity_mb: string | number;
  readonly observed_vram_mb: string | number | null;
  readonly vram_reserved_mb: string | number;
  readonly slot_capacity: string | number;
  readonly observed_slots: string | number | null;
  readonly slots_reserved: string | number;
  readonly max_temp_celsius: string | number;
  readonly observed_temp_celsius: string | number | null;
  readonly max_observation_age_sec: string | number;
  readonly observed_at: Date | string | null;
  readonly status: string;
}

function isComputePoolHealthyForStrategy(row: RawComputePoolHealthRow, nowMs: number): boolean {
  if (row.status !== 'ONLINE') {
    return false;
  }
  if (row.observed_vram_mb === null || row.observed_slots === null || row.observed_at === null) {
    return false;
  }
  const observedAtMs = parseTimestampColumn(row.observed_at, 'compute_pool.observed_at').ms;
  const maxObservationAgeSec = parseSafeIntColumn(
    row.max_observation_age_sec,
    'compute_pool.max_observation_age_sec',
  );
  const observationAgeSec = Math.max(0, Math.floor((nowMs - observedAtMs) / 1000));
  if (observationAgeSec > maxObservationAgeSec) {
    return false;
  }
  const maxTempCelsius = parseSafeIntColumn(row.max_temp_celsius, 'compute_pool.max_temp_celsius');
  const observedTempCelsius =
    row.observed_temp_celsius !== null
      ? parseSafeIntColumn(row.observed_temp_celsius, 'compute_pool.observed_temp_celsius')
      : null;
  const thermalOk =
    observedTempCelsius !== null
      ? observedTempCelsius <= maxTempCelsius
      : row.placement === 'REMOTE_GATEWAY' || row.placement === 'LOCAL_CPU';
  if (!thermalOk) {
    return false;
  }
  const observedVramMb = parseSafeIntColumn(row.observed_vram_mb, 'compute_pool.observed_vram_mb');
  const vramReservedMb = parseSafeIntColumn(row.vram_reserved_mb, 'compute_pool.vram_reserved_mb');
  const slotCapacity = parseSafeIntColumn(row.slot_capacity, 'compute_pool.slot_capacity');
  const observedSlots = parseSafeIntColumn(row.observed_slots, 'compute_pool.observed_slots');
  const slotsReserved = parseSafeIntColumn(row.slots_reserved, 'compute_pool.slots_reserved');
  if (observedVramMb < vramReservedMb || observedSlots < slotsReserved) {
    return false;
  }
  return Math.min(slotCapacity, observedSlots) > slotsReserved;
}

/**
 * Selects the optimal cognitive strategy (`QueryAuthorizedView`) using Stage-1 hard filters
 * (`NO_FEASIBLE_PROFILE` rather than silent quality/residency degradation, `T0` deterministic
 * non-override, and live `opc.compute_pool` availability) followed by Stage-2 Pareto expected
 * full-cost minimization in exact `BigInt` micro-USD.
 */
export async function selectOptimalCognitiveStrategy(
  bus: CommandBus,
  input: SelectOptimalCognitiveStrategyInput,
): Promise<CommandExecutionResult<JointCognitiveStrategyDecision>> {
  const domain = assertNonEmptyText(input.domain, 'domain');
  if (!isPlainRecord(input.requirements)) {
    throw new OpcError('VALIDATION_ERROR', 'requirements must be a plain object');
  }
  const reqObj = input.requirements;
  const normalizedRequirements: CognitiveTaskRequirements = {
    requiredResidency: assertNonEmptyText(reqObj.requiredResidency, 'requirements.requiredResidency'),
    requiredModalities: assertStringArrayField(
      reqObj.requiredModalities,
      'requirements.requiredModalities',
    ),
    requiresStructuredOutput: assertBooleanField(
      reqObj.requiresStructuredOutput,
      'requirements.requiresStructuredOutput',
    ),
    requiresTools: assertBooleanField(reqObj.requiresTools, 'requirements.requiresTools'),
    requiresReasoningEffort: assertBooleanField(
      reqObj.requiresReasoningEffort,
      'requirements.requiresReasoningEffort',
    ),
    deterministicCapable: assertBooleanField(
      reqObj.deterministicCapable,
      'requirements.deterministicCapable',
    ),
    qualityFloorBps: assertBoundedInt(
      reqObj.qualityFloorBps,
      'requirements.qualityFloorBps',
      0,
      FULL_BPS,
    ),
    deadlineMs: assertNonNegativeSafeInt(reqObj.deadlineMs, 'requirements.deadlineMs'),
    maxBudgetMicroUsd: assertMicroUsdBigInt(
      reqObj.maxBudgetMicroUsd,
      'requirements.maxBudgetMicroUsd',
    ),
  };

  const includeCandidates =
    input.includeCandidates !== undefined
      ? assertBooleanField(input.includeCandidates, 'includeCandidates')
      : false;
  const unavailableResidencies = new Set(
    input.unavailablePoolResidencies !== undefined
      ? assertStringArrayField(input.unavailablePoolResidencies, 'unavailablePoolResidencies')
      : [],
  );
  const authorizedIds =
    input.authorizedStrategyIds !== undefined
      ? new Set(assertStringArrayField(input.authorizedStrategyIds, 'authorizedStrategyIds'))
      : null;

  const execResult = await bus.execute<JointCognitiveStrategyDecision>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'SelectOptimalCognitiveStrategy',
      domain,
      requirements: {
        ...normalizedRequirements,
        maxBudgetMicroUsd: normalizedRequirements.maxBudgetMicroUsd.toString(),
      },
      includeCandidates,
      unavailablePoolResidencies: [...unavailableResidencies],
      authorizedStrategyIds: authorizedIds !== null ? [...authorizedIds] : null,
    },
    handler: async (tx) => {
      const allowedStatuses = includeCandidates ? ['ACTIVE', 'CANDIDATE'] : ['ACTIVE'];
      const stratRes = await tx.client.query<RawCognitiveStrategyRow>(
        `SELECT ${COGNITIVE_STRATEGY_COLUMNS}
         FROM opc.cognitive_strategy_profile
         WHERE company_id = $1
           AND domain = $2
           AND status = ANY($3::text[])
         ORDER BY id ASC`,
        [tx.companyId, domain, allowedStatuses],
      );

      const poolRes = await tx.client.query<RawComputePoolHealthRow>(
        `SELECT
           data_residency_policy,
           placement,
           vram_capacity_mb,
           observed_vram_mb,
           vram_reserved_mb,
           slot_capacity,
           observed_slots,
           slots_reserved,
           max_temp_celsius,
           observed_temp_celsius,
           max_observation_age_sec,
           observed_at,
           status
         FROM opc.compute_pool
         WHERE company_id = $1`,
        [tx.companyId],
      );

      const poolsByResidency = new Map<string, RawComputePoolHealthRow[]>();
      for (const pRow of poolRes.rows) {
        const list = poolsByResidency.get(pRow.data_residency_policy);
        if (list !== undefined) {
          list.push(pRow);
        } else {
          poolsByResidency.set(pRow.data_residency_policy, [pRow]);
        }
      }

      const candidates: CognitiveStrategyCandidate[] = stratRes.rows.map((row) => {
        const strategy = mapCognitiveStrategyRow(row);
        const matchingPools = poolsByResidency.get(strategy.dataResidency);
        const livePoolAvailable =
          matchingPools === undefined ||
          matchingPools.length === 0 ||
          matchingPools.some((poolRow) => isComputePoolHealthyForStrategy(poolRow, tx.nowMs));

        const poolAvailable = !unavailableResidencies.has(strategy.dataResidency) && livePoolAvailable;
        const authorized = authorizedIds === null ? true : authorizedIds.has(strategy.strategyId);

        return {
          profileId: strategy.strategyId,
          tier: strategy.tier,
          authorized,
          versionPinned: strategy.capabilities.versionPinned,
          poolAvailable,
          allowedResidencies: strategy.capabilities.allowedResidencies,
          supportedModalities: strategy.capabilities.supportedModalities,
          supportsStructuredOutput: strategy.capabilities.supportsStructuredOutput,
          supportsTools: strategy.capabilities.supportsTools,
          supportsReasoningEffort: strategy.capabilities.supportsReasoningEffort,
          qualityLowerBoundBps: strategy.qualityLowerBoundBps,
          tailLatencyMs: strategy.costProfile.tailLatencyMs,
          fitScoreBps: strategy.fitScoreBps,
          inferenceCostMicroUsd: strategy.costProfile.inferenceCostMicroUsd,
          retrievalCostMicroUsd: strategy.costProfile.retrievalCostMicroUsd,
          toolCostMicroUsd: strategy.costProfile.toolCostMicroUsd,
          verificationCostMicroUsd: strategy.costProfile.verificationCostMicroUsd,
          reworkProbUpperBps: strategy.costProfile.reworkProbUpperBps,
          reworkCostMicroUsd: strategy.costProfile.reworkCostMicroUsd,
          delayLossMicroUsd: strategy.costProfile.delayLossMicroUsd,
          scarceQuotaOpportunityCostMicroUsd:
            strategy.costProfile.scarceQuotaOpportunityCostMicroUsd,
        };
      });

      const decision = evaluateJointCognitiveStrategy({
        requirements: normalizedRequirements,
        candidates,
      });

      return {
        result: decision,
        receiptResult: serializeForCommandReceipt(decision) as JointCognitiveStrategyDecision,
        targetType: 'cognitive_strategy_profile',
        targetId: decision.selected?.profileId ?? tx.companyId,
        auditSummary:
          decision.status === 'SELECTED'
            ? `Selected Pareto-optimal cognitive strategy ${decision.selected!.profileId} (${decision.selected!.tier}) for domain '${domain}'`
            : `No feasible cognitive strategy found for domain '${domain}' (${decision.rejections.length} rejected)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveJointCognitiveStrategyDecision(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists tenant cognitive strategy profiles (`QueryAuthorizedView`).
 */
export async function listCognitiveStrategies(
  bus: CommandBus,
  input: ListCognitiveStrategiesInput,
): Promise<CommandExecutionResult<readonly CognitiveStrategyRecord[]>> {
  const domainFilter = normalizeOptionalNonEmptyText(input.domain, 'domain');
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<CognitiveStrategyStatus>(
          input.status,
          COGNITIVE_STRATEGY_STATUS_SET,
          'status',
        )
      : null;
  const tierFilter =
    input.tier !== undefined
      ? assertValidEnum<CognitiveTier>(input.tier, COGNITIVE_TIER_SET, 'tier')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly CognitiveStrategyRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCognitiveStrategies',
      domain: domainFilter,
      status: statusFilter,
      tier: tierFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawCognitiveStrategyRow>(
        `SELECT ${COGNITIVE_STRATEGY_COLUMNS}
         FROM opc.cognitive_strategy_profile
         WHERE company_id = $1
           AND ($2::text IS NULL OR domain = $2)
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR tier = $4)
         ORDER BY updated_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, domainFilter, statusFilter, tierFilter, limit],
      );
      const records = res.rows.map(mapCognitiveStrategyRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly CognitiveStrategyRecord[],
        targetType: 'cognitive_strategy_profile',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} cognitive strategy profile(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveCognitiveStrategyRecord),
    };
  }
  return execResult;
}

/**
 * Records an immutable speculative sandbox execution run (`RouteOrgRequest`, `SCH-009`),
 * blocking non-sandboxed, side-effect-attempting, or over-budget executions with durable `DENY`
 * audits, billing ALL branches in exact `BigInt`, and permitting at most one verified winner.
 */
export async function recordSpeculativeExecutionRun(
  bus: CommandBus,
  input: RecordSpeculativeExecutionRunInput,
): Promise<CommandExecutionResult<SpeculativeExecutionRunRecord>> {
  const validTaskId = taskId(input.taskId);
  const validStepId = stepId(input.stepId);
  const sandboxIsolated = assertBooleanField(input.sandboxIsolated, 'sandboxIsolated');
  const externalSideEffectsBlocked = assertBooleanField(
    input.externalSideEffectsBlocked,
    'externalSideEffectsBlocked',
  );
  const rootBudgetCapMicroUsd = assertMicroUsdBigInt(
    input.rootBudgetCapMicroUsd,
    'rootBudgetCapMicroUsd',
  );

  if (!Array.isArray(input.branches)) {
    throw new OpcError('VALIDATION_ERROR', 'branches must be an array');
  }
  if (input.branches.length < 2) {
    throw new OpcError('VALIDATION_ERROR', 'Speculative execution requires at least 2 branches', {
      branchCount: input.branches.length,
    });
  }

  const seenRefs = new Set<string>();
  const normalizedBranches: SpeculativeBranchRecord[] = input.branches.map((raw, idx) => {
    if (!isPlainRecord(raw)) {
      throw new OpcError('VALIDATION_ERROR', `branches[${idx}] must be a plain object`);
    }
    if (typeof raw['branchRef'] !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `branches[${idx}].branchRef must be a non-empty string`,
      );
    }
    const branchRef = assertNonEmptyText(raw['branchRef'], `branches[${idx}].branchRef`);
    if (seenRefs.has(branchRef)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate branchRef in branches: ${branchRef}`, {
        branchRef,
      });
    }
    seenRefs.add(branchRef);
    const costMicroUsd = assertMicroUsdBigInt(
      raw['costMicroUsd'],
      `branches[${idx}].costMicroUsd`,
    );
    const verifiedPassed = assertBooleanField(
      raw['verifiedPassed'],
      `branches[${idx}].verifiedPassed`,
    );
    const qualityScoreBps = assertBoundedInt(
      raw['qualityScoreBps'],
      `branches[${idx}].qualityScoreBps`,
      0,
      FULL_BPS,
    );
    const attemptedExternalSideEffect = assertBooleanField(
      raw['attemptedExternalSideEffect'],
      `branches[${idx}].attemptedExternalSideEffect`,
    );
    return {
      branchRef,
      costMicroUsd,
      verifiedPassed,
      qualityScoreBps,
      attemptedExternalSideEffect,
    };
  });

  const payloadBranches = normalizedBranches.map((b) => ({
    branchRef: b.branchRef,
    costMicroUsd: b.costMicroUsd.toString(),
    verifiedPassed: b.verifiedPassed,
    qualityScoreBps: b.qualityScoreBps,
    attemptedExternalSideEffect: b.attemptedExternalSideEffect,
  }));

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SpeculativeExecutionRunRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'record_speculative_execution_run',
          taskId: validTaskId,
          stepId: validStepId,
          sandboxIsolated,
          externalSideEffectsBlocked,
          rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
          branches: payloadBranches,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          const stepRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.step
             WHERE company_id = $1 AND id = $2 AND task_id = $3`,
            [tx.companyId, validStepId, validTaskId],
          );
          if (stepRes.rows[0] === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Task step not found or does not belong to company/task',
            );
          }

          const decision = evaluateSpeculativeSandboxCommit({
            sandboxIsolated,
            externalSideEffectsBlocked,
            rootBudgetCapMicroUsd,
            branches: normalizedBranches,
          });

          if (!decision.allowed) {
            const denyCode = decision.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'FORBIDDEN';
            const denyReason = decision.reasons.join('; ');
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'speculative_execution_run',
              targetId: validStepId,
              reason: denyReason,
              metadata: {
                taskId: validTaskId,
                stepId: validStepId,
                code: denyCode,
                reasons: decision.reasons,
                totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
                rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
              },
            });
            throw new OpcError(denyCode, denyReason, {
              taskId: validTaskId,
              stepId: validStepId,
              reasons: decision.reasons,
              totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
              rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
            });
          }

          const newRunId = speculativeRunId(randomUUID());
          const branchesJson = JSON.stringify(payloadBranches);
          const insertRes = await tx.client.query<RawSpeculativeRunRow>(
            `INSERT INTO opc.speculative_execution_run (
               id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
               branch_count, winner_branch_ref, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
               branches_json, recorded_by_principal_id, recorded_at
             ) VALUES (
               $1, $2, $3, $4, true, true,
               $5, $6, $7, $8,
               $9::jsonb, $10, $11::timestamptz
             )
             RETURNING ${SPECULATIVE_RUN_COLUMNS}`,
            [
              newRunId,
              tx.companyId,
              validTaskId,
              validStepId,
              normalizedBranches.length,
              decision.winnerBranchRef,
              rootBudgetCapMicroUsd.toString(),
              decision.totalBranchesCostMicroUsd.toString(),
              branchesJson,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );

          const record = mapSpeculativeRunRow(insertRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as SpeculativeExecutionRunRecord,
            targetType: 'speculative_execution_run',
            targetId: record.speculativeRunId,
            auditSummary: `Recorded speculative execution run ${record.speculativeRunId} (${record.branchCount} branches, totalCost=${record.totalBranchesCostMicroUsd.toString()}, winner=${record.winnerBranchRef ?? 'NONE'})`,
            auditMetadata: {
              taskId: record.taskId,
              stepId: record.stepId,
              branchCount: record.branchCount,
              winnerBranchRef: record.winnerBranchRef,
              discardedBranchRefs: record.discardedBranchRefs,
              totalBranchesCostMicroUsd: record.totalBranchesCostMicroUsd.toString(),
            },
            events: [
              {
                eventType: 'SPECULATIVE_EXECUTION_RECORDED',
                aggregateType: 'speculative_execution_run',
                aggregateId: record.speculativeRunId,
                correlationKey: record.taskId,
                payload: {
                  speculativeRunId: record.speculativeRunId,
                  taskId: record.taskId,
                  stepId: record.stepId,
                  branchCount: record.branchCount,
                  winnerBranchRef: record.winnerBranchRef,
                  discardedBranchRefs: record.discardedBranchRefs,
                  totalBranchesCostMicroUsd: record.totalBranchesCostMicroUsd.toString(),
                  rootBudgetCapMicroUsd: record.rootBudgetCapMicroUsd.toString(),
                },
              },
            ],
          };
        },
      }),
    bus,
  );

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveSpeculativeExecutionRunRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists immutable speculative sandbox execution runs (`QueryAuthorizedView`).
 */
export async function listSpeculativeRuns(
  bus: CommandBus,
  input: ListSpeculativeRunsInput,
): Promise<CommandExecutionResult<readonly SpeculativeExecutionRunRecord[]>> {
  const taskFilter = input.taskId !== undefined ? taskId(input.taskId) : null;
  const stepFilter = input.stepId !== undefined ? stepId(input.stepId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly SpeculativeExecutionRunRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListSpeculativeRuns',
      taskId: taskFilter,
      stepId: stepFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: taskFilter },
        { table: 'opc.step', id: stepFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawSpeculativeRunRow>(
        `SELECT ${SPECULATIVE_RUN_COLUMNS}
         FROM opc.speculative_execution_run
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR task_id = $2)
           AND ($3::uuid IS NULL OR step_id = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, taskFilter, stepFilter, limit],
      );
      const records = res.rows.map(mapSpeculativeRunRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly SpeculativeExecutionRunRecord[],
        targetType: 'speculative_execution_run',
        targetId: stepFilter ?? taskFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} speculative execution run(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveSpeculativeExecutionRunRecord),
    };
  }
  return execResult;
}
