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
import type { LocalArtifactStore, SandboxRunRequest, SandboxRunResult, SandboxRunnerPort } from '@opc/gateway';
import {
  CommandBus,
  wasDeniedAuditRecorded,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  claimStep,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  releaseReservation,
  reserveBudgetInTx,
  serializeJsonObject,
  settleUsage,
  submitStepOutcome,
  verifyStep,
  type CommandExecutionResult,
  type CommandHandlerOutput,
  type CommandOutboxEventInput,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  calibrationSnapshotId,
  canonicalizeJson,
  cognitiveStrategyId,
  companyId,
  computeCommandDigest,
  envelopeId,
  experimentId,
  leaseId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  runId,
  speculativeRunId,
  stepId,
  taskId,
  weightPolicyId,
  type CalibrationSnapshotId,
  type CognitiveStrategyId,
  type CompanyId,
  type EnvelopeId,
  type ExperimentId,
  type LeaseId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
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

export const ROUTING_FEEDBACK_OUTCOMES = Object.freeze(['PASS', 'FAIL', 'UNKNOWN'] as const);
export type RoutingFeedbackOutcome = (typeof ROUTING_FEEDBACK_OUTCOMES)[number];
const ROUTING_FEEDBACK_OUTCOME_SET: ReadonlySet<string> = new Set(ROUTING_FEEDBACK_OUTCOMES);

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SANDBOX_RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;
const SAFE_SANDBOX_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const FORBIDDEN_SANDBOX_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '.',
  '..',
  '__proto__',
  'constructor',
  'prototype',
]);
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;
const STRATEGY_SELECTION_GRANT_PERMISSIONS: readonly string[] = [
  'strategy.select',
  'capability.use',
  'capability.publish',
];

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
  readonly baselineCostMicroUsd: MicroUsd | null;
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
  readonly baselineCostMicroUsd?: MicroUsd | null | undefined;
  readonly explorationCapMicroUsd: MicroUsd;
  readonly cooldownSeconds: number;
  readonly minSampleSize: number;
  readonly hysteresisMinGainBps: number;
  readonly qualityFloorBps: number;
  readonly approvalRef: string;
  readonly expectedVersion?: number | undefined;
}

export interface RoutingFeedbackObservationView {
  readonly observationId: string;
  readonly companyId: CompanyId;
  readonly policyId: WeightPolicyId;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerAccountId: string;
  readonly providerVersionTag: string;
  readonly stepResultId: string | null;
  readonly experimentOutcomeId: string | null;
  readonly outcome: RoutingFeedbackOutcome;
  readonly netGainBps: number;
  readonly observedCostMicroUsd: MicroUsd;
  readonly baselineCostMicroUsd: MicroUsd | null;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RecordRoutingFeedbackObservationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly policyId: WeightPolicyId;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerAccountId: string;
  readonly stepResultId?: string | undefined;
  readonly baselineStepResultId?: string | undefined;
  readonly experimentOutcomeId?: string | undefined;
}

export interface ListRoutingFeedbackObservationsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly policyId?: WeightPolicyId | undefined;
  readonly profileKey?: string | undefined;
  readonly domain?: string | undefined;
  readonly providerAccountId?: string | undefined;
  readonly providerVersionTag?: string | undefined;
  readonly outcome?: RoutingFeedbackOutcome | undefined;
  readonly limit?: number | undefined;
}

export interface RunRoutingWeightCalibrationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly policyId: WeightPolicyId;
  readonly profileKey: string;
  readonly domain: string;
  readonly providerAccountId: string;
  readonly proposedWeightBps: number;
  /** Optional caller assertion strictly verified against authoritative `opc.provider_account.provider_version_tag`. */
  readonly providerVersionTag?: string | undefined;
  /** Optional caller assertions strictly verified against authoritative DB `opc.routing_feedback_observation` aggregates. */
  readonly sampleSize?: number | undefined;
  readonly observedPasses?: number | undefined;
  readonly unknownCount?: number | undefined;
  readonly candidateNetGainBps?: number | undefined;
  /** Caller flag; automatically forced true when live DB `provider_version_tag` differs from latest snapshot or window observations mix versions. */
  readonly versionDriftDetected?: boolean | undefined;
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

export interface SpeculativeBranchCostMeasureContext {
  readonly branchRef: string;
  readonly durationMs: number;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
}

export interface SpeculativeBranchOutputEvalContext {
  readonly branchRef: string;
  readonly artifactRef: string;
  readonly outputSha256: string;
  readonly outputText: string;
  readonly outputBytes: Uint8Array;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export type SpeculativeBranchOutputEvaluatorResult =
  | {
      readonly passed: boolean;
      readonly qualityScoreBps?: number | undefined;
      readonly notes?: string | undefined;
    }
  | 'PASS'
  | 'FAIL'
  | 'UNKNOWN';

export interface SpeculativeExecutionRuntimeDeps {
  readonly sandboxRunner: SandboxRunnerPort;
  readonly artifactStore: LocalArtifactStore;
  readonly branchOutputEvaluator?:
    | ((
        branch: SpeculativeBranchOutputEvalContext,
      ) =>
        | Promise<SpeculativeBranchOutputEvaluatorResult>
        | SpeculativeBranchOutputEvaluatorResult)
    | undefined;
  readonly measureBranchCost?:
    | ((ctx: SpeculativeBranchCostMeasureContext) => Promise<MicroUsd> | MicroUsd)
    | undefined;
  readonly settlerPrincipalId?: PrincipalId | undefined;
  readonly trustedVerifierPrincipalId?: PrincipalId | undefined;
}

export interface SpeculativeBranchExecutionInput {
  readonly branchRef: string;
  readonly reservedMicroUsd: MicroUsd;
  readonly command?: readonly string[] | undefined;
  readonly scriptSource?: string | undefined;
  readonly image?: string | undefined;
  readonly inputFiles?: Readonly<Record<string, string | Uint8Array>> | undefined;
  readonly outputFilePath: string;
  readonly timeoutMs: number;
  readonly memoryMb?: number | undefined;
  readonly cpus?: number | undefined;
  readonly qualityScoreBps?: number | undefined;
  readonly providerAccount?: string | undefined;
}

export interface ExecuteSpeculativeBranchesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly speculationBatchKey: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly envelopeId: EnvelopeId;
  readonly rootBudgetCapMicroUsd: MicroUsd;
  readonly producerPrincipalId: PrincipalId;
  readonly runId?: RunId | undefined;
  readonly leaseId?: LeaseId | undefined;
  readonly fencingEpoch?: number | undefined;
  readonly branches: readonly SpeculativeBranchExecutionInput[];
}

export interface SpeculativeBranchRecord {
  readonly branchRef: string;
  readonly costMicroUsd: MicroUsd;
  readonly verifiedPassed: boolean;
  readonly qualityScoreBps: number;
  readonly attemptedExternalSideEffect: boolean;
  readonly reservationId?: string | undefined;
  readonly usageEntryId?: string | undefined;
  readonly artifactRef?: string | undefined;
  readonly outputSha256?: string | undefined;
}

export type SpeculativeRunVerificationStatus =
  | 'VERIFIED'
  | 'PENDING_HUMAN_VERIFICATION'
  | 'NO_WINNER';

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
  readonly speculationBatchKey?: string | undefined;
  readonly winningStepResultId?: string | null | undefined;
  readonly pendingStepResultId?: string | null | undefined;
  readonly candidateBranchRef?: string | null | undefined;
  readonly verificationStatus?: SpeculativeRunVerificationStatus | undefined;
  readonly usageEntryIds?: readonly string[] | undefined;
}

export interface RecordSpeculativeExecutionRunInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly speculationBatchKey: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly sandboxIsolated: boolean;
  readonly externalSideEffectsBlocked: boolean;
  readonly rootBudgetCapMicroUsd: MicroUsd;
  readonly branches: readonly SpeculativeBranchInput[];
  readonly winningStepResultId?: string | null | undefined;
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
  readonly baseline_cost_micro_usd: string | number | null;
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

interface RawRoutingFeedbackObservationRow {
  readonly id: string;
  readonly company_id: string;
  readonly policy_id: string;
  readonly profile_key: string;
  readonly domain: string;
  readonly provider_account_id: string;
  readonly provider_version_tag: string;
  readonly step_result_id: string | null;
  readonly experiment_outcome_id: string | null;
  readonly outcome: RoutingFeedbackOutcome;
  readonly net_gain_bps: string | number;
  readonly observed_cost_micro_usd: string | number;
  readonly baseline_cost_micro_usd: string | number | null;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawSpeculativeBranchReceiptRow {
  readonly id: string;
  readonly company_id: string;
  readonly speculation_batch_key: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly branch_ref: string;
  readonly envelope_id: string;
  readonly reservation_id: string | null;
  readonly reserved_micro_usd: string | number;
  readonly actual_cost_micro_usd: string | number;
  readonly usage_entry_id: string | null;
  readonly artifact_ref: string | null;
  readonly output_sha256: string | null;
  readonly status: 'RESERVED' | 'EXECUTED' | 'SETTLED' | 'FAILED' | 'RELEASED' | 'UNKNOWN';
  readonly recorded_at: Date | string;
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

const ROUTING_FEEDBACK_OBSERVATION_COLUMNS = `
  id, company_id, policy_id, profile_key, domain, provider_account_id, provider_version_tag,
  step_result_id, experiment_outcome_id, outcome, net_gain_bps, observed_cost_micro_usd,
  baseline_cost_micro_usd, recorded_by_principal_id, recorded_at
`;

const SPECULATIVE_BRANCH_RECEIPT_COLUMNS = `
  id, company_id, speculation_batch_key, task_id, step_id, branch_ref, envelope_id,
  reservation_id, reserved_micro_usd, actual_cost_micro_usd, usage_entry_id,
  artifact_ref, output_sha256, status, recorded_at, updated_at
`;

const WEIGHT_POLICY_COLUMNS = `
  id, company_id, scope, mode, frozen, bounds_json, fixed_weights_json, active_weights_json,
  baseline_cost_micro_usd, exploration_cap_micro_usd, exploration_spent_micro_usd, cooldown_seconds, min_sample_size,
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

function assertPositiveMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  const valid = assertMicroUsdBigInt(value, field);
  if (valid <= 0n) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be strictly positive (> 0)`, {
      field,
      value: valid.toString(),
    });
  }
  return valid;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function normalizeMetaText(record: Record<string, unknown>, key: string): string | null {
  const raw = record[key];
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeServerNetGainBps(
  outcome: RoutingFeedbackOutcome,
  baselineCostMicroUsd: bigint,
  observedCostMicroUsd: bigint,
): number {
  if (baselineCostMicroUsd <= 0n) {
    throw new OpcError('VALIDATION_ERROR', 'baselineCostMicroUsd must be strictly positive (> 0)');
  }
  const rawGain = ((baselineCostMicroUsd - observedCostMicroUsd) * 10_000n) / baselineCostMicroUsd;
  const clampedBig = rawGain > 10_000n ? 10_000n : rawGain < -10_000n ? -10_000n : rawGain;
  const clamped = Number(clampedBig);
  return outcome === 'PASS' ? clamped : Math.min(-100, clamped);
}

function computeDefaultBranchCostMicroUsd(durationMs: number): MicroUsd {
  const positiveDurationMs = BigInt(Math.max(1, Math.trunc(durationMs)));
  return nonNegativeMicroUsd(100n + positiveDurationMs * 10n);
}

function isUncertainSandboxError(error: unknown): boolean {
  if (error instanceof OpcError && error.code === 'UNKNOWN_EXTERNAL_EFFECT') {
    return true;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (
      code === 'ETIMEDOUT' ||
      code === 'ESOCKETTIMEDOUT' ||
      code === 'ECONNRESET' ||
      code === 'EPIPE' ||
      code === 'ECONNABORTED' ||
      code === 'UNKNOWN_EXTERNAL_EFFECT'
    ) {
      return true;
    }
  }
  if (error instanceof Error) {
    if (
      error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      /\b(unknown|timeout|timed out|aborted|uncertain)\b/i.test(error.message)
    ) {
      return true;
    }
  }
  return false;
}

function parseBranchOutputEvaluation(raw: unknown): {
  readonly verdict: RoutingFeedbackOutcome;
  readonly passed: boolean;
  readonly qualityScoreBps?: number | undefined;
} {
  if (typeof raw === 'string') {
    const verdict = assertValidEnum<RoutingFeedbackOutcome>(
      raw,
      ROUTING_FEEDBACK_OUTCOME_SET,
      'branchOutputEvaluator',
    );
    return {
      verdict,
      passed: verdict === 'PASS',
    };
  }
  if (isPlainRecord(raw)) {
    const passed = assertBooleanField(raw['passed'], 'branchOutputEvaluator.passed');
    const qualityScoreBps =
      raw['qualityScoreBps'] !== undefined
        ? assertBoundedInt(
            raw['qualityScoreBps'],
            'branchOutputEvaluator.qualityScoreBps',
            0,
            FULL_BPS,
          )
        : undefined;
    return {
      verdict: passed ? 'PASS' : 'FAIL',
      passed,
      ...(qualityScoreBps !== undefined ? { qualityScoreBps } : {}),
    };
  }
  throw new OpcError(
    'VALIDATION_ERROR',
    'branchOutputEvaluator must return { passed: boolean } or PASS/FAIL/UNKNOWN',
  );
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
    baselineCostMicroUsd:
      record.baselineCostMicroUsd !== null && record.baselineCostMicroUsd !== undefined
        ? microUsd(reviveBigIntField(record.baselineCostMicroUsd, 'baselineCostMicroUsd'))
        : null,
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

function reviveRoutingFeedbackObservationView(
  view: RoutingFeedbackObservationView,
): RoutingFeedbackObservationView {
  return {
    ...view,
    observedCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(view.observedCostMicroUsd, 'observedCostMicroUsd'),
    ),
    baselineCostMicroUsd:
      view.baselineCostMicroUsd !== null && view.baselineCostMicroUsd !== undefined
        ? nonNegativeMicroUsd(reviveBigIntField(view.baselineCostMicroUsd, 'baselineCostMicroUsd'))
        : null,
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
  | 'opc.provider_account'
  | 'opc.step_result'
  | 'opc.experiment_outcome'
  | 'opc.envelope'
  | 'opc.principal'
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

function hasCrossTenantNestedContext(
  overrides: PartialAuthContextOverrides,
  targetCompanyId: CompanyId,
): boolean {
  const nested = overrides.resource?.nestedCompanyIds;
  if (nested === undefined) {
    return false;
  }
  return nested.some((cid) => cid !== targetCompanyId);
}

function assertNoForbiddenOverrideFields(rawInput: unknown, forbiddenKeys: readonly string[]): void {
  if (!isPlainRecord(rawInput)) {
    return;
  }
  for (const key of forbiddenKeys) {
    if (Object.hasOwn(rawInput, key) && rawInput[key] !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Caller-supplied '${key}' is forbidden; field is authoritatively derived from PostgreSQL`,
        { field: key },
      );
    }
  }
}

function assertSafeRelativeSandboxPath(rawPath: unknown, fieldName: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be a non-empty relative path`, {
      field: fieldName,
    });
  }
  if (rawPath.includes('\0') || rawPath.includes('\\') || rawPath.includes(':')) {
    throw new OpcError('VALIDATION_ERROR', `Invalid characters in ${fieldName}`, {
      field: fieldName,
    });
  }
  if (rawPath.startsWith('/')) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be a relative path`, {
      field: fieldName,
    });
  }
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      FORBIDDEN_SANDBOX_PATH_SEGMENTS.has(segment) ||
      /[. ]$/.test(segment) ||
      !SAFE_SANDBOX_PATH_SEGMENT_PATTERN.test(segment)
    ) {
      throw new OpcError('VALIDATION_ERROR', `Unsafe path segment in ${fieldName}`, {
        field: fieldName,
        segment,
      });
    }
    const dotIdx = segment.indexOf('.');
    const baseName = dotIdx === -1 ? segment : segment.slice(0, dotIdx);
    if (WINDOWS_RESERVED_DEVICE_NAMES.test(baseName)) {
      throw new OpcError('VALIDATION_ERROR', `Reserved device name in ${fieldName}`, {
        field: fieldName,
        segment,
      });
    }
  }
  return rawPath;
}

function sha256BytesHex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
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
    if (deniedAuditEntry !== null && !wasDeniedAuditRecorded(error)) {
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
    baselineCostMicroUsd:
      row.baseline_cost_micro_usd !== null
        ? nonNegativeMicroUsd(
            parseBigIntColumn(
              row.baseline_cost_micro_usd,
              'routing_weight_policy.baseline_cost_micro_usd',
            ),
          )
        : null,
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

function mapRoutingFeedbackObservationRow(
  row: RawRoutingFeedbackObservationRow,
): RoutingFeedbackObservationView {
  return {
    observationId: row.id,
    companyId: companyId(row.company_id),
    policyId: weightPolicyId(row.policy_id),
    profileKey: row.profile_key,
    domain: row.domain,
    providerAccountId: row.provider_account_id,
    providerVersionTag: row.provider_version_tag,
    stepResultId: row.step_result_id,
    experimentOutcomeId: row.experiment_outcome_id,
    outcome: assertValidEnum<RoutingFeedbackOutcome>(
      row.outcome,
      ROUTING_FEEDBACK_OUTCOME_SET,
      'routing_feedback_observation.outcome',
    ),
    netGainBps: parseSafeIntColumn(row.net_gain_bps, 'routing_feedback_observation.net_gain_bps'),
    observedCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.observed_cost_micro_usd,
        'routing_feedback_observation.observed_cost_micro_usd',
      ),
    ),
    baselineCostMicroUsd:
      row.baseline_cost_micro_usd !== null
        ? nonNegativeMicroUsd(
            parseBigIntColumn(
              row.baseline_cost_micro_usd,
              'routing_feedback_observation.baseline_cost_micro_usd',
            ),
          )
        : null,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'routing_feedback_observation.recorded_at')
      .iso,
  };
}

function mapSpeculativeRunRow(row: RawSpeculativeRunRow): SpeculativeExecutionRunRecord {
  const rawBranches = Array.isArray(row.branches_json) ? row.branches_json : [];
  let speculationBatchKey: string | undefined;
  let winningStepResultId: string | null | undefined;
  const usageEntryIds: string[] = [];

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

    const reservationIdVal =
      typeof entry['reservationId'] === 'string' && entry['reservationId'].trim().length > 0
        ? entry['reservationId']
        : undefined;
    const usageEntryIdVal =
      typeof entry['usageEntryId'] === 'string' && entry['usageEntryId'].trim().length > 0
        ? entry['usageEntryId']
        : undefined;
    const artifactRefVal =
      typeof entry['artifactRef'] === 'string' && entry['artifactRef'].trim().length > 0
        ? entry['artifactRef']
        : undefined;
    const outputSha256Val =
      typeof entry['outputSha256'] === 'string' && SHA256_HEX_PATTERN.test(entry['outputSha256'])
        ? entry['outputSha256']
        : undefined;

    if (
      speculationBatchKey === undefined &&
      typeof entry['speculationBatchKey'] === 'string' &&
      entry['speculationBatchKey'].trim().length > 0
    ) {
      speculationBatchKey = entry['speculationBatchKey'];
    }
    if (
      typeof entry['winningStepResultId'] === 'string' &&
      entry['winningStepResultId'].trim().length > 0
    ) {
      winningStepResultId = entry['winningStepResultId'];
    } else if (winningStepResultId === undefined && entry['winningStepResultId'] === null) {
      winningStepResultId = null;
    }
    if (usageEntryIdVal !== undefined) {
      usageEntryIds.push(usageEntryIdVal);
    }

    return {
      branchRef,
      costMicroUsd,
      verifiedPassed,
      qualityScoreBps,
      attemptedExternalSideEffect,
      ...(reservationIdVal !== undefined ? { reservationId: reservationIdVal } : {}),
      ...(usageEntryIdVal !== undefined ? { usageEntryId: usageEntryIdVal } : {}),
      ...(artifactRefVal !== undefined ? { artifactRef: artifactRefVal } : {}),
      ...(outputSha256Val !== undefined ? { outputSha256: outputSha256Val } : {}),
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
    ...(speculationBatchKey !== undefined ? { speculationBatchKey } : {}),
    ...(winningStepResultId !== undefined
      ? { winningStepResultId }
      : row.winner_branch_ref === null
        ? { winningStepResultId: null }
        : {}),
    ...(usageEntryIds.length > 0 ? { usageEntryIds } : {}),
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
  const baselineCostMicroUsd =
    input.baselineCostMicroUsd === undefined || input.baselineCostMicroUsd === null
      ? null
      : assertPositiveMicroUsdBigInt(input.baselineCostMicroUsd, 'baselineCostMicroUsd');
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
    ...(baselineCostMicroUsd !== null
      ? { baselineCostMicroUsd: baselineCostMicroUsd.toString() }
      : {}),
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
      ...(baselineCostMicroUsd !== null
        ? { baselineCostMicroUsd: baselineCostMicroUsd.toString() }
        : {}),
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
             baseline_cost_micro_usd, exploration_cap_micro_usd, exploration_spent_micro_usd, cooldown_seconds, min_sample_size,
             hysteresis_min_gain_bps, quality_floor_bps, approval_ref, policy_digest, last_calibrated_at,
             approved_by_principal_id, version, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, false, $5::jsonb, $6::jsonb, $6::jsonb,
             $16, $7, 0, $8, $9,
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
            baselineCostMicroUsd !== null ? baselineCostMicroUsd.toString() : null,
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
               baseline_cost_micro_usd = $16,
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
            baselineCostMicroUsd !== null ? baselineCostMicroUsd.toString() : null,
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

async function loadStepResultWithVerifier(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetStepResultId: string,
  options: {
    readonly requireVerifiedPass: boolean;
    readonly errorTargetId: string;
    readonly actorPrincipalId: PrincipalId;
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<{
  readonly id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly producer_principal_id: string;
  readonly verifier_principal_id: string | null;
  readonly verdict: 'PENDING' | 'PASS' | 'RETRY' | 'FAIL';
}> {
  const srRes = await client.query<{
    readonly id: string;
    readonly step_id: string;
    readonly run_id: string;
    readonly producer_principal_id: string;
    readonly verifier_principal_id: string | null;
    readonly verdict: 'PENDING' | 'PASS' | 'RETRY' | 'FAIL';
    readonly verifier_kind: 'human' | 'agent' | 'service' | null;
  }>(
    `SELECT sr.id, sr.step_id, sr.run_id, sr.producer_principal_id, sr.verifier_principal_id,
            sr.verdict, p.kind AS verifier_kind
     FROM opc.step_result sr
     JOIN opc.run r
       ON r.company_id = sr.company_id
      AND r.id = sr.run_id
     LEFT JOIN opc.principal p
       ON p.company_id = sr.company_id
      AND p.id = sr.verifier_principal_id
     WHERE sr.company_id = $1 AND sr.id = $2`,
    [targetCompanyId, targetStepResultId],
  );
  const srRow = srRes.rows[0];
  if (srRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step result not found or access denied');
  }

  if (options.requireVerifiedPass && srRow.verdict !== 'PASS') {
    const reason = 'Baseline stepResultId must be a verified PASS step_result';
    options.setDeniedAudit({
      companyId: targetCompanyId,
      principalId: options.actorPrincipalId,
      operation: 'PublishCapability',
      targetType: 'routing_feedback_observation',
      targetId: options.errorTargetId,
      reason,
      metadata: { baselineStepResultId: targetStepResultId, verdict: srRow.verdict },
    });
    throw new OpcError('FORBIDDEN', reason, {
      baselineStepResultId: targetStepResultId,
      verdict: srRow.verdict,
    });
  }

  if (
    srRow.verdict === 'PASS' &&
    (srRow.verifier_principal_id === null ||
      srRow.verifier_principal_id === srRow.producer_principal_id ||
      srRow.verifier_kind === 'agent' ||
      srRow.verifier_kind === null)
  ) {
    const reason = 'Verified PASS step_result requires a distinct non-agent verifier_principal_id';
    options.setDeniedAudit({
      companyId: targetCompanyId,
      principalId: options.actorPrincipalId,
      operation: 'PublishCapability',
      targetType: 'routing_feedback_observation',
      targetId: options.errorTargetId,
      reason,
      metadata: {
        stepResultId: targetStepResultId,
        verifierPrincipalId: srRow.verifier_principal_id,
        verifierKind: srRow.verifier_kind,
      },
    });
    throw new OpcError('FORBIDDEN', reason, { stepResultId: targetStepResultId });
  }

  return srRow;
}

async function loadRunScopedUsageEntries(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetStepId: string,
  targetRunId: string,
): Promise<
  readonly {
    readonly id: string;
    readonly providerAccount: string;
    readonly amount: bigint;
    readonly meta: Record<string, unknown>;
  }[]
> {
  const usageRes = await client.query<{
    readonly id: string;
    readonly provider_account: string;
    readonly amount: string | number;
    readonly metadata_json: unknown;
  }>(
    `SELECT id, provider_account, amount, metadata_json
     FROM opc.usage_entry
     WHERE company_id = $1 AND step_id = $2
     ORDER BY created_at ASC, id ASC`,
    [targetCompanyId, targetStepId],
  );

  const out: {
    readonly id: string;
    readonly providerAccount: string;
    readonly amount: bigint;
    readonly meta: Record<string, unknown>;
  }[] = [];

  for (const row of usageRes.rows) {
    const meta = parseJsonRecord(row.metadata_json);
    const metaRunId = normalizeMetaText(meta, 'runId') ?? normalizeMetaText(meta, 'run_id');
    if (metaRunId !== null && metaRunId !== targetRunId) {
      continue;
    }
    out.push({
      id: row.id,
      providerAccount: row.provider_account.trim(),
      amount: parseBigIntColumn(row.amount, 'usage_entry.amount'),
      meta,
    });
  }
  return out;
}

/**
 * Records an authoritative routing feedback observation (`PublishCapability`, `human | service` ONLY)
 * bound strictly to an existing verified/executed PostgreSQL `opc.step_result` XOR provenanced
 * `opc.experiment_outcome`, deriving `outcome`, `observedCostMicroUsd`, `baselineCostMicroUsd`,
 * `netGainBps`, and execution-time `providerVersionTag` exclusively from authoritative database rows (`B3 F-004`).
 */
export async function recordRoutingFeedbackObservation(
  bus: CommandBus,
  input: RecordRoutingFeedbackObservationInput,
): Promise<CommandExecutionResult<RoutingFeedbackObservationView>> {
  assertNoForbiddenOverrideFields(input, [
    'netGainBps',
    'baselineCostMicroUsd',
    'providerVersionTag',
    'outcome',
    'observedCostMicroUsd',
  ]);
  const targetPolicyId = weightPolicyId(input.policyId);
  const profileKey = assertNonEmptyText(input.profileKey, 'profileKey');
  const domain = assertNonEmptyText(input.domain, 'domain');
  const targetProviderAccountId = assertUuidString(input.providerAccountId, 'providerAccountId');

  const hasStepResultId = input.stepResultId !== undefined;
  const hasExperimentOutcomeId = input.experimentOutcomeId !== undefined;
  if (hasStepResultId === hasExperimentOutcomeId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Exactly one of stepResultId or experimentOutcomeId must be provided',
      {
        hasStepResultId,
        hasExperimentOutcomeId,
      },
    );
  }

  const targetStepResultId =
    input.stepResultId !== undefined ? assertUuidString(input.stepResultId, 'stepResultId') : null;
  const targetBaselineStepResultId =
    input.baselineStepResultId !== undefined
      ? assertUuidString(input.baselineStepResultId, 'baselineStepResultId')
      : null;
  const targetExperimentOutcomeId =
    input.experimentOutcomeId !== undefined
      ? assertUuidString(input.experimentOutcomeId, 'experimentOutcomeId')
      : null;

  if (targetBaselineStepResultId !== null) {
    if (targetExperimentOutcomeId !== null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'baselineStepResultId cannot be combined with experimentOutcomeId',
      );
    }
    if (targetBaselineStepResultId === targetStepResultId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'baselineStepResultId must differ from stepResultId',
      );
    }
  }

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RoutingFeedbackObservationView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'record_routing_feedback_observation',
          policyId: targetPolicyId,
          profileKey,
          domain,
          providerAccountId: targetProviderAccountId,
          stepResultId: targetStepResultId,
          ...(targetBaselineStepResultId !== null
            ? { baselineStepResultId: targetBaselineStepResultId }
            : {}),
          experimentOutcomeId: targetExperimentOutcomeId,
        },
        resolveAuthContext: async (tx) => {
          const authOverrides = await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.routing_weight_policy', id: targetPolicyId },
            { table: 'opc.provider_account', id: targetProviderAccountId },
            { table: 'opc.step_result', id: targetStepResultId },
            { table: 'opc.step_result', id: targetBaselineStepResultId },
            { table: 'opc.experiment_outcome', id: targetExperimentOutcomeId },
          ]);
          if (tx.actor.kind === 'agent' && !hasCrossTenantNestedContext(authOverrides, tx.companyId)) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'routing_feedback_observation',
              targetId: targetPolicyId,
              reason: 'Agent principals are forbidden from recording routing feedback observations',
              metadata: {
                policyId: targetPolicyId,
                profileKey,
                domain,
                providerAccountId: targetProviderAccountId,
                stepResultId: targetStepResultId,
                baselineStepResultId: targetBaselineStepResultId,
                experimentOutcomeId: targetExperimentOutcomeId,
              },
            });
          }
          return authOverrides;
        },
        handler: async (tx) => {
          const policyRes = await tx.client.query<RawRoutingWeightPolicyRow>(
            `SELECT ${WEIGHT_POLICY_COLUMNS}
             FROM opc.routing_weight_policy
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [tx.companyId, targetPolicyId],
          );
          const policyRow = policyRes.rows[0];
          if (policyRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Routing weight policy not found or access denied',
            );
          }

          const policy = mapRoutingWeightPolicyRow(policyRow);
          if (!Object.hasOwn(policy.fixedWeights, profileKey)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `profileKey '${profileKey}' does not exist in policy fixedWeights`,
              { policyId: targetPolicyId, profileKey },
            );
          }

          const providerRes = await tx.client.query<{
            readonly id: string;
            readonly provider_name: string;
            readonly account_fingerprint: string;
            readonly status: string;
            readonly provider_version_tag: string;
          }>(
            `SELECT id, provider_name, account_fingerprint, status, provider_version_tag
             FROM opc.provider_account
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetProviderAccountId],
          );
          const providerRow = providerRes.rows[0];
          if (providerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Provider account not found or access denied',
            );
          }
          assertNonEmptyText(
            providerRow.provider_version_tag,
            'provider_account.provider_version_tag',
          );

          const sameNameRes = await tx.client.query<{ readonly cnt: string | number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM opc.provider_account
             WHERE company_id = $1 AND provider_name = $2`,
            [tx.companyId, providerRow.provider_name],
          );
          const sameProviderNameCount = parseSafeIntColumn(
            sameNameRes.rows[0]?.cnt ?? 0,
            'provider_account.count',
          );

          const matchesTargetProviderAccount = (
            ueProviderAccount: string,
            meta: Record<string, unknown>,
          ): boolean => {
            const metaAcctId = normalizeMetaText(meta, 'providerAccountId');
            if (metaAcctId !== null && metaAcctId !== providerRow.id) {
              return false;
            }
            if (
              ueProviderAccount === providerRow.id ||
              ueProviderAccount.toLowerCase() === providerRow.id.toLowerCase() ||
              ueProviderAccount === providerRow.account_fingerprint
            ) {
              return true;
            }
            if (
              ueProviderAccount === providerRow.provider_name &&
              (sameProviderNameCount === 1 || metaAcctId === providerRow.id)
            ) {
              return true;
            }
            return false;
          };

          let derivedOutcome: RoutingFeedbackOutcome;
          let observedCostMicroUsd: MicroUsd;
          let resolvedBaselineCostMicroUsd: MicroUsd;
          let executionProviderVersionTag: string;

          if (targetStepResultId !== null) {
            const srRow = await loadStepResultWithVerifier(
              tx.client,
              tx.companyId,
              targetStepResultId,
              {
                requireVerifiedPass: false,
                errorTargetId: targetStepResultId,
                actorPrincipalId: tx.actor.principalId,
                setDeniedAudit,
              },
            );
            derivedOutcome =
              srRow.verdict === 'PASS'
                ? 'PASS'
                : srRow.verdict === 'FAIL' || srRow.verdict === 'RETRY'
                  ? 'FAIL'
                  : 'UNKNOWN';

            const runScopedEntries = await loadRunScopedUsageEntries(
              tx.client,
              tx.companyId,
              srRow.step_id,
              srRow.run_id,
            );
            if (runScopedEntries.length === 0) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Step result requires at least one settled opc.usage_entry row proving execution attribution',
                { stepResultId: targetStepResultId, runId: srRow.run_id, stepId: srRow.step_id },
              );
            }

            const matchedEntries = runScopedEntries.filter(
              (entry) =>
                matchesTargetProviderAccount(entry.providerAccount, entry.meta) &&
                normalizeMetaText(entry.meta, 'profileKey') === profileKey &&
                normalizeMetaText(entry.meta, 'domain') === domain,
            );
            if (matchedEntries.length === 0) {
              const missingRouteMeta = runScopedEntries.some(
                (entry) =>
                  normalizeMetaText(entry.meta, 'profileKey') === null ||
                  normalizeMetaText(entry.meta, 'domain') === null,
              );
              if (missingRouteMeta) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'Settled opc.usage_entry lacks required attribution metadata (profileKey, domain, providerVersionTag)',
                  { stepResultId: targetStepResultId, profileKey, domain },
                );
              }
              const reason =
                'Settled opc.usage_entry attribution does not match target providerAccountId, profileKey, and domain';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'routing_feedback_observation',
                targetId: targetStepResultId,
                reason,
                metadata: {
                  stepResultId: targetStepResultId,
                  providerAccountId: targetProviderAccountId,
                  profileKey,
                  domain,
                },
              });
              throw new OpcError('FORBIDDEN', reason, {
                stepResultId: targetStepResultId,
                providerAccountId: targetProviderAccountId,
                profileKey,
                domain,
              });
            }

            const versionTags = new Set<string>();
            let rawStepCost = 0n;
            for (const entry of matchedEntries) {
              const tag = normalizeMetaText(entry.meta, 'providerVersionTag');
              if (tag === null) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'Attributable settled opc.usage_entry lacks execution-time metadata_json.providerVersionTag',
                  { stepResultId: targetStepResultId, usageEntryId: entry.id },
                );
              }
              versionTags.add(tag);
              rawStepCost += entry.amount;
            }
            if (versionTags.size !== 1) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Attributable settled opc.usage_entry rows contain conflicting execution-time providerVersionTag values',
                { stepResultId: targetStepResultId, versionTags: [...versionTags] },
              );
            }
            if (rawStepCost < 0n) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Attributable settled opc.usage_entry net cost cannot be negative',
                { stepResultId: targetStepResultId, totalMicroUsd: rawStepCost.toString() },
              );
            }
            executionProviderVersionTag = [...versionTags][0]!;
            observedCostMicroUsd = nonNegativeMicroUsd(rawStepCost);

            if (policy.baselineCostMicroUsd !== null) {
              if (targetBaselineStepResultId !== null) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'Cannot supply baselineStepResultId when policy defines a frozen baselineCostMicroUsd',
                  {
                    policyId: targetPolicyId,
                    policyBaselineCostMicroUsd: policy.baselineCostMicroUsd.toString(),
                    baselineStepResultId: targetBaselineStepResultId,
                  },
                );
              }
              resolvedBaselineCostMicroUsd = policy.baselineCostMicroUsd;
            } else if (targetBaselineStepResultId !== null) {
              const baseSrRow = await loadStepResultWithVerifier(
                tx.client,
                tx.companyId,
                targetBaselineStepResultId,
                {
                  requireVerifiedPass: true,
                  errorTargetId: targetBaselineStepResultId,
                  actorPrincipalId: tx.actor.principalId,
                  setDeniedAudit,
                },
              );
              const baseUsageEntries = await loadRunScopedUsageEntries(
                tx.client,
                tx.companyId,
                baseSrRow.step_id,
                baseSrRow.run_id,
              );
              const matchingBaseEntries = baseUsageEntries.filter(
                (entry) => normalizeMetaText(entry.meta, 'domain') === domain,
              );
              let baseSum = 0n;
              for (const entry of matchingBaseEntries) {
                baseSum += entry.amount;
              }
              if (matchingBaseEntries.length === 0 || baseSum <= 0n) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'Verified baselineStepResultId lacks positive settled opc.usage_entry cost in target domain',
                  {
                    baselineStepResultId: targetBaselineStepResultId,
                    domain,
                    baselineCostMicroUsd: baseSum.toString(),
                  },
                );
              }
              resolvedBaselineCostMicroUsd = microUsd(baseSum);
            } else {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Cannot derive server netGainBps: policy lacks frozen baselineCostMicroUsd and no baselineStepResultId was provided',
                { policyId: targetPolicyId, stepResultId: targetStepResultId },
              );
            }
          } else {
            const verifiedExpOutcomeId = targetExperimentOutcomeId!;
            const eoRes = await tx.client.query<{
              readonly id: string;
              readonly experiment_id: string;
              readonly execution_id: string | null;
              readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
              readonly eae_id: string | null;
              readonly eae_provider_account_id: string | null;
              readonly eae_provider_version_tag: string | null;
              readonly eae_profile_key: string | null;
              readonly eae_domain: string | null;
              readonly eae_total_cost_micro_usd: string | null;
            }>(
              `SELECT
                 eo.id,
                 eo.experiment_id,
                 eo.execution_id,
                 eo.verdict,
                 eae.id AS eae_id,
                 eae.provider_account_id AS eae_provider_account_id,
                 eae.provider_version_tag AS eae_provider_version_tag,
                 eae.profile_key AS eae_profile_key,
                 eae.domain AS eae_domain,
                 (
                   eae.direct_inference_micro_usd
                   + eae.embedding_micro_usd
                   + eae.tool_sandbox_micro_usd
                   + eae.retry_failure_micro_usd
                   + eae.verification_micro_usd
                 )::text AS eae_total_cost_micro_usd
               FROM opc.experiment_outcome eo
               JOIN opc.experiment_variant ev
                 ON ev.company_id = eo.company_id
                AND ev.id = eo.variant_id
                AND ev.experiment_id = eo.experiment_id
               LEFT JOIN opc.experiment_arm_execution eae
                 ON eae.company_id = eo.company_id
                AND eae.id = eo.execution_id
               WHERE eo.company_id = $1 AND eo.id = $2`,
              [tx.companyId, verifiedExpOutcomeId],
            );
            const eoRow = eoRes.rows[0];
            if (eoRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Experiment outcome not found or access denied',
              );
            }
            if (eoRow.execution_id === null || eoRow.eae_id === null) {
              const reason =
                'Experiment outcome must have non-null execution_id provenance to record routing feedback';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'routing_feedback_observation',
                targetId: verifiedExpOutcomeId,
                reason,
                metadata: { experimentOutcomeId: verifiedExpOutcomeId },
              });
              throw new OpcError('FORBIDDEN', reason, {
                experimentOutcomeId: verifiedExpOutcomeId,
              });
            }

            if (
              eoRow.eae_provider_account_id === null ||
              eoRow.eae_profile_key === null ||
              eoRow.eae_domain === null ||
              eoRow.eae_provider_version_tag === null ||
              eoRow.eae_provider_version_tag.trim().length === 0
            ) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'experiment_arm_execution lacks required routing attribution metadata (providerAccountId, providerVersionTag, profileKey, domain)',
                {
                  experimentOutcomeId: verifiedExpOutcomeId,
                  executionId: eoRow.execution_id,
                },
              );
            }

            if (
              eoRow.eae_provider_account_id !== targetProviderAccountId ||
              eoRow.eae_profile_key !== profileKey ||
              eoRow.eae_domain !== domain
            ) {
              const reason =
                'experiment_arm_execution provenance does not match target providerAccountId, profileKey, and domain';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'routing_feedback_observation',
                targetId: verifiedExpOutcomeId,
                reason,
                metadata: {
                  experimentOutcomeId: verifiedExpOutcomeId,
                  executionId: eoRow.execution_id,
                  expected: {
                    providerAccountId: targetProviderAccountId,
                    profileKey,
                    domain,
                  },
                  actual: {
                    providerAccountId: eoRow.eae_provider_account_id,
                    profileKey: eoRow.eae_profile_key,
                    domain: eoRow.eae_domain,
                  },
                },
              });
              throw new OpcError('FORBIDDEN', reason, {
                experimentOutcomeId: verifiedExpOutcomeId,
                executionId: eoRow.execution_id,
              });
            }

            derivedOutcome = assertValidEnum<RoutingFeedbackOutcome>(
              eoRow.verdict,
              ROUTING_FEEDBACK_OUTCOME_SET,
              'experiment_outcome.verdict',
            );
            executionProviderVersionTag = eoRow.eae_provider_version_tag.trim();
            observedCostMicroUsd = nonNegativeMicroUsd(
              parseBigIntColumn(
                eoRow.eae_total_cost_micro_usd ?? 0,
                'experiment_arm_execution.total_cost_micro_usd',
              ),
            );

            const baseArmRes = await tx.client.query<{
              readonly arm_count: string | number;
              readonly total_cost_micro_usd: string;
            }>(
              `SELECT
                 COUNT(*)::int AS arm_count,
                 COALESCE(SUM(
                   eae.direct_inference_micro_usd
                   + eae.embedding_micro_usd
                   + eae.tool_sandbox_micro_usd
                   + eae.retry_failure_micro_usd
                   + eae.verification_micro_usd
                 ), 0)::text AS total_cost_micro_usd
               FROM opc.experiment_arm_execution eae
               JOIN opc.experiment_variant ev
                 ON ev.company_id = eae.company_id
                AND ev.id = eae.variant_id
                AND ev.experiment_id = eae.experiment_id
               WHERE eae.company_id = $1
                 AND eae.experiment_id = $2
                 AND ev.role = 'BASELINE'`,
              [tx.companyId, eoRow.experiment_id],
            );
            const baseArmRow = baseArmRes.rows[0]!;
            const armCount = parseSafeIntColumn(
              baseArmRow.arm_count,
              'experiment_arm_execution.baseline_count',
            );
            const totalBaseCost = parseBigIntColumn(
              baseArmRow.total_cost_micro_usd,
              'experiment_arm_execution.baseline_total_cost',
            );
            const avgBaselineCost = armCount > 0 ? totalBaseCost / BigInt(armCount) : 0n;
            if (armCount <= 0 || avgBaselineCost <= 0n) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Experiment lacks positive measured BASELINE variant arm executions for baselineCostMicroUsd',
                {
                  experimentId: eoRow.experiment_id,
                  baselineArmExecutions: armCount,
                  avgBaselineCostMicroUsd: avgBaselineCost.toString(),
                },
              );
            }
            resolvedBaselineCostMicroUsd = microUsd(avgBaselineCost);
          }

          const derivedNetGainBps = computeServerNetGainBps(
            derivedOutcome,
            resolvedBaselineCostMicroUsd,
            observedCostMicroUsd,
          );

          const observationId = randomUUID();
          let insertRes;
          try {
            insertRes = await tx.client.query<RawRoutingFeedbackObservationRow>(
              `INSERT INTO opc.routing_feedback_observation (
                 id, company_id, policy_id, profile_key, domain, provider_account_id, provider_version_tag,
                 step_result_id, experiment_outcome_id, outcome, net_gain_bps, observed_cost_micro_usd,
                 baseline_cost_micro_usd, recorded_by_principal_id, recorded_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, $9, $10, $11, $12,
                 $13, $14, $15::timestamptz
               )
               RETURNING ${ROUTING_FEEDBACK_OBSERVATION_COLUMNS}`,
              [
                observationId,
                tx.companyId,
                targetPolicyId,
                profileKey,
                domain,
                targetProviderAccountId,
                executionProviderVersionTag,
                targetStepResultId,
                targetExperimentOutcomeId,
                derivedOutcome,
                derivedNetGainBps,
                observedCostMicroUsd.toString(),
                resolvedBaselineCostMicroUsd.toString(),
                tx.actor.principalId,
                tx.nowIso,
              ],
            );
          } catch (error: unknown) {
            if (isPgUniqueViolation(error)) {
              throw new OpcError(
                'CONFLICT_CAS',
                'Duplicate routing feedback observation for this policy and source record',
                {
                  policyId: targetPolicyId,
                  stepResultId: targetStepResultId,
                  experimentOutcomeId: targetExperimentOutcomeId,
                },
              );
            }
            throw error;
          }

          const view = mapRoutingFeedbackObservationRow(insertRes.rows[0]!);
          return {
            result: view,
            receiptResult: serializeForCommandReceipt(view) as RoutingFeedbackObservationView,
            targetType: 'routing_feedback_observation',
            targetId: view.observationId,
            auditSummary: `Recorded authoritative routing feedback ${view.observationId} (${view.outcome}, providerVersion=${view.providerVersionTag}) for policy ${view.policyId}`,
            auditMetadata: {
              observationId: view.observationId,
              policyId: view.policyId,
              profileKey: view.profileKey,
              domain: view.domain,
              providerAccountId: view.providerAccountId,
              providerVersionTag: view.providerVersionTag,
              outcome: view.outcome,
              netGainBps: view.netGainBps,
              observedCostMicroUsd: view.observedCostMicroUsd.toString(),
              stepResultId: view.stepResultId,
              experimentOutcomeId: view.experimentOutcomeId,
            },
            events: [
              {
                eventType: 'ROUTING_FEEDBACK_OBSERVATION_RECORDED',
                aggregateType: 'routing_weight_policy',
                aggregateId: view.policyId,
                correlationKey: `${view.domain}:${view.profileKey}`,
                payload: {
                  observationId: view.observationId,
                  policyId: view.policyId,
                  profileKey: view.profileKey,
                  domain: view.domain,
                  providerAccountId: view.providerAccountId,
                  providerVersionTag: view.providerVersionTag,
                  outcome: view.outcome,
                  netGainBps: view.netGainBps,
                  observedCostMicroUsd: view.observedCostMicroUsd.toString(),
                  stepResultId: view.stepResultId,
                  experimentOutcomeId: view.experimentOutcomeId,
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
      result: reviveRoutingFeedbackObservationView(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists immutable authoritative routing feedback observations (`QueryAuthorizedView`).
 * Issues zero `command_receipt` writes.
 */
export async function listRoutingFeedbackObservations(
  bus: CommandBus,
  input: ListRoutingFeedbackObservationsInput,
): Promise<CommandExecutionResult<readonly RoutingFeedbackObservationView[]>> {
  const policyFilter = input.policyId !== undefined ? weightPolicyId(input.policyId) : null;
  const profileKeyFilter = normalizeOptionalNonEmptyText(input.profileKey, 'profileKey');
  const domainFilter = normalizeOptionalNonEmptyText(input.domain, 'domain');
  const providerAccountFilter =
    input.providerAccountId !== undefined
      ? assertUuidString(input.providerAccountId, 'providerAccountId')
      : null;
  const providerVersionTagFilter = normalizeOptionalNonEmptyText(
    input.providerVersionTag,
    'providerVersionTag',
  );
  const outcomeFilter =
    input.outcome !== undefined
      ? assertValidEnum<RoutingFeedbackOutcome>(
          input.outcome,
          ROUTING_FEEDBACK_OUTCOME_SET,
          'outcome',
        )
      : null;
  const limit = parseLimit(input.limit, 100, 500);

  return await bus.execute<readonly RoutingFeedbackObservationView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListRoutingFeedbackObservations',
      policyId: policyFilter,
      profileKey: profileKeyFilter,
      domain: domainFilter,
      providerAccountId: providerAccountFilter,
      providerVersionTag: providerVersionTagFilter,
      outcome: outcomeFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.routing_weight_policy', id: policyFilter },
        { table: 'opc.provider_account', id: providerAccountFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawRoutingFeedbackObservationRow>(
        `SELECT ${ROUTING_FEEDBACK_OBSERVATION_COLUMNS}
         FROM opc.routing_feedback_observation
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR policy_id = $2)
           AND ($3::text IS NULL OR profile_key = $3)
           AND ($4::text IS NULL OR domain = $4)
           AND ($5::uuid IS NULL OR provider_account_id = $5)
           AND ($6::text IS NULL OR provider_version_tag = $6)
           AND ($7::text IS NULL OR outcome = $7)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $8`,
        [
          tx.companyId,
          policyFilter,
          profileKeyFilter,
          domainFilter,
          providerAccountFilter,
          providerVersionTagFilter,
          outcomeFilter,
          limit,
        ],
      );
      const records = res.rows.map(mapRoutingFeedbackObservationRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly RoutingFeedbackObservationView[],
        targetType: 'routing_feedback_observation',
        targetId: policyFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} routing feedback observation(s)`,
      };
    },
  });
}

/**
 * Evaluates and records feedback-driven routing weight calibration (`PublishCapability`, `human | service` ONLY).
 * Aggregates sample counts and net gain STRICTLY from DB `opc.routing_feedback_observation` rows,
 * reads `providerVersionTag` authoritatively from `opc.provider_account`, compares against the latest
 * prior `opc.calibration_snapshot` to auto-detect real provider version drift (`FREEZE_ROLLBACK`), and
 * persists an immutable `opc.calibration_snapshot` (`B3 F-004`).
 */
export async function runRoutingWeightCalibration(
  bus: CommandBus,
  input: RunRoutingWeightCalibrationInput,
): Promise<CommandExecutionResult<RunRoutingWeightCalibrationResult>> {
  assertNoForbiddenOverrideFields(input, ['explorationCostMicroUsd']);
  const targetPolicyId = weightPolicyId(input.policyId);
  const profileKey = assertNonEmptyText(input.profileKey, 'profileKey');
  const domain = assertNonEmptyText(input.domain, 'domain');
  const targetProviderAccountId = assertUuidString(input.providerAccountId, 'providerAccountId');
  const proposedWeightBps = assertBoundedInt(
    input.proposedWeightBps,
    'proposedWeightBps',
    0,
    FULL_BPS,
  );

  const suppliedProviderVersionTag = normalizeOptionalNonEmptyText(
    input.providerVersionTag,
    'providerVersionTag',
  );
  const suppliedSampleSize =
    input.sampleSize !== undefined
      ? assertNonNegativePgInt32(input.sampleSize, 'sampleSize')
      : undefined;
  const suppliedObservedPasses =
    input.observedPasses !== undefined
      ? assertNonNegativePgInt32(input.observedPasses, 'observedPasses')
      : undefined;
  const suppliedUnknownCount =
    input.unknownCount !== undefined
      ? assertNonNegativePgInt32(input.unknownCount, 'unknownCount')
      : undefined;
  if (
    suppliedSampleSize !== undefined &&
    suppliedUnknownCount !== undefined &&
    suppliedObservedPasses !== undefined &&
    (suppliedUnknownCount > suppliedSampleSize ||
      suppliedObservedPasses > suppliedSampleSize - suppliedUnknownCount)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount are required',
      {
        sampleSize: suppliedSampleSize,
        observedPasses: suppliedObservedPasses,
        unknownCount: suppliedUnknownCount,
      },
    );
  }
  const suppliedCandidateNetGainBps =
    input.candidateNetGainBps !== undefined
      ? assertBoundedInt(input.candidateNetGainBps, 'candidateNetGainBps', PG_INT4_MIN, PG_INT4_MAX)
      : undefined;
  const callerVersionDriftDetected =
    input.versionDriftDetected !== undefined
      ? assertBooleanField(input.versionDriftDetected, 'versionDriftDetected')
      : false;

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RunRoutingWeightCalibrationResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'run_routing_weight_calibration',
          policyId: targetPolicyId,
          profileKey,
          domain,
          providerAccountId: targetProviderAccountId,
          providerVersionTag: suppliedProviderVersionTag,
          sampleSize: suppliedSampleSize ?? null,
          observedPasses: suppliedObservedPasses ?? null,
          unknownCount: suppliedUnknownCount ?? null,
          proposedWeightBps,
          candidateNetGainBps: suppliedCandidateNetGainBps ?? null,
          versionDriftDetected: callerVersionDriftDetected,
        },
        resolveAuthContext: async (tx) => {
          const authOverrides = await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.routing_weight_policy', id: targetPolicyId },
            { table: 'opc.provider_account', id: targetProviderAccountId },
          ]);
          if (tx.actor.kind === 'agent' && !hasCrossTenantNestedContext(authOverrides, tx.companyId)) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'routing_weight_policy',
              targetId: targetPolicyId,
              reason: 'Agent principals are forbidden from running routing weight calibration',
              metadata: {
                policyId: targetPolicyId,
                profileKey,
                domain,
                providerAccountId: targetProviderAccountId,
              },
            });
          }
          return authOverrides;
        },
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
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Routing weight policy not found or access denied',
            );
          }

          const policy = mapRoutingWeightPolicyRow(policyRow);
          if (!Object.hasOwn(policy.fixedWeights, profileKey)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `profileKey '${profileKey}' does not exist in policy fixedWeights`,
              { policyId: targetPolicyId, profileKey },
            );
          }

          const providerRes = await tx.client.query<{
            readonly id: string;
            readonly provider_version_tag: string;
          }>(
            `SELECT id, provider_version_tag
             FROM opc.provider_account
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetProviderAccountId],
          );
          const providerRow = providerRes.rows[0];
          if (providerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Provider account not found or access denied',
            );
          }
          const currentAuthoritativeProviderVersionTag = assertNonEmptyText(
            providerRow.provider_version_tag,
            'provider_account.provider_version_tag',
          );
          if (
            suppliedProviderVersionTag !== null &&
            suppliedProviderVersionTag !== currentAuthoritativeProviderVersionTag
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Caller providerVersionTag '${suppliedProviderVersionTag}' disagrees with authoritative provider_account.provider_version_tag '${currentAuthoritativeProviderVersionTag}'`,
              {
                suppliedProviderVersionTag,
                authoritativeProviderVersionTag: currentAuthoritativeProviderVersionTag,
              },
            );
          }

          const priorSnapRes = await tx.client.query<{ readonly provider_version_tag: string }>(
            `SELECT provider_version_tag
             FROM opc.calibration_snapshot
             WHERE company_id = $1
               AND policy_id = $2
               AND profile_key = $3
               AND domain = $4
             ORDER BY recorded_at DESC, id DESC
             LIMIT 1`,
            [tx.companyId, targetPolicyId, profileKey, domain],
          );
          const priorSnapRow = priorSnapRes.rows[0];

          const aggRes = await tx.client.query<{
            readonly sample_size: string | number;
            readonly observed_passes: string | number;
            readonly unknown_count: string | number;
            readonly sum_net_gain_bps: string;
            readonly sum_observed_cost_micro_usd: string;
            readonly version_tags: readonly string[];
          }>(
            `SELECT
               COUNT(*)::int AS sample_size,
               COUNT(*) FILTER (WHERE outcome = 'PASS')::int AS observed_passes,
               COUNT(*) FILTER (WHERE outcome = 'UNKNOWN')::int AS unknown_count,
               COALESCE(SUM(net_gain_bps::bigint), 0)::text AS sum_net_gain_bps,
               COALESCE(SUM(observed_cost_micro_usd), 0)::text AS sum_observed_cost_micro_usd,
               COALESCE(
                 ARRAY_AGG(DISTINCT provider_version_tag ORDER BY provider_version_tag)
                   FILTER (WHERE provider_version_tag IS NOT NULL),
                 ARRAY[]::text[]
               ) AS version_tags
             FROM opc.routing_feedback_observation
             WHERE company_id = $1
               AND policy_id = $2
               AND profile_key = $3
               AND domain = $4
               AND provider_account_id = $5
               AND ($6::timestamptz IS NULL OR recorded_at > $6::timestamptz)`,
            [
              tx.companyId,
              targetPolicyId,
              profileKey,
              domain,
              targetProviderAccountId,
              policy.lastCalibratedAtIso,
            ],
          );
          const aggRow = aggRes.rows[0]!;
          const sampleSize = parseSafeIntColumn(
            aggRow.sample_size,
            'routing_feedback_observation.sample_size',
          );
          const observedPasses = parseSafeIntColumn(
            aggRow.observed_passes,
            'routing_feedback_observation.observed_passes',
          );
          const unknownCount = parseSafeIntColumn(
            aggRow.unknown_count,
            'routing_feedback_observation.unknown_count',
          );
          const sumNetGainBps = parseBigIntColumn(
            aggRow.sum_net_gain_bps,
            'routing_feedback_observation.sum_net_gain_bps',
          );
          const derivedExplorationCostMicroUsd = nonNegativeMicroUsd(
            parseBigIntColumn(
              aggRow.sum_observed_cost_micro_usd,
              'routing_feedback_observation.sum_observed_cost_micro_usd',
            ),
          );
          const observedVersionTags = Array.isArray(aggRow.version_tags)
            ? aggRow.version_tags.filter((tag): tag is string => typeof tag === 'string')
            : [];
          const accountVersionDrifted =
            priorSnapRow !== undefined &&
            priorSnapRow.provider_version_tag !== currentAuthoritativeProviderVersionTag;
          const observationsMixedVersions = observedVersionTags.length > 1;
          const observationsDriftedFromAccount = observedVersionTags.some(
            (tag) => tag !== currentAuthoritativeProviderVersionTag,
          );
          const observationsDriftedFromPrior =
            priorSnapRow !== undefined &&
            observedVersionTags.some((tag) => tag !== priorSnapRow.provider_version_tag);
          const dbVersionDriftDetected =
            accountVersionDrifted ||
            observationsMixedVersions ||
            observationsDriftedFromAccount ||
            observationsDriftedFromPrior;
          const effectiveVersionDriftDetected = callerVersionDriftDetected || dbVersionDriftDetected;

          const candidateNetGainBps =
            sampleSize === 0 ? 0 : Number(sumNetGainBps / BigInt(sampleSize));

          if (
            (suppliedSampleSize !== undefined && suppliedSampleSize !== sampleSize) ||
            (suppliedObservedPasses !== undefined && suppliedObservedPasses !== observedPasses) ||
            (suppliedUnknownCount !== undefined && suppliedUnknownCount !== unknownCount) ||
            (suppliedCandidateNetGainBps !== undefined &&
              suppliedCandidateNetGainBps !== candidateNetGainBps)
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Caller-supplied calibration metrics disagree with authoritative PostgreSQL routing_feedback_observation aggregates',
              {
                supplied: {
                  sampleSize: suppliedSampleSize ?? null,
                  observedPasses: suppliedObservedPasses ?? null,
                  unknownCount: suppliedUnknownCount ?? null,
                  candidateNetGainBps: suppliedCandidateNetGainBps ?? null,
                },
                authoritative: {
                  sampleSize,
                  observedPasses,
                  unknownCount,
                  candidateNetGainBps,
                },
              },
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
            policy.explorationSpentMicroUsd + derivedExplorationCostMicroUsd,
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
            versionDriftDetected: effectiveVersionDriftDetected,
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
            providerAccountId: targetProviderAccountId,
            providerVersionTag: currentAuthoritativeProviderVersionTag,
            observedVersionTags,
            derivedExplorationCostMicroUsd: derivedExplorationCostMicroUsd.toString(),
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
              currentAuthoritativeProviderVersionTag,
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
            const nextSpent =
              policy.mode === 'AUTO' ? projectedExplorationSpend : policy.explorationSpentMicroUsd;
            const updateRes = await tx.client.query<RawRoutingWeightPolicyRow>(
              `UPDATE opc.routing_weight_policy
               SET frozen = true,
                   active_weights_json = fixed_weights_json,
                   exploration_spent_micro_usd = $4,
                   last_calibrated_at = $3::timestamptz,
                   version = version + 1,
                   updated_at = $3::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${WEIGHT_POLICY_COLUMNS}`,
              [tx.companyId, targetPolicyId, tx.nowIso, nextSpent.toString()],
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
              providerAccountId: targetProviderAccountId,
              providerVersionTag: currentAuthoritativeProviderVersionTag,
              dbVersionDriftDetected,
              effectiveVersionDriftDetected,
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
                  providerAccountId: targetProviderAccountId,
                  providerVersionTag: currentAuthoritativeProviderVersionTag,
                  dbVersionDriftDetected,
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
      }),
    bus,
  );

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

function isGrantScopeAuthorizedForStrategy(
  scopeRef: string | null,
  domain: string,
  strategy: CognitiveStrategyRecord,
): boolean {
  if (scopeRef === null) {
    return true;
  }
  const cleanScope = scopeRef.trim();
  if (cleanScope.length === 0) {
    return false;
  }
  if (cleanScope === '*') {
    return true;
  }
  return (
    cleanScope === domain ||
    cleanScope === `domain:${domain}` ||
    cleanScope === `strategy:${strategy.strategyId}` ||
    cleanScope === `strategy:${strategy.name}` ||
    cleanScope === `tier:${strategy.tier}`
  );
}

/**
 * Selects the optimal cognitive strategy (`QueryAuthorizedView`) using server-side `opc.grant_record`
 * resource-level authorization (`B3 F-007`), Stage-1 hard filters (`NO_FEASIBLE_PROFILE` rather
 * than silent quality/residency degradation, `T0` deterministic non-override, and live
 * `opc.compute_pool` availability) followed by Stage-2 Pareto expected full-cost minimization in
 * exact `BigInt` micro-USD.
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

      const grantRes = await tx.client.query<{
        readonly permission: string;
        readonly scope_ref: string | null;
      }>(
        `SELECT permission, scope_ref
         FROM opc.grant_record
         WHERE company_id = $1
           AND principal_id = $2
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > $3::timestamptz)
           AND permission = ANY($4::text[])`,
        [tx.companyId, tx.actor.principalId, tx.nowIso, STRATEGY_SELECTION_GRANT_PERMISSIONS],
      );
      const activeGrants = grantRes.rows;

      const candidates: CognitiveStrategyCandidate[] = stratRes.rows.map((row) => {
        const strategy = mapCognitiveStrategyRow(row);
        const matchingPools = poolsByResidency.get(strategy.dataResidency);
        const livePoolAvailable =
          matchingPools === undefined ||
          matchingPools.length === 0 ||
          matchingPools.some((poolRow) => isComputePoolHealthyForStrategy(poolRow, tx.nowMs));

        const poolAvailable = !unavailableResidencies.has(strategy.dataResidency) && livePoolAvailable;
        const dbAuthorized = activeGrants.some((grant) =>
          isGrantScopeAuthorizedForStrategy(grant.scope_ref, domain, strategy),
        );
        const authorized =
          dbAuthorized && (authorizedIds === null || authorizedIds.has(strategy.strategyId));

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

async function persistVerifiedSpeculativeExecutionRunInTx(
  tx: LockedCommandTx,
  params: {
    readonly speculationBatchKey: string;
    readonly taskId: TaskId;
    readonly stepId: StepId;
    readonly sandboxIsolated: boolean;
    readonly externalSideEffectsBlocked: boolean;
    readonly rootBudgetCapMicroUsd: MicroUsd;
    readonly branches: readonly SpeculativeBranchRecord[];
    readonly winningStepResultId: string | null | undefined;
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<CommandHandlerOutput<SpeculativeExecutionRunRecord>> {
  const {
    speculationBatchKey,
    taskId: validTaskId,
    stepId: validStepId,
    sandboxIsolated,
    externalSideEffectsBlocked,
    rootBudgetCapMicroUsd,
    branches: normalizedBranches,
    winningStepResultId: requestedWinningStepResultId,
    setDeniedAudit,
  } = params;

  const denySpeculative = (
    code: 'FORBIDDEN' | 'BUDGET_EXCEEDED' | 'SEPARATION_OF_DUTIES_VIOLATION',
    reason: string,
    metadata: Record<string, unknown>,
  ): never => {
    setDeniedAudit({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'RouteOrgRequest',
      targetType: 'speculative_execution_run',
      targetId: validStepId,
      reason,
      metadata: {
        taskId: validTaskId,
        stepId: validStepId,
        speculationBatchKey,
        code,
        ...metadata,
      },
    });
    throw new OpcError(code, reason, {
      taskId: validTaskId,
      stepId: validStepId,
      speculationBatchKey,
      ...metadata,
    });
  };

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
    denySpeculative(denyCode, decision.reasons.join('; '), {
      reasons: decision.reasons,
      totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
      rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
    });
  }

  const dupBatchRunRes = await tx.client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.speculative_execution_run
     WHERE company_id = $1
       AND branches_json @> $2::jsonb
     LIMIT 1`,
    [tx.companyId, JSON.stringify([{ speculationBatchKey }])],
  );
  if (dupBatchRunRes.rows[0] !== undefined) {
    throw new OpcError(
      'CONFLICT_CAS',
      `Speculative execution run already recorded for speculationBatchKey '${speculationBatchKey}'`,
      { speculationBatchKey, existingRunId: dupBatchRunRes.rows[0].id },
    );
  }

  // Enforce settled sandbox receipt & immutable usage_entry provenance for EVERY branch (`B3 F-005`).
  const receiptRes = await tx.client.query<RawSpeculativeBranchReceiptRow>(
    `SELECT ${SPECULATIVE_BRANCH_RECEIPT_COLUMNS}
     FROM opc.speculative_branch_receipt
     WHERE company_id = $1 AND speculation_batch_key = $2
     ORDER BY branch_ref ASC
     FOR UPDATE`,
    [tx.companyId, speculationBatchKey],
  );
  const receiptsByRef = new Map<string, RawSpeculativeBranchReceiptRow>();
  for (const rRow of receiptRes.rows) {
    receiptsByRef.set(rRow.branch_ref, rRow);
  }

  if (receiptRes.rows.length !== normalizedBranches.length) {
    denySpeculative(
      'FORBIDDEN',
      'Speculative execution run requires one settled sandbox branch receipt per branch',
      {
        expectedBranches: normalizedBranches.length,
        foundReceipts: receiptRes.rows.length,
      },
    );
  }

  const usageEntryIds: string[] = [];
  for (const branch of normalizedBranches) {
    const rRow = receiptsByRef.get(branch.branchRef);
    if (
      rRow === undefined ||
      rRow.task_id !== validTaskId ||
      rRow.step_id !== validStepId ||
      rRow.status !== 'SETTLED' ||
      rRow.usage_entry_id === null ||
      rRow.reservation_id === null ||
      rRow.artifact_ref === null ||
      rRow.artifact_ref.trim().length === 0 ||
      rRow.output_sha256 === null ||
      !SHA256_HEX_PATTERN.test(rRow.output_sha256)
    ) {
      denySpeculative(
        'FORBIDDEN',
        `Branch '${branch.branchRef}' lacks a settled sandbox receipt with artifact and usage_entry proof`,
        {
          branchRef: branch.branchRef,
          receiptStatus: rRow?.status ?? null,
          usageEntryId: rRow?.usage_entry_id ?? null,
          artifactRef: rRow?.artifact_ref ?? null,
        },
      );
    }
    const verifiedReceipt = rRow!;
    const receiptActualCost = parseBigIntColumn(
      verifiedReceipt.actual_cost_micro_usd,
      'speculative_branch_receipt.actual_cost_micro_usd',
    );
    if (receiptActualCost !== branch.costMicroUsd) {
      denySpeculative(
        'FORBIDDEN',
        `Branch '${branch.branchRef}' costMicroUsd (${branch.costMicroUsd.toString()}) disagrees with settled receipt cost (${receiptActualCost.toString()})`,
        {
          branchRef: branch.branchRef,
          suppliedCostMicroUsd: branch.costMicroUsd.toString(),
          settledCostMicroUsd: receiptActualCost.toString(),
        },
      );
    }
    usageEntryIds.push(verifiedReceipt.usage_entry_id!);
  }

  const distinctUsageIds = [...new Set(usageEntryIds)];
  if (distinctUsageIds.length !== normalizedBranches.length) {
    denySpeculative(
      'FORBIDDEN',
      'Speculative branches must reference distinct settled opc.usage_entry rows',
      { distinctUsageCount: distinctUsageIds.length, branchCount: normalizedBranches.length },
    );
  }

  const usageRes = await tx.client.query<{
    readonly id: string;
    readonly envelope_id: string;
    readonly reservation_id: string | null;
    readonly amount: string | number;
    readonly task_id: string | null;
    readonly step_id: string | null;
  }>(
    `SELECT id, envelope_id, reservation_id, amount, task_id, step_id
     FROM opc.usage_entry
     WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [tx.companyId, distinctUsageIds],
  );
  const usageById = new Map(usageRes.rows.map((u) => [u.id, u]));

  for (const branch of normalizedBranches) {
    const rRow = receiptsByRef.get(branch.branchRef)!;
    const uRow = usageById.get(rRow.usage_entry_id!);
    if (uRow === undefined) {
      denySpeculative(
        'FORBIDDEN',
        `Settled usage_entry ${String(rRow.usage_entry_id)} not found for branch '${branch.branchRef}'`,
        { branchRef: branch.branchRef, usageEntryId: rRow.usage_entry_id },
      );
    }
    const verifiedUsage = uRow!;
    const usageAmount = parseBigIntColumn(verifiedUsage.amount, 'usage_entry.amount');
    if (
      verifiedUsage.envelope_id !== rRow.envelope_id ||
      verifiedUsage.reservation_id !== rRow.reservation_id ||
      verifiedUsage.task_id !== validTaskId ||
      verifiedUsage.step_id !== validStepId ||
      usageAmount !== branch.costMicroUsd
    ) {
      denySpeculative(
        'FORBIDDEN',
        `Authoritative usage_entry ${verifiedUsage.id} does not match speculative branch receipt '${branch.branchRef}'`,
        {
          branchRef: branch.branchRef,
          usageEntryId: verifiedUsage.id,
          usageAmount: usageAmount.toString(),
          expectedCost: branch.costMicroUsd.toString(),
        },
      );
    }
  }

  let resolvedWinningStepResultId: string | null = null;
  if (decision.winnerBranchRef === null) {
    if (requestedWinningStepResultId !== undefined && requestedWinningStepResultId !== null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'winningStepResultId cannot be specified when no branch won verification',
        { winningStepResultId: requestedWinningStepResultId },
      );
    }
  } else {
    const srQuery =
      requestedWinningStepResultId !== undefined && requestedWinningStepResultId !== null
        ? await tx.client.query<{
            readonly id: string;
            readonly producer_principal_id: string;
            readonly verifier_principal_id: string | null;
            readonly verdict: 'PENDING' | 'PASS' | 'RETRY' | 'FAIL';
            readonly output_json: unknown;
            readonly verifier_kind: string | null;
          }>(
            `SELECT sr.id, sr.producer_principal_id, sr.verifier_principal_id, sr.verdict,
                    sr.output_json, p.kind AS verifier_kind
             FROM opc.step_result sr
             LEFT JOIN opc.principal p
               ON p.company_id = sr.company_id
              AND p.id = sr.verifier_principal_id
             WHERE sr.company_id = $1
               AND sr.task_id = $2
               AND sr.step_id = $3
               AND sr.id = $4`,
            [tx.companyId, validTaskId, validStepId, requestedWinningStepResultId],
          )
        : await tx.client.query<{
            readonly id: string;
            readonly producer_principal_id: string;
            readonly verifier_principal_id: string | null;
            readonly verdict: 'PENDING' | 'PASS' | 'RETRY' | 'FAIL';
            readonly output_json: unknown;
            readonly verifier_kind: string | null;
          }>(
            `SELECT sr.id, sr.producer_principal_id, sr.verifier_principal_id, sr.verdict,
                    sr.output_json, p.kind AS verifier_kind
             FROM opc.step_result sr
             LEFT JOIN opc.principal p
               ON p.company_id = sr.company_id
              AND p.id = sr.verifier_principal_id
             WHERE sr.company_id = $1
               AND sr.task_id = $2
               AND sr.step_id = $3
               AND sr.verdict = 'PASS'
             ORDER BY sr.verified_at DESC NULLS LAST, sr.submitted_at DESC
             LIMIT 1`,
            [tx.companyId, validTaskId, validStepId],
          );

    const srRow = srQuery.rows[0];
    if (srRow === undefined || srRow.verdict !== 'PASS') {
      denySpeculative(
        'FORBIDDEN',
        'Winning speculative branch commit requires an independently verified PASS opc.step_result',
        {
          winnerBranchRef: decision.winnerBranchRef,
          requestedWinningStepResultId: requestedWinningStepResultId ?? null,
          foundVerdict: srRow?.verdict ?? null,
        },
      );
    }
    const verifiedSr = srRow!;
    if (
      verifiedSr.verifier_principal_id === null ||
      verifiedSr.verifier_principal_id === verifiedSr.producer_principal_id
    ) {
      denySpeculative(
        'SEPARATION_OF_DUTIES_VIOLATION',
        'Winning speculative step_result cannot be self-verified by producer',
        {
          stepResultId: verifiedSr.id,
          producerPrincipalId: verifiedSr.producer_principal_id,
          verifierPrincipalId: verifiedSr.verifier_principal_id,
        },
      );
    }
    if (verifiedSr.verifier_kind === 'agent' || verifiedSr.verifier_kind === null) {
      denySpeculative(
        'FORBIDDEN',
        'Winning speculative step_result must be verified by an authenticated non-agent principal',
        {
          stepResultId: verifiedSr.id,
          verifierPrincipalId: verifiedSr.verifier_principal_id,
          verifierKind: verifiedSr.verifier_kind,
        },
      );
    }

    const winnerReceipt = receiptsByRef.get(decision.winnerBranchRef)!;
    if (
      !isPlainRecord(verifiedSr.output_json) ||
      verifiedSr.output_json['speculationBatchKey'] !== speculationBatchKey ||
      verifiedSr.output_json['artifactRef'] !== winnerReceipt.artifact_ref ||
      verifiedSr.output_json['outputSha256'] !== winnerReceipt.output_sha256 ||
      (typeof verifiedSr.output_json['winnerBranchRef'] === 'string' &&
        verifiedSr.output_json['winnerBranchRef'] !== decision.winnerBranchRef)
    ) {
      denySpeculative(
        'FORBIDDEN',
        'Winning step_result output does not bind to winning speculative branch artifact and batch',
        {
          stepResultId: verifiedSr.id,
          expectedBatchKey: speculationBatchKey,
          expectedWinnerBranchRef: decision.winnerBranchRef,
          expectedArtifactRef: winnerReceipt.artifact_ref,
          expectedOutputSha256: winnerReceipt.output_sha256,
        },
      );
    }

    const reusedSrRes = await tx.client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.speculative_execution_run
       WHERE company_id = $1
         AND branches_json @> $2::jsonb
       LIMIT 1`,
      [tx.companyId, JSON.stringify([{ winningStepResultId: verifiedSr.id }])],
    );
    if (reusedSrRes.rows[0] !== undefined) {
      throw new OpcError(
        'CONFLICT_CAS',
        `step_result ${verifiedSr.id} was already bound to another speculative_execution_run`,
        { stepResultId: verifiedSr.id, existingRunId: reusedSrRes.rows[0].id },
      );
    }

    resolvedWinningStepResultId = verifiedSr.id;
  }

  const enrichedPayloadBranches = normalizedBranches.map((b) => {
    const receipt = receiptsByRef.get(b.branchRef)!;
    return {
      branchRef: b.branchRef,
      costMicroUsd: b.costMicroUsd.toString(),
      verifiedPassed: b.verifiedPassed,
      qualityScoreBps: b.qualityScoreBps,
      attemptedExternalSideEffect: b.attemptedExternalSideEffect,
      speculationBatchKey,
      reservationId: receipt.reservation_id!,
      usageEntryId: receipt.usage_entry_id!,
      artifactRef: receipt.artifact_ref!,
      outputSha256: receipt.output_sha256!,
      winningStepResultId:
        decision.winnerBranchRef === b.branchRef ? resolvedWinningStepResultId : null,
    };
  });

  const newRunId = speculativeRunId(randomUUID());
  const branchesJson = JSON.stringify(enrichedPayloadBranches);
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
      speculationBatchKey,
      winningStepResultId: resolvedWinningStepResultId,
      usageEntryIds,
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
          speculationBatchKey,
          winningStepResultId: resolvedWinningStepResultId,
          usageEntryIds,
          branchCount: record.branchCount,
          winnerBranchRef: record.winnerBranchRef,
          discardedBranchRefs: record.discardedBranchRefs,
          totalBranchesCostMicroUsd: record.totalBranchesCostMicroUsd.toString(),
          rootBudgetCapMicroUsd: record.rootBudgetCapMicroUsd.toString(),
        },
      },
    ],
  };
}

/**
 * Records an immutable speculative sandbox execution run (`RouteOrgRequest`, `SCH-009`, `B3 F-005`).
 * Requires real PostgreSQL `opc.speculative_branch_receipt` (`SETTLED`), matching immutable
 * `opc.usage_entry` ledger proofs, and an independently verified non-agent `PASS` `opc.step_result`
 * before recording a winning run (blocking fabricated submissions with `FORBIDDEN` + `DENY` audit).
 */
export async function recordSpeculativeExecutionRun(
  bus: CommandBus,
  input: RecordSpeculativeExecutionRunInput,
): Promise<CommandExecutionResult<SpeculativeExecutionRunRecord>> {
  const validTaskId = taskId(input.taskId);
  const validStepId = stepId(input.stepId);
  const speculationBatchKey = assertNonEmptyText(input.speculationBatchKey, 'speculationBatchKey');
  const sandboxIsolated = assertBooleanField(input.sandboxIsolated, 'sandboxIsolated');
  const externalSideEffectsBlocked = assertBooleanField(
    input.externalSideEffectsBlocked,
    'externalSideEffectsBlocked',
  );
  const rootBudgetCapMicroUsd = assertMicroUsdBigInt(
    input.rootBudgetCapMicroUsd,
    'rootBudgetCapMicroUsd',
  );
  const requestedWinningStepResultId =
    input.winningStepResultId !== undefined && input.winningStepResultId !== null
      ? assertUuidString(input.winningStepResultId, 'winningStepResultId')
      : input.winningStepResultId === null
        ? null
        : undefined;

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
          speculationBatchKey,
          taskId: validTaskId,
          stepId: validStepId,
          sandboxIsolated,
          externalSideEffectsBlocked,
          rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
          winningStepResultId: requestedWinningStepResultId ?? null,
          branches: payloadBranches,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
            { table: 'opc.step_result', id: requestedWinningStepResultId },
          ]),
        handler: async (tx) =>
          await persistVerifiedSpeculativeExecutionRunInTx(tx, {
            speculationBatchKey,
            taskId: validTaskId,
            stepId: validStepId,
            sandboxIsolated,
            externalSideEffectsBlocked,
            rootBudgetCapMicroUsd,
            branches: normalizedBranches,
            winningStepResultId: requestedWinningStepResultId,
            setDeniedAudit,
          }),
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
 * Orchestrates the 4-phase reserve-first speculative sandbox execution lifecycle (`B3 F-005`, `B3 F-008`):
 * - **Phase A**: Atomic pre-execution budget reservation via `@opc/kernel` (`free -> held`) and `'RESERVED'` branch receipts, resolving server-controlled settlement (`service` principal with `usage.settle`) and optional server auto-verifier (`service` principal with `step.verify`);
 * - **Phase B**: Isolated `networkMode: 'none'` sandbox execution outside DB lock with immediate pre-artifact server cost metering (`'EXECUTED'` or uncertain `'UNKNOWN'` retention), followed by immutable `LocalArtifactStore` capture and `branchOutputEvaluator`;
 * - **Phase C**: PostgreSQL-driven crash-safe idempotent `SettleUsage` settlement (`spec_settle:${speculationBatchKey}:${branchRef}`) for EVERY `'EXECUTED'` receipt, releasing ONLY unstarted `'RESERVED'` receipts and never `'UNKNOWN'`/`'EXECUTED'`;
 * - **Phase D**: Budget cap verification, `claimStep` + `submitStepOutcome` (`PENDING`), auto-`VerifyStep` ONLY when server `trustedVerifierPrincipalId` (`service`) AND `branchOutputEvaluator` are both configured, otherwise returning `winningStepResultId: null` + `pendingStepResultId` for independent human/service review.
 */
export async function executeSpeculativeBranches(
  bus: CommandBus,
  runtimeDeps: SpeculativeExecutionRuntimeDeps,
  input: ExecuteSpeculativeBranchesInput,
): Promise<CommandExecutionResult<SpeculativeExecutionRunRecord>> {
  if (
    typeof runtimeDeps !== 'object' ||
    runtimeDeps === null ||
    typeof runtimeDeps.sandboxRunner?.run !== 'function' ||
    typeof runtimeDeps.artifactStore?.writeContent !== 'function'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'executeSpeculativeBranches requires valid runtimeDeps.sandboxRunner and runtimeDeps.artifactStore',
    );
  }

  assertNoForbiddenOverrideFields(input, ['verifierPrincipalId', 'settlerPrincipalId']);

  const validTaskId = taskId(input.taskId);
  const validStepId = stepId(input.stepId);
  const validEnvelopeId = envelopeId(input.envelopeId);
  const validProducerId = principalId(input.producerPrincipalId);
  const configuredSettlerId =
    runtimeDeps.settlerPrincipalId !== undefined
      ? principalId(runtimeDeps.settlerPrincipalId)
      : undefined;
  const configuredTrustedVerifierId =
    runtimeDeps.trustedVerifierPrincipalId !== undefined
      ? principalId(runtimeDeps.trustedVerifierPrincipalId)
      : undefined;
  const hasEvaluator = runtimeDeps.branchOutputEvaluator !== undefined;
  const autoVerifyConfigured = configuredTrustedVerifierId !== undefined && hasEvaluator;

  const speculationBatchKey = assertNonEmptyText(input.speculationBatchKey, 'speculationBatchKey');
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  const rootBudgetCapMicroUsd = assertMicroUsdBigInt(
    input.rootBudgetCapMicroUsd,
    'rootBudgetCapMicroUsd',
  );

  const hasRunId = input.runId !== undefined;
  const hasLeaseId = input.leaseId !== undefined;
  const hasFencingEpoch = input.fencingEpoch !== undefined;
  if (hasRunId !== hasLeaseId || hasLeaseId !== hasFencingEpoch) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'runId, leaseId, and fencingEpoch must either all be provided or all be omitted',
    );
  }
  const suppliedRunId = input.runId !== undefined ? runId(input.runId) : undefined;
  const suppliedLeaseId = input.leaseId !== undefined ? leaseId(input.leaseId) : undefined;
  const suppliedFencingEpoch =
    input.fencingEpoch !== undefined
      ? assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch')
      : undefined;

  if (!Array.isArray(input.branches)) {
    throw new OpcError('VALIDATION_ERROR', 'branches must be an array');
  }
  if (input.branches.length < 2) {
    throw new OpcError('VALIDATION_ERROR', 'Speculative execution requires at least 2 branches', {
      branchCount: input.branches.length,
    });
  }

  interface NormalizedExecBranch {
    readonly branchRef: string;
    readonly reservedMicroUsd: MicroUsd;
    readonly command: readonly string[];
    readonly inputFiles: Readonly<Record<string, string | Uint8Array>>;
    readonly inputFilesDigest: string;
    readonly outputFilePath: string;
    readonly timeoutMs: number;
    readonly image: string | undefined;
    readonly memoryMb: number | undefined;
    readonly cpus: number | undefined;
    readonly qualityScoreBps: number | undefined;
    readonly providerAccount: string;
  }

  const seenRefs = new Set<string>();
  let totalReservedMicroUsd = 0n;
  const normalizedBranches: NormalizedExecBranch[] = input.branches.map((raw, idx) => {
    if (!isPlainRecord(raw)) {
      throw new OpcError('VALIDATION_ERROR', `branches[${idx}] must be a plain object`);
    }
    assertNoForbiddenOverrideFields(raw, ['actualCostMicroUsd']);
    const branchRef = assertNonEmptyText(raw['branchRef'] as string, `branches[${idx}].branchRef`);
    if (seenRefs.has(branchRef)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate branchRef in branches: ${branchRef}`, {
        branchRef,
      });
    }
    seenRefs.add(branchRef);

    const reservedMicroUsd = assertMicroUsdBigInt(
      raw['reservedMicroUsd'],
      `branches[${idx}].reservedMicroUsd`,
    );
    totalReservedMicroUsd += reservedMicroUsd;

    const hasCommand = raw['command'] !== undefined;
    const hasScriptSource = raw['scriptSource'] !== undefined;
    if (hasCommand === hasScriptSource) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `branches[${idx}] must provide exactly one of command or scriptSource`,
        { branchRef, hasCommand, hasScriptSource },
      );
    }

    const normalizedInputFiles: Record<string, string | Uint8Array> = {};
    if (raw['inputFiles'] !== undefined) {
      if (!isPlainRecord(raw['inputFiles'])) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `branches[${idx}].inputFiles must be a plain object`,
        );
      }
      for (const [fileKey, fileContent] of Object.entries(raw['inputFiles'])) {
        if (PROTOTYPE_KEY_SET.has(fileKey.toLowerCase())) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Forbidden key '${fileKey}' in branches[${idx}].inputFiles`,
          );
        }
        const safeKey = assertSafeRelativeSandboxPath(
          fileKey,
          `branches[${idx}].inputFiles['${fileKey}']`,
        );
        if (typeof fileContent !== 'string' && !(fileContent instanceof Uint8Array)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `branches[${idx}].inputFiles['${safeKey}'] must be a string or Uint8Array`,
          );
        }
        Object.defineProperty(normalizedInputFiles, safeKey, {
          value: fileContent,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    let command: readonly string[];
    if (hasScriptSource) {
      const scriptSource = assertNonEmptyText(
        raw['scriptSource'] as string,
        `branches[${idx}].scriptSource`,
      );
      if (Object.hasOwn(normalizedInputFiles, 'branch.py')) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `branches[${idx}].inputFiles cannot define 'branch.py' when scriptSource is set`,
        );
      }
      Object.defineProperty(normalizedInputFiles, 'branch.py', {
        value: scriptSource,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      command = ['python3', '/input/branch.py'];
    } else {
      const rawCommand = raw['command'];
      if (!Array.isArray(rawCommand) || rawCommand.length === 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `branches[${idx}].command must be a non-empty string array`,
        );
      }
      command = rawCommand.map((arg, argIdx) => {
        if (
          typeof arg !== 'string' ||
          arg.includes('\0') ||
          (argIdx === 0 && arg.trim().length === 0)
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `branches[${idx}].command[${argIdx}] is invalid`,
          );
        }
        return arg;
      });
    }

    const outputFilePath = assertSafeRelativeSandboxPath(
      raw['outputFilePath'],
      `branches[${idx}].outputFilePath`,
    );
    const timeoutMs = assertPgPositiveInt32(
      assertSafeInteger(raw['timeoutMs'], `branches[${idx}].timeoutMs`),
      `branches[${idx}].timeoutMs`,
    );
    const image =
      raw['image'] !== undefined
        ? assertNonEmptyText(raw['image'] as string, `branches[${idx}].image`)
        : undefined;
    const memoryMb =
      raw['memoryMb'] !== undefined
        ? assertBoundedInt(raw['memoryMb'], `branches[${idx}].memoryMb`, 16, 16_384)
        : undefined;
    let cpus: number | undefined;
    if (raw['cpus'] !== undefined) {
      if (
        typeof raw['cpus'] !== 'number' ||
        !Number.isFinite(raw['cpus']) ||
        raw['cpus'] <= 0 ||
        raw['cpus'] > 64
      ) {
        throw new OpcError('VALIDATION_ERROR', `branches[${idx}].cpus must be in (0, 64]`);
      }
      cpus = raw['cpus'];
    }
    const qualityScoreBps =
      raw['qualityScoreBps'] !== undefined
        ? assertBoundedInt(raw['qualityScoreBps'], `branches[${idx}].qualityScoreBps`, 0, FULL_BPS)
        : undefined;
    const providerAccount =
      raw['providerAccount'] !== undefined
        ? assertNonEmptyText(raw['providerAccount'] as string, `branches[${idx}].providerAccount`)
        : 'speculative-sandbox';

    const inputFilesDigest = computeCanonicalSha256(
      Object.keys(normalizedInputFiles)
        .sort()
        .map((key) => [key, sha256BytesHex(normalizedInputFiles[key]!)]),
    );

    return {
      branchRef,
      reservedMicroUsd,
      command,
      inputFiles: normalizedInputFiles,
      inputFilesDigest,
      outputFilePath,
      timeoutMs,
      image,
      memoryMb,
      cpus,
      qualityScoreBps,
      providerAccount,
    };
  });

  const executeInputPayload = {
    action: 'execute_speculative_branches',
    speculationBatchKey,
    taskId: validTaskId,
    stepId: validStepId,
    envelopeId: validEnvelopeId,
    rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
    producerPrincipalId: validProducerId,
    configuredSettlerId: configuredSettlerId ?? null,
    configuredTrustedVerifierId: autoVerifyConfigured ? configuredTrustedVerifierId! : null,
    hasBranchOutputEvaluator: hasEvaluator,
    runId: suppliedRunId ?? null,
    leaseId: suppliedLeaseId ?? null,
    fencingEpoch: suppliedFencingEpoch ?? null,
    branches: normalizedBranches.map((b) => ({
      branchRef: b.branchRef,
      reservedMicroUsd: b.reservedMicroUsd.toString(),
      command: [...b.command],
      inputFilesDigest: b.inputFilesDigest,
      outputFilePath: b.outputFilePath,
      timeoutMs: b.timeoutMs,
      image: b.image ?? null,
      memoryMb: b.memoryMb ?? null,
      cpus: b.cpus ?? null,
      qualityScoreBps: b.qualityScoreBps ?? null,
      providerAccount: b.providerAccount,
    })),
  };

  const expectedFinalRequestHash = computeCommandDigest({
    operation: 'RouteOrgRequest',
    companyId: input.companyId,
    principalId: input.actorPrincipalId,
    payload: executeInputPayload,
  });

  interface ReservedBranchMeta {
    readonly branchRef: string;
    readonly receiptId: string;
    readonly reservationId: string;
    readonly reservedMicroUsd: MicroUsd;
  }

  type PhaseAResult =
    | { readonly status: 'ALREADY_FINALIZED' }
    | {
        readonly status: 'RESERVED';
        readonly settlerPrincipalId: PrincipalId;
        readonly trustedVerifierPrincipalId: PrincipalId | null;
        readonly reservedBranches: readonly ReservedBranchMeta[];
      };

  // ============================================================================
  // Phase A: Pre-Execution Preflight + Atomic Budget Reservation (free -> held)
  // ============================================================================
  const phaseARes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<PhaseAResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_reserve:${normalizedIdempotencyKey}`,
        payload: {
          ...executeInputPayload,
          action: 'reserve_speculative_branches',
          expectedFinalRequestHash,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
            { table: 'opc.envelope', id: validEnvelopeId },
            { table: 'opc.principal', id: validProducerId },
            { table: 'opc.principal', id: configuredSettlerId },
            { table: 'opc.principal', id: configuredTrustedVerifierId },
          ]),
        handler: async (tx) => {
          const existingFinalRes = await tx.client.query<{
            readonly id: string;
            readonly request_hash: string;
            readonly status: string;
          }>(
            `SELECT id, request_hash, status
             FROM opc.command_receipt
             WHERE company_id = $1
               AND principal_id = $2
               AND operation = 'RouteOrgRequest'
               AND idempotency_key = $3`,
            [tx.companyId, tx.actor.principalId, normalizedIdempotencyKey],
          );
          const existingFinal = existingFinalRes.rows[0];
          if (existingFinal !== undefined) {
            if (existingFinal.request_hash !== expectedFinalRequestHash) {
              throw new OpcError(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${normalizedIdempotencyKey}" already used for RouteOrgRequest with a different payload`,
                { idempotencyKey: normalizedIdempotencyKey },
              );
            }
            if (existingFinal.status === 'SUCCEEDED') {
              return {
                result: { status: 'ALREADY_FINALIZED' },
                targetType: 'speculative_execution_run',
                targetId: validStepId,
                auditSummary: `Idempotent check hit finalized speculative execution '${speculationBatchKey}'`,
              };
            }
          }

          const denyPhaseA = (
            code: 'FORBIDDEN' | 'BUDGET_EXCEEDED' | 'SEPARATION_OF_DUTIES_VIOLATION',
            reason: string,
            metadata: Record<string, unknown>,
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'speculative_execution_run',
              targetId: validStepId,
              reason,
              metadata: {
                taskId: validTaskId,
                stepId: validStepId,
                speculationBatchKey,
                code,
                ...metadata,
              },
            });
            throw new OpcError(code, reason, {
              taskId: validTaskId,
              stepId: validStepId,
              speculationBatchKey,
              ...metadata,
            });
          };

          if (autoVerifyConfigured && configuredTrustedVerifierId === validProducerId) {
            denyPhaseA(
              'SEPARATION_OF_DUTIES_VIOLATION',
              'Server trustedVerifierPrincipalId must be distinct from producerPrincipalId',
              {
                producerPrincipalId: validProducerId,
                trustedVerifierPrincipalId: configuredTrustedVerifierId,
              },
            );
          }

          const taskStepRes = await tx.client.query<{
            readonly task_status: string;
            readonly step_status: string;
          }>(
            `SELECT t.status AS task_status, s.status AS step_status
             FROM opc.step s
             JOIN opc.task t
               ON t.company_id = s.company_id
              AND t.id = s.task_id
             WHERE s.company_id = $1
               AND s.id = $2
               AND s.task_id = $3`,
            [tx.companyId, validStepId, validTaskId],
          );
          const taskStepRow = taskStepRes.rows[0];
          if (taskStepRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Task step not found or access denied',
            );
          }

          const principalIdsToLoad = [...new Set([
            validProducerId,
            ...(configuredSettlerId !== undefined ? [configuredSettlerId] : []),
            ...(autoVerifyConfigured ? [configuredTrustedVerifierId!] : []),
            tx.actor.principalId,
          ])];
          const principalRes = await tx.client.query<{
            readonly id: string;
            readonly kind: 'human' | 'agent' | 'service';
            readonly agent_lifecycle: string | null;
            readonly active: boolean;
          }>(
            `SELECT id, kind, agent_lifecycle, active
             FROM opc.principal
             WHERE company_id = $1 AND id = ANY($2::uuid[])`,
            [tx.companyId, principalIdsToLoad],
          );
          const principalsById = new Map(principalRes.rows.map((p) => [p.id, p]));

          const grantRes = await tx.client.query<{
            readonly principal_id: string;
            readonly permission: string;
          }>(
            `SELECT principal_id, permission
             FROM opc.grant_record
             WHERE company_id = $1
               AND principal_id = ANY($2::uuid[])
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > $3::timestamptz)`,
            [tx.companyId, principalIdsToLoad, tx.nowIso],
          );
          const permsByPrincipal = new Map<string, Set<string>>();
          for (const g of grantRes.rows) {
            const set = permsByPrincipal.get(g.principal_id) ?? new Set<string>();
            set.add(g.permission);
            permsByPrincipal.set(g.principal_id, set);
          }

          const producer = principalsById.get(validProducerId);
          if (
            producer === undefined ||
            !producer.active ||
            (producer.kind !== 'agent' && producer.kind !== 'service') ||
            (producer.kind === 'agent' && producer.agent_lifecycle !== 'ACTIVE')
          ) {
            denyPhaseA(
              'FORBIDDEN',
              'producerPrincipalId must be an active agent or service principal',
              { producerPrincipalId: validProducerId, kind: producer?.kind ?? null },
            );
          }
          const producerPerms = permsByPrincipal.get(validProducerId) ?? new Set<string>();
          if (
            !producerPerms.has('step.result.submit') ||
            (suppliedRunId === undefined && !producerPerms.has('step.claim'))
          ) {
            denyPhaseA(
              'FORBIDDEN',
              'producerPrincipalId lacks required step.claim / step.result.submit grants',
              { producerPrincipalId: validProducerId },
            );
          }

          let resolvedTrustedVerifierId: PrincipalId | null = null;
          if (autoVerifyConfigured) {
            const verifier = principalsById.get(configuredTrustedVerifierId!);
            const verifierPerms =
              permsByPrincipal.get(configuredTrustedVerifierId!) ?? new Set<string>();
            if (verifier === undefined || !verifier.active || verifier.kind !== 'service') {
              denyPhaseA(
                'FORBIDDEN',
                'trustedVerifierPrincipalId must be an active service principal',
                {
                  trustedVerifierPrincipalId: configuredTrustedVerifierId,
                  kind: verifier?.kind ?? null,
                },
              );
            }
            if (!verifierPerms.has('step.verify')) {
              denyPhaseA(
                'FORBIDDEN',
                'trustedVerifierPrincipalId lacks step.verify permission',
                { trustedVerifierPrincipalId: configuredTrustedVerifierId },
              );
            }
            resolvedTrustedVerifierId = configuredTrustedVerifierId!;
          }

          let resolvedSettlerId: PrincipalId | null = null;
          if (configuredSettlerId !== undefined) {
            const settler = principalsById.get(configuredSettlerId);
            const settlerPerms = permsByPrincipal.get(configuredSettlerId) ?? new Set<string>();
            if (
              settler === undefined ||
              !settler.active ||
              settler.kind !== 'service' ||
              !settlerPerms.has('usage.settle')
            ) {
              denyPhaseA(
                'FORBIDDEN',
                'runtimeDeps.settlerPrincipalId must be an active service principal holding usage.settle permission',
                { settlerPrincipalId: configuredSettlerId, kind: settler?.kind ?? null },
              );
            }
            resolvedSettlerId = configuredSettlerId;
          } else {
            const actorPrincipal = principalsById.get(tx.actor.principalId);
            const actorPerms = permsByPrincipal.get(tx.actor.principalId) ?? new Set<string>();
            if (
              actorPrincipal !== undefined &&
              actorPrincipal.active &&
              actorPrincipal.kind === 'service' &&
              actorPerms.has('usage.settle')
            ) {
              resolvedSettlerId = tx.actor.principalId;
            } else {
              const serviceSettlerRes = await tx.client.query<{ readonly id: string }>(
                `SELECT p.id
                 FROM opc.principal p
                 JOIN opc.grant_record g
                   ON g.company_id = p.company_id
                  AND g.principal_id = p.id
                 WHERE p.company_id = $1
                   AND p.active = true
                   AND p.kind = 'service'
                   AND g.permission = 'usage.settle'
                   AND g.revoked_at IS NULL
                   AND (g.expires_at IS NULL OR g.expires_at > $2::timestamptz)
                 ORDER BY p.created_at ASC, p.id ASC
                 LIMIT 1`,
                [tx.companyId, tx.nowIso],
              );
              const serviceSettlerRow = serviceSettlerRes.rows[0];
              if (serviceSettlerRow !== undefined) {
                resolvedSettlerId = principalId(serviceSettlerRow.id);
              }
            }

            if (resolvedSettlerId === null) {
              denyPhaseA(
                'FORBIDDEN',
                'No active service principal holding usage.settle permission was configured in runtimeDeps.settlerPrincipalId or available in company context',
                { actorPrincipalId: tx.actor.principalId },
              );
            }
          }

          // Validate task/step claimability or supplied lease before burning budget or containers.
          if (suppliedRunId !== undefined) {
            const leaseRes = await tx.client.query<{
              readonly worker_principal_id: string;
              readonly epoch: string | number;
              readonly stop_epoch: string | number;
              readonly recovery_epoch: string | number;
              readonly active: boolean;
              readonly revoked: boolean;
              readonly unexpired: boolean;
              readonly step_status: string;
            }>(
              `SELECT l.worker_principal_id, l.epoch, l.stop_epoch, l.recovery_epoch,
                      l.active, l.revoked, (l.expires_at > clock_timestamp()) AS unexpired,
                      s.status AS step_status
               FROM opc.lease l
               JOIN opc.step s
                 ON s.company_id = l.company_id
                AND s.id = l.step_id
               WHERE l.company_id = $1
                 AND l.task_id = $2
                 AND l.step_id = $3
                 AND l.run_id = $4
                 AND l.id = $5`,
              [tx.companyId, validTaskId, validStepId, suppliedRunId, suppliedLeaseId!],
            );
            const leaseRow = leaseRes.rows[0];
            if (leaseRow === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Supplied lease not found for step/run');
            }
            const leaseEpoch = parseSafeIntColumn(leaseRow.epoch, 'lease.epoch');
            const leaseStopEpoch = parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch');
            const leaseRecoveryEpoch = parseSafeIntColumn(
              leaseRow.recovery_epoch,
              'lease.recovery_epoch',
            );
            if (
              leaseRow.worker_principal_id !== validProducerId ||
              !leaseRow.active ||
              leaseRow.revoked ||
              !leaseRow.unexpired ||
              leaseEpoch !== suppliedFencingEpoch ||
              leaseStopEpoch !== tx.guard.stopEpoch ||
              leaseRecoveryEpoch !== tx.guard.recoveryEpoch ||
              leaseRow.step_status !== 'RUNNING'
            ) {
              throw new OpcError(
                'FENCING_EPOCH_STALE',
                'Supplied step lease is not active, expired, revoked, owned by another principal, or fenced',
                { stepId: validStepId, runId: suppliedRunId, leaseId: suppliedLeaseId },
              );
            }
          } else {
            if (taskStepRow.task_status !== 'READY' && taskStepRow.task_status !== 'ACTIVE') {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                `Cannot execute speculative branches when task is in status ${taskStepRow.task_status}`,
                { taskId: validTaskId, taskStatus: taskStepRow.task_status },
              );
            }
            if (
              taskStepRow.step_status !== 'READY' &&
              taskStepRow.step_status !== 'RETRY_READY' &&
              taskStepRow.step_status !== 'READY_TO_RESUME'
            ) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                `Cannot claim step for speculative execution when step is in status ${taskStepRow.step_status}`,
                { stepId: validStepId, stepStatus: taskStepRow.step_status },
              );
            }
            const unmetDepRes = await tx.client.query<{ readonly id: string }>(
              `SELECT d.id
               FROM opc.step_dependency d
               JOIN opc.step s
                 ON s.company_id = d.company_id
                AND s.id = d.depends_on_step_id
               WHERE d.company_id = $1
                 AND d.step_id = $2
                 AND s.status <> 'SUCCEEDED'
               LIMIT 1`,
              [tx.companyId, validStepId],
            );
            if (unmetDepRes.rows[0] !== undefined) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Upstream step dependencies have not all succeeded',
                { stepId: validStepId },
              );
            }
            const busyLeaseRes = await tx.client.query<{
              readonly id: string;
              readonly stop_epoch: string | number;
              readonly recovery_epoch: string | number;
              readonly is_expired: boolean;
            }>(
              `SELECT id, stop_epoch, recovery_epoch, (expires_at <= clock_timestamp()) AS is_expired
               FROM opc.lease
               WHERE company_id = $1 AND step_id = $2 AND active = true AND revoked = false
               LIMIT 1`,
              [tx.companyId, validStepId],
            );
            const busyLease = busyLeaseRes.rows[0];
            if (
              busyLease !== undefined &&
              !busyLease.is_expired &&
              parseSafeIntColumn(busyLease.stop_epoch, 'lease.stop_epoch') === tx.guard.stopEpoch &&
              parseSafeIntColumn(busyLease.recovery_epoch, 'lease.recovery_epoch') ===
                tx.guard.recoveryEpoch
            ) {
              throw new OpcError(
                'RESOURCE_BUSY',
                'Step already has an active unexpired lease',
                { stepId: validStepId, leaseId: busyLease.id },
              );
            }
          }

          if (totalReservedMicroUsd > rootBudgetCapMicroUsd) {
            denyPhaseA(
              'BUDGET_EXCEEDED',
              `Sum of speculative branch reservations (${totalReservedMicroUsd.toString()}) exceeds rootBudgetCapMicroUsd (${rootBudgetCapMicroUsd.toString()})`,
              {
                totalReservedMicroUsd: totalReservedMicroUsd.toString(),
                rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
              },
            );
          }

          const existingBatchReceiptRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.speculative_branch_receipt
             WHERE company_id = $1 AND speculation_batch_key = $2
             LIMIT 1`,
            [tx.companyId, speculationBatchKey],
          );
          if (existingBatchReceiptRes.rows[0] !== undefined) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Speculative batch key '${speculationBatchKey}' already has recorded branch receipts`,
              { speculationBatchKey },
            );
          }

          // Reserve budget per branch under envelope lock (`free -> held`) & persist 'RESERVED' receipts.
          const reservedBranches: ReservedBranchMeta[] = [];
          const outboxEvents: CommandOutboxEventInput[] = [];
          for (const branch of normalizedBranches) {
            const reserveTxOut = await reserveBudgetInTx(tx.client, {
              companyId: tx.companyId,
              envelopeId: validEnvelopeId,
              amountMicroUsd: branch.reservedMicroUsd,
              principalId: validProducerId,
              taskId: validTaskId,
              stepId: validStepId,
            });
            outboxEvents.push(...reserveTxOut.events);

            const receiptId = randomUUID();
            await tx.client.query(
              `INSERT INTO opc.speculative_branch_receipt (
                 id, company_id, speculation_batch_key, task_id, step_id, branch_ref, envelope_id,
                 reservation_id, reserved_micro_usd, actual_cost_micro_usd, usage_entry_id,
                 artifact_ref, output_sha256, status, recorded_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, $9, 0, NULL,
                 NULL, NULL, 'RESERVED', $10::timestamptz, $10::timestamptz
               )`,
              [
                receiptId,
                tx.companyId,
                speculationBatchKey,
                validTaskId,
                validStepId,
                branch.branchRef,
                validEnvelopeId,
                reserveTxOut.result.reservationId,
                branch.reservedMicroUsd.toString(),
                tx.nowIso,
              ],
            );

            reservedBranches.push({
              branchRef: branch.branchRef,
              receiptId,
              reservationId: reserveTxOut.result.reservationId,
              reservedMicroUsd: branch.reservedMicroUsd,
            });
          }

          const phaseAResult: PhaseAResult = {
            status: 'RESERVED',
            settlerPrincipalId: resolvedSettlerId!,
            trustedVerifierPrincipalId: resolvedTrustedVerifierId,
            reservedBranches,
          };
          return {
            result: phaseAResult,
            receiptResult: serializeForCommandReceipt(phaseAResult) as PhaseAResult,
            targetType: 'speculative_branch_receipt',
            targetId: validStepId,
            auditSummary: `Reserved ${reservedBranches.length} speculative branch budget slice(s) (totalReserved=${totalReservedMicroUsd.toString()}) for batch '${speculationBatchKey}'`,
            auditMetadata: {
              speculationBatchKey,
              taskId: validTaskId,
              stepId: validStepId,
              envelopeId: validEnvelopeId,
              settlerPrincipalId: resolvedSettlerId,
              trustedVerifierPrincipalId: resolvedTrustedVerifierId,
              totalReservedMicroUsd: totalReservedMicroUsd.toString(),
              rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
              reservations: reservedBranches.map((r) => ({
                branchRef: r.branchRef,
                reservationId: r.reservationId,
                reservedMicroUsd: r.reservedMicroUsd.toString(),
              })),
            },
            events: outboxEvents,
          };
        },
      }),
    bus,
  );

  if (phaseARes.result.status === 'ALREADY_FINALIZED' || phaseARes.replayed) {
    class SpeculativeNotFinalizedYetError extends Error {}
    try {
      const replayedFinal = await bus.execute<SpeculativeExecutionRunRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: normalizedIdempotencyKey,
        payload: executeInputPayload,
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async () => {
          if (phaseARes.result.status === 'ALREADY_FINALIZED') {
            throw new OpcError(
              'CONFLICT_CAS',
              'Speculative execution receipt missing during replay',
              { speculationBatchKey, idempotencyKey: normalizedIdempotencyKey },
            );
          }
          throw new SpeculativeNotFinalizedYetError();
        },
      });
      return {
        ...replayedFinal,
        result: reviveSpeculativeExecutionRunRecord(replayedFinal.result),
      };
    } catch (error: unknown) {
      if (!(error instanceof SpeculativeNotFinalizedYetError)) {
        throw error;
      }
      // Phase A replayed on a crash-recovery retry before Phase D finalized; continue to idempotent settlement.
    }
  }

  if (phaseARes.result.status === 'ALREADY_FINALIZED') {
    throw new OpcError(
      'CONFLICT_CAS',
      'Speculative execution receipt missing during replay',
      { speculationBatchKey, idempotencyKey: normalizedIdempotencyKey },
    );
  }

  const settlerPrincipalId = principalId(phaseARes.result.settlerPrincipalId);
  const resolvedTrustedVerifierId =
    phaseARes.result.trustedVerifierPrincipalId !== null
      ? principalId(phaseARes.result.trustedVerifierPrincipalId)
      : null;

  interface LoadedBatchReceiptSnapshot {
    readonly receipt: RawSpeculativeBranchReceiptRow;
    readonly execMeta: Record<string, unknown> | null;
  }

  const loadBatchReceiptsFromPg = async (): Promise<Map<string, LoadedBatchReceiptSnapshot>> => {
    const queryHandler = async (tx: LockedCommandTx) => {
      const res = await tx.client.query<
        RawSpeculativeBranchReceiptRow & { readonly exec_meta: unknown }
      >(
        `SELECT ${SPECULATIVE_BRANCH_RECEIPT_COLUMNS.trim()},
                (
                  SELECT cr.result_json
                  FROM opc.command_receipt cr
                  WHERE cr.company_id = r.company_id
                    AND cr.operation = 'RouteOrgRequest'
                    AND cr.idempotency_key = ('spec_executed:' || r.speculation_batch_key || ':' || r.branch_ref)
                    AND cr.status = 'SUCCEEDED'
                  LIMIT 1
                ) AS exec_meta
         FROM opc.speculative_branch_receipt r
         WHERE r.company_id = $1 AND r.speculation_batch_key = $2
         ORDER BY r.branch_ref ASC`,
        [tx.companyId, speculationBatchKey],
      );
      return {
        result: res.rows.map((row) => ({
          receipt: row,
          execMeta: isPlainRecord(row.exec_meta) ? row.exec_meta : null,
        })),
        targetType: 'speculative_branch_receipt',
        targetId: validStepId,
        auditSummary: `Loaded ${res.rows.length} speculative branch receipt(s) for batch '${speculationBatchKey}'`,
      };
    };

    try {
      const qRes = await bus.execute<readonly LoadedBatchReceiptSnapshot[]>({
        command: 'QueryAuthorizedView',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        payload: {
          view: 'LoadSpeculativeBatchReceipts',
          speculationBatchKey,
          stepId: validStepId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: queryHandler,
      });
      return new Map(qRes.result.map((entry) => [entry.receipt.branch_ref, entry]));
    } catch (error: unknown) {
      if (!(error instanceof OpcError) || error.code !== 'FORBIDDEN') {
        throw error;
      }
      const fallbackRes = await bus.execute<readonly LoadedBatchReceiptSnapshot[]>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_load_receipts:${speculationBatchKey}:${randomUUID()}`,
        payload: {
          action: 'load_speculative_batch_receipts',
          speculationBatchKey,
          stepId: validStepId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: queryHandler,
      });
      return new Map(fallbackRes.result.map((entry) => [entry.receipt.branch_ref, entry]));
    }
  };

  interface PhaseBBranchOutcome {
    readonly branchRef: string;
    readonly exitCode: number;
    readonly timedOut: boolean;
    readonly outputByteLength: number;
    readonly evalVerdict: RoutingFeedbackOutcome;
    readonly verifiedPassed: boolean;
    readonly candidateEligible: boolean;
    readonly qualityScoreBps: number;
  }

  const branchOutcomeByRef = new Map<string, PhaseBBranchOutcome>();
  let firstPhaseBError: unknown = null;

  // On retry of an in-flight batch, load live PG receipt states BEFORE running any sandboxes so
  // already-executed / settled / unknown branches NEVER re-execute or double-bill.
  const prePhaseBReceipts = phaseARes.replayed
    ? await loadBatchReceiptsFromPg()
    : new Map<string, LoadedBatchReceiptSnapshot>();

  const safeBatchSegment = speculationBatchKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);

  // ============================================================================
  // Phase B: Isolated networkMode='none' Sandbox Execution, Pre-Artifact
  // Metering ('EXECUTED' / 'UNKNOWN'), Artifact Capture & Evaluation
  // ============================================================================
  await Promise.all(
    normalizedBranches.map(async (branch, idx) => {
      const existingSnapshot = prePhaseBReceipts.get(branch.branchRef);
      if (existingSnapshot !== undefined && existingSnapshot.receipt.status !== 'RESERVED') {
        return;
      }

      const candidateRunId = `spec_${speculationBatchKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 20)}_${idx}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const safeRunId = SANDBOX_RUN_ID_PATTERN.test(candidateRunId)
        ? candidateRunId
        : `spec_${randomUUID().replace(/-/g, '').slice(0, 28)}_${idx}`;

      const sandboxReq: SandboxRunRequest = {
        runId: safeRunId,
        command: branch.command,
        inputFiles: branch.inputFiles,
        outputFilePaths: [branch.outputFilePath],
        env: {},
        networkMode: 'none',
        timeoutMs: branch.timeoutMs,
        ...(branch.image !== undefined ? { image: branch.image } : {}),
        ...(branch.memoryMb !== undefined ? { memoryMb: branch.memoryMb } : {}),
        ...(branch.cpus !== undefined ? { cpus: branch.cpus } : {}),
      };

      // Step 1: Execute isolated sandbox outside DB lock.
      let sandboxRes: SandboxRunResult;
      try {
        sandboxRes = await runtimeDeps.sandboxRunner.run(sandboxReq);
      } catch (sandboxErr: unknown) {
        if (firstPhaseBError === null) {
          firstPhaseBError = sandboxErr;
        }
        // Step 2: Uncertain/timeout failures immediately persist 'UNKNOWN' and RETAIN reservation.
        if (isUncertainSandboxError(sandboxErr)) {
          await bus.execute({
            command: 'RouteOrgRequest',
            companyId: input.companyId,
            actorPrincipalId: input.actorPrincipalId,
            idempotencyKey: `spec_unknown:${speculationBatchKey}:${branch.branchRef}`,
            payload: {
              action: 'mark_speculative_branch_unknown',
              speculationBatchKey,
              branchRef: branch.branchRef,
            },
            resolveAuthContext: async (tx) =>
              await collectNestedCompanyContext(tx.client, tx.companyId, [
                { table: 'opc.task', id: validTaskId },
                { table: 'opc.step', id: validStepId },
              ]),
            handler: async (tx) => {
              await tx.client.query(
                `UPDATE opc.speculative_branch_receipt
                 SET status = 'UNKNOWN',
                     updated_at = $4::timestamptz
                 WHERE company_id = $1
                   AND speculation_batch_key = $2
                   AND branch_ref = $3
                   AND status = 'RESERVED'`,
                [tx.companyId, speculationBatchKey, branch.branchRef, tx.nowIso],
              );
              return {
                result: branch.branchRef,
                targetType: 'speculative_branch_receipt',
                targetId: validStepId,
                auditSummary: `Marked speculative branch '${branch.branchRef}' UNKNOWN and retained reservation`,
              };
            },
          });
        }
        return;
      }

      // Step 3: Immediately compute server-controlled cost and persist 'EXECUTED' + actual_cost_micro_usd
      // onto opc.speculative_branch_receipt BEFORE artifact capture or branch evaluation!
      const exitCode = sandboxRes.exitCode ?? (sandboxRes.timedOut ? 124 : -1);
      const stdoutBytes = Buffer.byteLength(sandboxRes.stdout ?? '', 'utf8');
      const stderrBytes = Buffer.byteLength(sandboxRes.stderr ?? '', 'utf8');

      let measuredCostMicroUsd: MicroUsd;
      try {
        measuredCostMicroUsd =
          runtimeDeps.measureBranchCost !== undefined
            ? assertMicroUsdBigInt(
                await runtimeDeps.measureBranchCost({
                  branchRef: branch.branchRef,
                  durationMs: sandboxRes.durationMs,
                  exitCode,
                  timedOut: sandboxRes.timedOut,
                  stdoutBytes,
                  stderrBytes,
                }),
                'measureBranchCost',
              )
            : computeDefaultBranchCostMicroUsd(sandboxRes.durationMs);
      } catch (meterErr: unknown) {
        if (firstPhaseBError === null) {
          firstPhaseBError = meterErr;
        }
        await bus.execute({
          command: 'RouteOrgRequest',
          companyId: input.companyId,
          actorPrincipalId: input.actorPrincipalId,
          idempotencyKey: `spec_unknown:${speculationBatchKey}:${branch.branchRef}`,
          payload: {
            action: 'mark_speculative_branch_unknown',
            speculationBatchKey,
            branchRef: branch.branchRef,
          },
          resolveAuthContext: async (tx) =>
            await collectNestedCompanyContext(tx.client, tx.companyId, [
              { table: 'opc.task', id: validTaskId },
              { table: 'opc.step', id: validStepId },
            ]),
          handler: async (tx) => {
            await tx.client.query(
              `UPDATE opc.speculative_branch_receipt
               SET status = 'UNKNOWN',
                   updated_at = $4::timestamptz
               WHERE company_id = $1
                 AND speculation_batch_key = $2
                 AND branch_ref = $3
                 AND status = 'RESERVED'`,
              [tx.companyId, speculationBatchKey, branch.branchRef, tx.nowIso],
            );
            return {
              result: branch.branchRef,
              targetType: 'speculative_branch_receipt',
              targetId: validStepId,
              auditSummary: `Marked speculative branch '${branch.branchRef}' UNKNOWN after metering error and retained reservation`,
            };
          },
        });
        return;
      }

      const executedMeta = {
        branchRef: branch.branchRef,
        measuredCostMicroUsd: measuredCostMicroUsd.toString(),
        exitCode,
        timedOut: sandboxRes.timedOut,
      };
      await bus.execute({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_executed:${speculationBatchKey}:${branch.branchRef}`,
        payload: {
          action: 'mark_speculative_branch_executed',
          speculationBatchKey,
          branchRef: branch.branchRef,
          actualCostMicroUsd: measuredCostMicroUsd.toString(),
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          await tx.client.query(
            `UPDATE opc.speculative_branch_receipt
             SET status = 'EXECUTED',
                 actual_cost_micro_usd = $4,
                 updated_at = $5::timestamptz
             WHERE company_id = $1
               AND speculation_batch_key = $2
               AND branch_ref = $3
               AND status = 'RESERVED'`,
            [
              tx.companyId,
              speculationBatchKey,
              branch.branchRef,
              measuredCostMicroUsd.toString(),
              tx.nowIso,
            ],
          );
          return {
            result: executedMeta,
            receiptResult: executedMeta,
            targetType: 'speculative_branch_receipt',
            targetId: validStepId,
            auditSummary: `Metered and marked speculative branch '${branch.branchRef}' EXECUTED (cost=${measuredCostMicroUsd.toString()})`,
          };
        },
      });

      // Step 4: ONLY AFTER durable 'EXECUTED' metering is persisted in PostgreSQL, capture artifact
      // and invoke optional branchOutputEvaluator. Errors here leave receipt in 'EXECUTED' so Phase C settles cost!
      try {
        const outputText = sandboxRes.outputs[branch.outputFilePath] ?? '';
        const outputBytes = Buffer.from(outputText, 'utf8');
        const safeBranchSegment = branch.branchRef.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
        const storedArtifact = await runtimeDeps.artifactStore.writeContent({
          companyId: input.companyId,
          logicalId: `speculative/b_${safeBatchSegment}/r_${safeBranchSegment}_${idx}`,
          bytes: outputBytes,
        });

        await bus.execute({
          command: 'RouteOrgRequest',
          companyId: input.companyId,
          actorPrincipalId: input.actorPrincipalId,
          idempotencyKey: `spec_artifact:${speculationBatchKey}:${branch.branchRef}`,
          payload: {
            action: 'attach_speculative_branch_artifact',
            speculationBatchKey,
            branchRef: branch.branchRef,
            artifactRef: storedArtifact.storageRef,
            outputSha256: storedArtifact.contentHash,
          },
          resolveAuthContext: async (tx) =>
            await collectNestedCompanyContext(tx.client, tx.companyId, [
              { table: 'opc.task', id: validTaskId },
              { table: 'opc.step', id: validStepId },
            ]),
          handler: async (tx) => {
            await tx.client.query(
              `UPDATE opc.speculative_branch_receipt
               SET artifact_ref = $4,
                   output_sha256 = $5,
                   updated_at = $6::timestamptz
               WHERE company_id = $1
                 AND speculation_batch_key = $2
                 AND branch_ref = $3
                 AND status IN ('EXECUTED', 'SETTLED')`,
              [
                tx.companyId,
                speculationBatchKey,
                branch.branchRef,
                storedArtifact.storageRef,
                storedArtifact.contentHash,
                tx.nowIso,
              ],
            );
            return {
              result: storedArtifact.storageRef,
              targetType: 'speculative_branch_receipt',
              targetId: validStepId,
              auditSummary: `Attached artifact '${storedArtifact.storageRef}' to speculative branch '${branch.branchRef}'`,
            };
          },
        });

        let evalVerdict: RoutingFeedbackOutcome;
        let verifiedPassed = false;
        let candidateEligible = false;
        let evalQualityScoreBps: number | undefined;

        if (sandboxRes.timedOut) {
          evalVerdict = 'UNKNOWN';
        } else if (exitCode !== 0) {
          evalVerdict = 'FAIL';
        } else if (runtimeDeps.branchOutputEvaluator !== undefined) {
          const parsedEval = parseBranchOutputEvaluation(
            await runtimeDeps.branchOutputEvaluator({
              branchRef: branch.branchRef,
              artifactRef: storedArtifact.storageRef,
              outputSha256: storedArtifact.contentHash,
              outputText,
              outputBytes,
              exitCode,
              timedOut: sandboxRes.timedOut,
            }),
          );
          evalVerdict = parsedEval.verdict;
          verifiedPassed = parsedEval.passed;
          candidateEligible = parsedEval.passed;
          evalQualityScoreBps = parsedEval.qualityScoreBps;
        } else {
          // NEVER default to "nonempty stdout = PASS" without an explicit branchOutputEvaluator.
          evalVerdict = 'UNKNOWN';
          verifiedPassed = false;
          candidateEligible = storedArtifact.byteLength > 0;
        }

        const qualityScoreBps =
          branch.qualityScoreBps ??
          evalQualityScoreBps ??
          (verifiedPassed || candidateEligible ? FULL_BPS : 0);

        branchOutcomeByRef.set(branch.branchRef, {
          branchRef: branch.branchRef,
          exitCode,
          timedOut: sandboxRes.timedOut,
          outputByteLength: storedArtifact.byteLength,
          evalVerdict,
          verifiedPassed,
          candidateEligible,
          qualityScoreBps,
        });
      } catch (artifactOrEvalError: unknown) {
        if (firstPhaseBError === null) {
          firstPhaseBError = artifactOrEvalError;
        }
        // Keep partial outcome unknown while leaving receipt 'EXECUTED' so Phase C settles cost.
        branchOutcomeByRef.set(branch.branchRef, {
          branchRef: branch.branchRef,
          exitCode,
          timedOut: sandboxRes.timedOut,
          outputByteLength: 0,
          evalVerdict: sandboxRes.timedOut ? 'UNKNOWN' : exitCode !== 0 ? 'FAIL' : 'UNKNOWN',
          verifiedPassed: false,
          candidateEligible: false,
          qualityScoreBps: branch.qualityScoreBps ?? 0,
        });
      }
    }),
  );

  // ============================================================================
  // Phase C: PostgreSQL-Driven Idempotent Settlement ('EXECUTED' -> 'SETTLED')
  // ============================================================================
  const normalizedBranchByRef = new Map(normalizedBranches.map((b) => [b.branchRef, b]));
  const phaseCReceipts = await loadBatchReceiptsFromPg();
  const sortedReceiptEntries = [...phaseCReceipts.values()].sort((a, b) =>
    a.receipt.branch_ref < b.receipt.branch_ref
      ? -1
      : a.receipt.branch_ref > b.receipt.branch_ref
        ? 1
        : 0,
  );

  for (const snapshot of sortedReceiptEntries) {
    const receipt = snapshot.receipt;
    const branch = normalizedBranchByRef.get(receipt.branch_ref);
    if (branch === undefined) {
      continue;
    }

    if (receipt.status === 'EXECUTED' && receipt.usage_entry_id === null) {
      const actualCostMicroUsd = nonNegativeMicroUsd(
        parseBigIntColumn(
          receipt.actual_cost_micro_usd,
          'speculative_branch_receipt.actual_cost_micro_usd',
        ),
      );
      const outcomeInfo = branchOutcomeByRef.get(receipt.branch_ref);
      const execExitCode =
        outcomeInfo?.exitCode ??
        (typeof snapshot.execMeta?.['exitCode'] === 'number'
          ? snapshot.execMeta['exitCode']
          : null);
      const execTimedOut =
        outcomeInfo?.timedOut ??
        (typeof snapshot.execMeta?.['timedOut'] === 'boolean'
          ? snapshot.execMeta['timedOut']
          : false);

      const settleRes = await settleUsage(bus, {
        companyId: input.companyId,
        actorPrincipalId: settlerPrincipalId,
        idempotencyKey: `spec_settle:${speculationBatchKey}:${receipt.branch_ref}`,
        envelopeId: envelopeId(receipt.envelope_id),
        ...(receipt.reservation_id !== null ? { reservationId: receipt.reservation_id } : {}),
        providerAccount: branch.providerAccount,
        billLine: `speculative:${speculationBatchKey}:${receipt.branch_ref}`,
        amountMicroUsd: actualCostMicroUsd,
        taskId: validTaskId,
        stepId: validStepId,
        principalId: validProducerId,
        metadata: {
          speculationBatchKey,
          branchRef: receipt.branch_ref,
          ...(outcomeInfo !== undefined
            ? {
                evalVerdict: outcomeInfo.evalVerdict,
                verifiedPassed: outcomeInfo.verifiedPassed,
              }
            : { artifactCaptured: receipt.artifact_ref !== null }),
          ...(receipt.artifact_ref !== null ? { artifactRef: receipt.artifact_ref } : {}),
          ...(receipt.output_sha256 !== null ? { outputSha256: receipt.output_sha256 } : {}),
          exitCode: execExitCode,
          timedOut: execTimedOut,
        },
      });

      await bus.execute({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_settle_receipt:${speculationBatchKey}:${receipt.branch_ref}`,
        payload: {
          action: 'mark_speculative_branch_settled',
          speculationBatchKey,
          branchRef: receipt.branch_ref,
          usageEntryId: settleRes.result.usageEntryId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          await tx.client.query(
            `UPDATE opc.speculative_branch_receipt
             SET status = 'SETTLED',
                 usage_entry_id = $4,
                 updated_at = $5::timestamptz
             WHERE company_id = $1
               AND speculation_batch_key = $2
               AND branch_ref = $3
               AND status = 'EXECUTED'
               AND usage_entry_id IS NULL`,
            [
              tx.companyId,
              speculationBatchKey,
              receipt.branch_ref,
              settleRes.result.usageEntryId,
              tx.nowIso,
            ],
          );
          return {
            result: settleRes.result.usageEntryId,
            targetType: 'speculative_branch_receipt',
            targetId: validStepId,
            auditSummary: `Settled speculative branch '${receipt.branch_ref}' (${settleRes.result.usageEntryId}) for batch '${speculationBatchKey}'`,
          };
        },
      });
    } else if (receipt.status === 'RESERVED' && receipt.reservation_id !== null) {
      // ONLY release reservations for unstarted 'RESERVED' branches; NEVER release 'UNKNOWN' or 'EXECUTED'.
      await releaseReservation(bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_release:${speculationBatchKey}:${receipt.branch_ref}`,
        reservationId: receipt.reservation_id,
      });

      await bus.execute({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `spec_released_receipt:${speculationBatchKey}:${receipt.branch_ref}`,
        payload: {
          action: 'mark_speculative_branch_released',
          speculationBatchKey,
          branchRef: receipt.branch_ref,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          await tx.client.query(
            `UPDATE opc.speculative_branch_receipt
             SET status = 'RELEASED',
                 updated_at = $4::timestamptz
             WHERE company_id = $1
               AND speculation_batch_key = $2
               AND branch_ref = $3
               AND status = 'RESERVED'`,
            [tx.companyId, speculationBatchKey, receipt.branch_ref, tx.nowIso],
          );
          return {
            result: receipt.branch_ref,
            targetType: 'speculative_branch_receipt',
            targetId: validStepId,
            auditSummary: `Released unstarted speculative branch '${receipt.branch_ref}' reservation`,
          };
        },
      });
    }
  }

  // Rethrow any Phase B error ONLY AFTER all executed branches have been durably settled.
  if (firstPhaseBError !== null) {
    throw firstPhaseBError;
  }

  // Reload authoritative settled receipts from PostgreSQL before Phase D decision/commit.
  const finalReceiptsMap = await loadBatchReceiptsFromPg();
  const branchRecords: SpeculativeBranchRecord[] = [];
  const candidatePool: {
    readonly branch: NormalizedExecBranch;
    readonly receipt: RawSpeculativeBranchReceiptRow;
    readonly costMicroUsd: MicroUsd;
    readonly qualityScoreBps: number;
  }[] = [];

  for (const branch of normalizedBranches) {
    const snap = finalReceiptsMap.get(branch.branchRef);
    const receipt = snap?.receipt;
    if (receipt === undefined) {
      throw new OpcError(
        'CONFLICT_CAS',
        `Speculative branch receipt missing for '${branch.branchRef}'`,
        { speculationBatchKey, branchRef: branch.branchRef },
      );
    }
    if (receipt.status === 'UNKNOWN') {
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        `Speculative branch '${branch.branchRef}' has UNKNOWN execution status; reservation retained and run cannot commit`,
        { speculationBatchKey, branchRef: branch.branchRef, reservationId: receipt.reservation_id },
      );
    }
    if (
      receipt.status !== 'SETTLED' ||
      receipt.usage_entry_id === null ||
      receipt.artifact_ref === null ||
      receipt.output_sha256 === null
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Speculative branch '${branch.branchRef}' lacks settled usage_entry and captured artifact provenance`,
        {
          speculationBatchKey,
          branchRef: branch.branchRef,
          status: receipt.status,
          usageEntryId: receipt.usage_entry_id,
          artifactRef: receipt.artifact_ref,
        },
      );
    }

    const actualCostMicroUsd = nonNegativeMicroUsd(
      parseBigIntColumn(
        receipt.actual_cost_micro_usd,
        'speculative_branch_receipt.actual_cost_micro_usd',
      ),
    );

    let outcomeInfo = branchOutcomeByRef.get(branch.branchRef);
    if (outcomeInfo === undefined) {
      // Crash-recovery path: branch executed and captured artifact in a prior attempt before settlement finished.
      const outputBytes = await runtimeDeps.artifactStore.readVerified(
        receipt.artifact_ref,
        receipt.output_sha256,
      );
      const outputText = Buffer.from(outputBytes).toString('utf8');
      const recoveredExitCode =
        typeof snap?.execMeta?.['exitCode'] === 'number' ? snap.execMeta['exitCode'] : 0;
      const recoveredTimedOut =
        typeof snap?.execMeta?.['timedOut'] === 'boolean' ? snap.execMeta['timedOut'] : false;

      let evalVerdict: RoutingFeedbackOutcome;
      let verifiedPassed = false;
      let candidateEligible = false;
      let evalQualityScoreBps: number | undefined;
      if (recoveredTimedOut) {
        evalVerdict = 'UNKNOWN';
      } else if (recoveredExitCode !== 0) {
        evalVerdict = 'FAIL';
      } else if (runtimeDeps.branchOutputEvaluator !== undefined) {
        const parsedEval = parseBranchOutputEvaluation(
          await runtimeDeps.branchOutputEvaluator({
            branchRef: branch.branchRef,
            artifactRef: receipt.artifact_ref,
            outputSha256: receipt.output_sha256,
            outputText,
            outputBytes,
            exitCode: recoveredExitCode,
            timedOut: recoveredTimedOut,
          }),
        );
        evalVerdict = parsedEval.verdict;
        verifiedPassed = parsedEval.passed;
        candidateEligible = parsedEval.passed;
        evalQualityScoreBps = parsedEval.qualityScoreBps;
      } else {
        evalVerdict = 'UNKNOWN';
        verifiedPassed = false;
        candidateEligible = outputBytes.byteLength > 0;
      }

      const qualityScoreBps =
        branch.qualityScoreBps ??
        evalQualityScoreBps ??
        (verifiedPassed || candidateEligible ? FULL_BPS : 0);

      outcomeInfo = {
        branchRef: branch.branchRef,
        exitCode: recoveredExitCode,
        timedOut: recoveredTimedOut,
        outputByteLength: outputBytes.byteLength,
        evalVerdict,
        verifiedPassed,
        candidateEligible,
        qualityScoreBps,
      };
      branchOutcomeByRef.set(branch.branchRef, outcomeInfo);
    }

    const branchRecord: SpeculativeBranchRecord = {
      branchRef: branch.branchRef,
      costMicroUsd: actualCostMicroUsd,
      verifiedPassed: autoVerifyConfigured ? outcomeInfo.verifiedPassed : false,
      qualityScoreBps: outcomeInfo.qualityScoreBps,
      attemptedExternalSideEffect: false,
      ...(receipt.reservation_id !== null ? { reservationId: receipt.reservation_id } : {}),
      usageEntryId: receipt.usage_entry_id,
      artifactRef: receipt.artifact_ref,
      outputSha256: receipt.output_sha256,
    };
    branchRecords.push(branchRecord);

    if (outcomeInfo.candidateEligible) {
      candidatePool.push({
        branch,
        receipt,
        costMicroUsd: actualCostMicroUsd,
        qualityScoreBps: outcomeInfo.qualityScoreBps,
      });
    }
  }

  // ============================================================================
  // Phase D: Cap Verification & Non-Impersonating Independent Verification
  // ============================================================================
  const decision = evaluateSpeculativeSandboxCommit({
    sandboxIsolated: true,
    externalSideEffectsBlocked: true,
    rootBudgetCapMicroUsd,
    branches: branchRecords,
  });

  if (!decision.allowed) {
    const denyCode = decision.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'FORBIDDEN';
    const denyReason =
      denyCode === 'BUDGET_EXCEEDED'
        ? 'Speculative branches total settled cost exceeded rootBudgetCapMicroUsd; winner commit aborted after settling all incurred branch costs'
        : decision.reasons.join('; ');
    const usageEntryIds = branchRecords
      .map((b) => b.usageEntryId)
      .filter((id): id is string => id !== undefined);
    await bus.recordDeniedAudit({
      companyId: input.companyId,
      principalId: input.actorPrincipalId,
      operation: 'RouteOrgRequest',
      targetType: 'speculative_execution_run',
      targetId: validStepId,
      reason: denyReason,
      metadata: {
        taskId: validTaskId,
        stepId: validStepId,
        speculationBatchKey,
        code: denyCode,
        reasons: decision.reasons,
        rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
        totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
        usageEntryIds,
      },
    });
    throw new OpcError(denyCode, denyReason, {
      taskId: validTaskId,
      stepId: validStepId,
      speculationBatchKey,
      rootBudgetCapMicroUsd: rootBudgetCapMicroUsd.toString(),
      totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
      usageEntryIds,
    });
  }

  candidatePool.sort((a, b) => {
    if (b.qualityScoreBps !== a.qualityScoreBps) {
      return b.qualityScoreBps - a.qualityScoreBps;
    }
    if (a.costMicroUsd !== b.costMicroUsd) {
      return a.costMicroUsd < b.costMicroUsd ? -1 : 1;
    }
    return a.branch.branchRef < b.branch.branchRef
      ? -1
      : a.branch.branchRef > b.branch.branchRef
        ? 1
        : 0;
  });
  const selectedCandidate = candidatePool[0] ?? null;

  if (selectedCandidate !== null) {
    let effectiveRunId: RunId;
    let effectiveLeaseId: LeaseId;
    let effectiveFencingEpoch: number;
    if (
      suppliedRunId !== undefined &&
      suppliedLeaseId !== undefined &&
      suppliedFencingEpoch !== undefined
    ) {
      effectiveRunId = suppliedRunId;
      effectiveLeaseId = suppliedLeaseId;
      effectiveFencingEpoch = suppliedFencingEpoch;
    } else {
      const claimRes = await claimStep(bus, {
        companyId: input.companyId,
        actorPrincipalId: validProducerId,
        stepId: validStepId,
        idempotencyKey: `spec_claim:${normalizedIdempotencyKey}`,
      });
      effectiveRunId = claimRes.result.runId;
      effectiveLeaseId = claimRes.result.leaseId;
      effectiveFencingEpoch = claimRes.result.fencingEpoch;
    }

    const submitRes = await submitStepOutcome(bus, {
      kind: 'submit_result',
      companyId: input.companyId,
      actorPrincipalId: validProducerId,
      taskId: validTaskId,
      stepId: validStepId,
      runId: effectiveRunId,
      leaseId: effectiveLeaseId,
      fencingEpoch: effectiveFencingEpoch,
      idempotencyKey: `spec_submit:${normalizedIdempotencyKey}:${selectedCandidate.branch.branchRef}`,
      output: {
        speculationBatchKey,
        winnerBranchRef: selectedCandidate.branch.branchRef,
        artifactRef: selectedCandidate.receipt.artifact_ref!,
        outputSha256: selectedCandidate.receipt.output_sha256!,
        usageEntryId: selectedCandidate.receipt.usage_entry_id!,
        costMicroUsd: selectedCandidate.costMicroUsd.toString(),
        qualityScoreBps: selectedCandidate.qualityScoreBps,
      },
    });
    if (submitRes.result.kind !== 'submit_result') {
      throw new OpcError(
        'CONFLICT_CAS',
        'Unexpected submitStepOutcome result kind while committing speculative candidate branch',
        { stepId: validStepId, kind: submitRes.result.kind },
      );
    }
    const pendingStepResultId = submitRes.result.stepResultId;

    // Auto-verify ONLY when BOTH runtimeDeps.trustedVerifierPrincipalId (service) AND
    // runtimeDeps.branchOutputEvaluator are configured!
    if (autoVerifyConfigured && resolvedTrustedVerifierId !== null) {
      const verifyRes = await verifyStep(bus, {
        companyId: input.companyId,
        actorPrincipalId: resolvedTrustedVerifierId,
        stepId: validStepId,
        verdict: 'PASS',
        evidenceRef: `speculative:${speculationBatchKey}:branch:${selectedCandidate.branch.branchRef}:sha256:${selectedCandidate.receipt.output_sha256!}`,
        notes: `Verified winning speculative branch '${selectedCandidate.branch.branchRef}' (artifact=${selectedCandidate.receipt.artifact_ref!})`,
        idempotencyKey: `spec_verify:${normalizedIdempotencyKey}:${selectedCandidate.branch.branchRef}`,
      });
      const winningStepResultId = verifyRes.result.stepResultId;

      const finalExecResult = await executeWithDeniedAudit(
        async (setDeniedAudit) =>
          await bus.execute<SpeculativeExecutionRunRecord>({
            command: 'RouteOrgRequest',
            companyId: input.companyId,
            actorPrincipalId: input.actorPrincipalId,
            idempotencyKey: normalizedIdempotencyKey,
            payload: executeInputPayload,
            resolveAuthContext: async (tx) =>
              await collectNestedCompanyContext(tx.client, tx.companyId, [
                { table: 'opc.task', id: validTaskId },
                { table: 'opc.step', id: validStepId },
                { table: 'opc.step_result', id: winningStepResultId },
              ]),
            handler: async (tx) => {
              const txOut = await persistVerifiedSpeculativeExecutionRunInTx(tx, {
                speculationBatchKey,
                taskId: validTaskId,
                stepId: validStepId,
                sandboxIsolated: true,
                externalSideEffectsBlocked: true,
                rootBudgetCapMicroUsd,
                branches: branchRecords,
                winningStepResultId,
                setDeniedAudit,
              });
              const decorated: SpeculativeExecutionRunRecord = {
                ...txOut.result,
                pendingStepResultId,
                candidateBranchRef: selectedCandidate.branch.branchRef,
                verificationStatus: 'VERIFIED',
              };
              return {
                ...txOut,
                result: decorated,
                receiptResult: serializeForCommandReceipt(
                  decorated,
                ) as SpeculativeExecutionRunRecord,
              };
            },
          }),
        bus,
      );

      if (finalExecResult.replayed) {
        return {
          ...finalExecResult,
          result: reviveSpeculativeExecutionRunRecord(finalExecResult.result),
        };
      }
      return finalExecResult;
    }

    // No server trusted auto-verifier + evaluator configured: stop after PENDING step_result submission
    // so an authenticated human/service verifier can call VerifyStep and finalize via recordSpeculativeExecutionRun.
    const pendingExecResult = await bus.execute<SpeculativeExecutionRunRecord>({
      command: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: normalizedIdempotencyKey,
      payload: executeInputPayload,
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyContext(tx.client, tx.companyId, [
          { table: 'opc.task', id: validTaskId },
          { table: 'opc.step', id: validStepId },
          { table: 'opc.step_result', id: pendingStepResultId },
        ]),
      handler: async (tx) => {
        const usageEntryIds = branchRecords
          .map((b) => b.usageEntryId)
          .filter((id): id is string => id !== undefined);
        const pendingRecord: SpeculativeExecutionRunRecord = {
          speculativeRunId: speculativeRunId(randomUUID()),
          companyId: tx.companyId,
          taskId: validTaskId,
          stepId: validStepId,
          sandboxIsolated: true,
          externalSideEffectsBlocked: true,
          branchCount: branchRecords.length,
          winnerBranchRef: null,
          discardedBranchRefs: branchRecords.map((b) => b.branchRef),
          rootBudgetCapMicroUsd,
          totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd,
          losersMustNotPublish: true,
          branches: branchRecords,
          recordedByPrincipalId: tx.actor.principalId,
          recordedAtIso: tx.nowIso,
          speculationBatchKey,
          winningStepResultId: null,
          pendingStepResultId,
          candidateBranchRef: selectedCandidate.branch.branchRef,
          verificationStatus: 'PENDING_HUMAN_VERIFICATION',
          usageEntryIds,
        };
        return {
          result: pendingRecord,
          receiptResult: serializeForCommandReceipt(
            pendingRecord,
          ) as SpeculativeExecutionRunRecord,
          targetType: 'step_result',
          targetId: pendingStepResultId,
          auditSummary: `Submitted candidate speculative branch '${selectedCandidate.branch.branchRef}' as PENDING step_result ${pendingStepResultId} awaiting independent verification`,
          auditMetadata: {
            taskId: validTaskId,
            stepId: validStepId,
            speculationBatchKey,
            pendingStepResultId,
            candidateBranchRef: selectedCandidate.branch.branchRef,
            usageEntryIds,
            totalBranchesCostMicroUsd: decision.totalBranchesCostMicroUsd.toString(),
          },
        };
      },
    });

    if (pendingExecResult.replayed) {
      return {
        ...pendingExecResult,
        result: reviveSpeculativeExecutionRunRecord(pendingExecResult.result),
      };
    }
    return pendingExecResult;
  }

  // No candidate branch qualified across any executed branch: commit immutable NO_WINNER run.
  const noWinnerResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SpeculativeExecutionRunRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: normalizedIdempotencyKey,
        payload: executeInputPayload,
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          const txOut = await persistVerifiedSpeculativeExecutionRunInTx(tx, {
            speculationBatchKey,
            taskId: validTaskId,
            stepId: validStepId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd,
            branches: branchRecords,
            winningStepResultId: null,
            setDeniedAudit,
          });
          const decorated: SpeculativeExecutionRunRecord = {
            ...txOut.result,
            pendingStepResultId: null,
            candidateBranchRef: null,
            verificationStatus: 'NO_WINNER',
          };
          return {
            ...txOut,
            result: decorated,
            receiptResult: serializeForCommandReceipt(
              decorated,
            ) as SpeculativeExecutionRunRecord,
          };
        },
      }),
    bus,
  );

  if (noWinnerResult.replayed) {
    return {
      ...noWinnerResult,
      result: reviveSpeculativeExecutionRunRecord(noWinnerResult.result),
    };
  }
  return noWinnerResult;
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
