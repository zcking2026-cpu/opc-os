import { createHash, randomUUID } from 'node:crypto';
import {
  CANARY_GUARD_ACTIONS,
  CANARY_ROLLOUT_STATUSES,
  DIAGNOSIS_SEVERITIES,
  EVALUATION_VERDICTS,
  RD_RUNTIME_STATES,
  RELEASE_DECISION_KINDS,
  SYSTEM_PROPOSAL_STATUSES,
  assertCanaryRolloutTransition,
  assertRunTransition,
  assertStepTransition,
  assertSystemProposalTransition,
  evaluateBuildAttestationAndReleaseGate,
  evaluateCanaryRolloutGuard,
  type ActorKind,
  type CanaryGuardAction,
  type CanaryRolloutGuardDecision,
  type CanaryRolloutStatus,
  type DiagnosisSeverity,
  type EvaluationVerdict,
  type RdRuntimeState,
  type ReleaseDecisionKind,
  type RunStatus,
  type StepStatus,
  type SystemProposalStatus,
} from '@opc/domain';
import type { LocalArtifactStore } from '@opc/gateway';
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
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  buildAttestationId,
  canaryRolloutId,
  canonicalizeJson,
  companyId,
  diagnosisFindingId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  releaseDecisionId,
  rollbackLogId,
  systemChangeProposalId,
  type BuildAttestationId,
  type CanaryRolloutId,
  type CompanyId,
  type MicroUsd,
  type PrincipalId,
  type ReleaseDecisionId,
  type RollbackLogId,
  type SystemChangeProposalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import {
  canonicalizeRelativeScopeRef,
  type SystemChangeProposalRecord,
  type SystemRollbackPlan,
} from './self-diagnosis.js';

const FULL_BPS = 10_000;
const PG_INT4_MAX = 2_147_483_647;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const RELEASE_DECISION_KIND_SET: ReadonlySet<string> = new Set(RELEASE_DECISION_KINDS);
const CANARY_ROLLOUT_STATUS_SET: ReadonlySet<string> = new Set(CANARY_ROLLOUT_STATUSES);
const CANARY_GUARD_ACTION_SET: ReadonlySet<string> = new Set(CANARY_GUARD_ACTIONS);
const DIAGNOSIS_SEVERITY_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SEVERITIES);
const SYSTEM_PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set(SYSTEM_PROPOSAL_STATUSES);
const RD_RUNTIME_STATE_SET: ReadonlySet<string> = new Set(RD_RUNTIME_STATES);
const EVALUATION_VERDICT_SET: ReadonlySet<string> = new Set(EVALUATION_VERDICTS);

const TERMINAL_STEP_STATUSES: ReadonlySet<StepStatus> = new Set([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'LOST',
]);
const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'LOST',
]);

const SYSTEM_CHANGE_PROPOSAL_COLUMNS = `
  id, company_id, finding_id, title, base_release, baseline_hash,
  candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json,
  risk_level, evidence_refs_json, target_metrics_json, dependency_closure_hash,
  lineage_complete, cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
  rd_client_request_key, rd_runtime_state, proposer_principal_id,
  implementer_principal_id, status, version, created_at, updated_at
`;

const SYSTEM_RELEASE_DECISION_COLUMNS = `
  id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash,
  scope_ref, decision, proposer_principal_id, implementer_principal_id,
  verifier_principal_id, approver_principal_id, rollout_policy_json,
  full_cost_comparison_json, net_savings_micro_usd, expires_at,
  recorded_at, decision_digest
`;

const CANARY_ROLLOUT_STATE_COLUMNS = `
  id, company_id, proposal_id, release_decision_id, mutex_group,
  current_traffic_bps, traffic_cap_bps, cumulative_cost_micro_usd,
  cost_cap_micro_usd, status, fenced_worker_epoch,
  unresolved_external_effects_count, historical_facts_preserved,
  rollback_reason, version, created_at, updated_at
`;

const CANARY_TELEMETRY_OBSERVATION_COLUMNS = `
  id, company_id, rollout_id, observed_traffic_bps, sample_size,
  observed_passes, unknown_count, error_budget_remaining_bps,
  slo_breached, security_alert, quality_regression,
  incompatible_data_migration, incremental_cost_micro_usd,
  action_taken, recorded_by_principal_id, recorded_at
`;

const ROLLBACK_EXECUTION_LOG_COLUMNS = `
  id, company_id, proposal_id, rollout_id, previous_release_ref,
  data_migration_compatible, fenced_worker_count, fenced_worker_epoch,
  reconcile_refs_json, historical_facts_preserved,
  irreversible_effects_reconciled, executed_by_principal_id,
  reason, recorded_at
`;

const COST_MEASUREMENT_RECORD_COLUMNS = `
  id, company_id, role, scope_ref, target_hash, proposal_id,
  workload_unit_key, sample_size, observation_window_seconds, source_kind,
  direct_execution_micro_usd, maintenance_micro_usd, human_minutes,
  human_minutes_cost_micro_usd, full_cost_micro_usd, evidence_refs_json,
  measurement_digest, recorded_by_principal_id, recorded_at
`;

export const COST_MEASUREMENT_ROLES = ['BASELINE', 'CANDIDATE'] as const;
export type CostMeasurementRole = (typeof COST_MEASUREMENT_ROLES)[number];

export const COST_MEASUREMENT_SOURCE_KINDS = [
  'MEASURED_LEDGER',
  'EXPERIMENT_OUTCOME',
  'HUMAN_FROZEN_BASELINE',
] as const;
export type CostMeasurementSourceKind = (typeof COST_MEASUREMENT_SOURCE_KINDS)[number];

const COST_MEASUREMENT_ROLE_SET: ReadonlySet<string> = new Set(COST_MEASUREMENT_ROLES);
const COST_MEASUREMENT_SOURCE_KIND_SET: ReadonlySet<string> = new Set(COST_MEASUREMENT_SOURCE_KINDS);

// ============================================================================
// Public Input & Record Interfaces
// ============================================================================

export interface SystemRolloutPolicyInput {
  readonly initialTrafficBps?: number | undefined;
  readonly maxStepBps?: number | undefined;
  readonly minObservationSamples?: number | undefined;
  readonly autoRollbackOnSloBreach?: boolean | undefined;
}

export interface CostMeasurementRecordView {
  readonly measurementId: string;
  readonly companyId: CompanyId;
  readonly role: CostMeasurementRole;
  readonly scopeRef: string;
  readonly targetHash: string;
  readonly proposalId: SystemChangeProposalId | null;
  readonly workloadUnitKey: string;
  readonly sampleSize: number;
  readonly observationWindowSeconds: number;
  readonly sourceKind: CostMeasurementSourceKind;
  readonly directExecutionMicroUsd: MicroUsd;
  readonly maintenanceMicroUsd: MicroUsd;
  readonly humanMinutes: number;
  readonly humanMinutesCostMicroUsd: MicroUsd;
  readonly fullCostMicroUsd: MicroUsd;
  readonly evidenceRefs: readonly string[];
  readonly measurementDigest: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RecordCostMeasurementInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly role: CostMeasurementRole;
  readonly scopeRef: string;
  readonly targetHash: string;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly workloadUnitKey: string;
  readonly sampleSize?: number | undefined;
  readonly observationWindowSeconds?: number | undefined;
  readonly sourceKind: CostMeasurementSourceKind;
  readonly maintenanceMicroUsd: MicroUsd;
  readonly humanMinutes: number;
  readonly humanMinutesCostMicroUsd: MicroUsd;
  readonly evidenceRefs: readonly string[];
  readonly usageEntryIds?: readonly string[] | undefined;
  readonly sloSnapshotIds?: readonly string[] | undefined;
  readonly experimentOutcomeIds?: readonly string[] | undefined;
  readonly experimentId?: string | undefined;
  readonly variantId?: string | undefined;
  readonly directExecutionMicroUsd?: MicroUsd | undefined;
}

export interface ListCostMeasurementsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly scopeRef?: string | undefined;
  readonly role?: CostMeasurementRole | undefined;
  readonly targetHash?: string | undefined;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly workloadUnitKey?: string | undefined;
  readonly limit?: number | undefined;
}

export interface IssueSystemReleaseDecisionDeps {
  readonly artifactStore?: LocalArtifactStore | undefined;
}

export interface IssueSystemReleaseDecisionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly decision: ReleaseDecisionKind;
  readonly currentBaselineHash?: string | undefined;
  readonly expiresAtIso: string;
  readonly initialTrafficBps?: number | undefined;
  readonly rolloutPolicy: SystemRolloutPolicyInput;
  readonly baselineMeasurementId?: string | undefined;
  readonly candidateMeasurementId?: string | undefined;
  readonly qualityNonInferior: boolean;
  readonly securityGatesPassed: boolean;
  readonly minRequiredSamples?: number | undefined;
  readonly combinedRegressionAttestationId?: string | undefined;
  readonly attestationRevoked?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface SystemReleaseDecisionRecord {
  readonly decisionId: ReleaseDecisionId;
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly scopeRef: string;
  readonly decision: ReleaseDecisionKind;
  readonly proposerPrincipalId: PrincipalId;
  readonly implementerPrincipalId: PrincipalId;
  readonly verifierPrincipalId: PrincipalId;
  readonly approverPrincipalId: PrincipalId;
  readonly rolloutPolicy: Readonly<Record<string, unknown>>;
  readonly fullCostComparison: Readonly<Record<string, unknown>>;
  readonly netSavingsMicroUsd: MicroUsd;
  readonly expiresAtIso: string;
  readonly recordedAtIso: string;
  readonly decisionDigest: string;
}

export interface CanaryRolloutStateRecord {
  readonly rolloutId: CanaryRolloutId;
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly releaseDecisionId: ReleaseDecisionId;
  readonly mutexGroup: string | null;
  readonly currentTrafficBps: number;
  readonly trafficCapBps: number;
  readonly cumulativeCostMicroUsd: MicroUsd;
  readonly costCapMicroUsd: MicroUsd;
  readonly status: CanaryRolloutStatus;
  readonly fencedWorkerEpoch: bigint;
  readonly unresolvedExternalEffectsCount: number;
  readonly historicalFactsPreserved: boolean;
  readonly rollbackReason: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CanaryTelemetryObservationRecord {
  readonly observationId: string;
  readonly companyId: CompanyId;
  readonly rolloutId: CanaryRolloutId;
  readonly observedTrafficBps: number;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly errorBudgetRemainingBps: number;
  readonly sloBreached: boolean;
  readonly securityAlert: boolean;
  readonly qualityRegression: boolean;
  readonly incompatibleDataMigration: boolean;
  readonly incrementalCostMicroUsd: MicroUsd;
  readonly actionTaken: CanaryGuardAction;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RollbackExecutionLogRecord {
  readonly rollbackLogId: RollbackLogId;
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly rolloutId: CanaryRolloutId;
  readonly previousReleaseRef: string;
  readonly dataMigrationCompatible: boolean;
  readonly fencedWorkerCount: number;
  readonly fencedWorkerEpoch: bigint;
  readonly reconcileRefs: readonly string[];
  readonly historicalFactsPreserved: boolean;
  readonly irreversibleEffectsReconciled: boolean;
  readonly executedByPrincipalId: PrincipalId;
  readonly reason: string;
  readonly recordedAtIso: string;
}

export interface IssueSystemReleaseDecisionResult {
  readonly decision: SystemReleaseDecisionRecord;
  readonly proposal: SystemChangeProposalRecord;
  readonly rollout: CanaryRolloutStateRecord | null;
  readonly rollbackLog: RollbackExecutionLogRecord | null;
  readonly netSavingsMicroUsd: MicroUsd;
}

export interface RecordCanaryTelemetryAndGuardInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly rolloutId: CanaryRolloutId;
  readonly telemetryOnly?: boolean | undefined;
  readonly requestedTrafficBps?: number | undefined;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly errorBudgetRemainingBps: number;
  readonly sloBreached: boolean;
  readonly securityAlert: boolean;
  readonly qualityRegression: boolean;
  readonly incompatibleDataMigration?: boolean | undefined;
  readonly incrementalCostMicroUsd: MicroUsd;
  readonly combinedRegressionAttestationId?: string | undefined;
  readonly reconcileRefs?: readonly string[] | undefined;
  readonly reason?: string | undefined;
}

export interface RecordCanaryTelemetryAndGuardResult {
  readonly observation: CanaryTelemetryObservationRecord;
  readonly rollout: CanaryRolloutStateRecord;
  readonly proposal: SystemChangeProposalRecord;
  readonly guardDecision: CanaryRolloutGuardDecision;
  readonly rollbackLog: RollbackExecutionLogRecord | null;
}

export interface ExecuteManualSystemRollbackInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly rolloutId: CanaryRolloutId;
  readonly reason: string;
  readonly reconcileRefs?: readonly string[] | undefined;
  readonly markIrreversibleReconciled?: boolean | undefined;
}

export interface ExecuteManualSystemRollbackResult {
  readonly rollout: CanaryRolloutStateRecord;
  readonly proposal: SystemChangeProposalRecord;
  readonly rollbackLog: RollbackExecutionLogRecord;
  readonly haltedForIncompatibleMigration: boolean;
}

export interface ListReleaseDecisionsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly decision?: ReleaseDecisionKind | undefined;
  readonly limit?: number | undefined;
}

export interface ListCanaryRolloutsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly status?: CanaryRolloutStatus | undefined;
  readonly mutexGroup?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ListCanaryTelemetryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly rolloutId?: CanaryRolloutId | undefined;
  readonly actionTaken?: CanaryGuardAction | undefined;
  readonly limit?: number | undefined;
}

export interface ListRollbackLogsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly rolloutId?: CanaryRolloutId | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PG16 Row Shapes
// ============================================================================

interface RawSystemChangeProposalRow {
  readonly id: string;
  readonly company_id: string;
  readonly finding_id: string;
  readonly title: string;
  readonly base_release: string;
  readonly baseline_hash: string;
  readonly candidate_hash: string | null;
  readonly diff_digest: string | null;
  readonly scope_ref: string;
  readonly mutex_group: string | null;
  readonly coupled_subsystems_json: unknown;
  readonly risk_level: DiagnosisSeverity;
  readonly evidence_refs_json: unknown;
  readonly target_metrics_json: unknown;
  readonly dependency_closure_hash: string;
  readonly lineage_complete: boolean;
  readonly cost_cap_micro_usd: string | number | bigint;
  readonly traffic_cap_bps: string | number;
  readonly rollback_plan_json: unknown;
  readonly rd_client_request_key: string | null;
  readonly rd_runtime_state: RdRuntimeState;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string;
  readonly status: SystemProposalStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawBuildAttestationGateRow {
  readonly id: string;
  readonly company_id: string;
  readonly proposal_id: string;
  readonly baseline_hash: string;
  readonly candidate_hash: string;
  readonly scope_ref: string;
  readonly candidate_artifact_ref: string | null;
  readonly candidate_artifact_sha256: string | null;
  readonly network_mode: string;
  readonly prod_creds_present: boolean;
  readonly firewall_passed: boolean;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string;
  readonly verifier_principal_id: string;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly verdict: EvaluationVerdict;
  readonly rd_cost_micro_usd: string | number | bigint;
  readonly ci_cost_micro_usd: string | number | bigint;
}

interface RawSystemReleaseDecisionRow {
  readonly id: string;
  readonly company_id: string;
  readonly proposal_id: string;
  readonly attestation_id: string;
  readonly baseline_hash: string;
  readonly candidate_hash: string;
  readonly scope_ref: string;
  readonly decision: ReleaseDecisionKind;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string;
  readonly verifier_principal_id: string;
  readonly approver_principal_id: string;
  readonly rollout_policy_json: unknown;
  readonly full_cost_comparison_json: unknown;
  readonly net_savings_micro_usd: string | number | bigint;
  readonly expires_at: Date | string;
  readonly recorded_at: Date | string;
  readonly decision_digest: string;
}

interface RawCanaryRolloutStateRow {
  readonly id: string;
  readonly company_id: string;
  readonly proposal_id: string;
  readonly release_decision_id: string;
  readonly mutex_group: string | null;
  readonly current_traffic_bps: string | number;
  readonly traffic_cap_bps: string | number;
  readonly cumulative_cost_micro_usd: string | number | bigint;
  readonly cost_cap_micro_usd: string | number | bigint;
  readonly status: CanaryRolloutStatus;
  readonly fenced_worker_epoch: string | number | bigint;
  readonly unresolved_external_effects_count: string | number;
  readonly historical_facts_preserved: boolean;
  readonly rollback_reason: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawCanaryTelemetryObservationRow {
  readonly id: string;
  readonly company_id: string;
  readonly rollout_id: string;
  readonly observed_traffic_bps: string | number;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly error_budget_remaining_bps: string | number;
  readonly slo_breached: boolean;
  readonly security_alert: boolean;
  readonly quality_regression: boolean;
  readonly incompatible_data_migration: boolean;
  readonly incremental_cost_micro_usd: string | number | bigint;
  readonly action_taken: CanaryGuardAction;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawRollbackExecutionLogRow {
  readonly id: string;
  readonly company_id: string;
  readonly proposal_id: string;
  readonly rollout_id: string;
  readonly previous_release_ref: string;
  readonly data_migration_compatible: boolean;
  readonly fenced_worker_count: string | number;
  readonly fenced_worker_epoch: string | number | bigint;
  readonly reconcile_refs_json: unknown;
  readonly historical_facts_preserved: boolean;
  readonly irreversible_effects_reconciled: boolean;
  readonly executed_by_principal_id: string;
  readonly reason: string;
  readonly recorded_at: Date | string;
}

interface RawCostMeasurementRecordRow {
  readonly id: string;
  readonly company_id: string;
  readonly role: CostMeasurementRole;
  readonly scope_ref: string;
  readonly target_hash: string;
  readonly proposal_id: string | null;
  readonly workload_unit_key: string;
  readonly sample_size: string | number;
  readonly observation_window_seconds: string | number;
  readonly source_kind: CostMeasurementSourceKind;
  readonly direct_execution_micro_usd: string | number | bigint;
  readonly maintenance_micro_usd: string | number | bigint;
  readonly human_minutes: string | number;
  readonly human_minutes_cost_micro_usd: string | number | bigint;
  readonly full_cost_micro_usd: string | number | bigint;
  readonly evidence_refs_json: unknown;
  readonly measurement_digest: string;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawCombinedRegressionAttestationRow {
  readonly id: string;
  readonly company_id: string;
  readonly mutex_group: string;
  readonly covered_proposals_json: unknown;
  readonly network_mode: string;
  readonly prod_creds_present: boolean;
  readonly firewall_passed: boolean;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly verdict: string;
  readonly verifier_principal_id: string;
}

// ============================================================================
// Validation, Normalization, Receipt Serialization & Mapping Helpers
// ============================================================================

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoPrototypeKeys(value: unknown, field: string, depth = 0): void {
  if (depth > 64) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds maximum nesting depth`, { field });
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoPrototypeKeys(value[i], `${field}[${i}]`, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(value)) {
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_KEY_SET.has(key.toLowerCase())) {
      throw new OpcError('VALIDATION_ERROR', `${field} contains forbidden key '${key}'`, {
        field,
        key,
      });
    }
    assertNoPrototypeKeys(value[key], `${field}.${key}`, depth + 1);
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character hex SHA-256`, {
      field,
    });
  }
  return value.toLowerCase();
}

function assertBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, { field, value });
  }
  return value;
}

function assertSafeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a safe integer`, { field, value });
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

function assertUnknownNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, {
      field,
      value,
    });
  }
  return assertNonNegativeSafeInt(value, field);
}

function assertNonNegativeMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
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

function assertStringArrayTrimmedNonEmpty(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a non-empty string`, {
        field,
        index: i,
      });
    }
    out.push(assertNonEmptyText(raw, `${field}[${i}]`));
  }
  return out;
}

function parseStrictIsoTimestamp(
  value: unknown,
  field: string,
): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an ISO-8601 timestamp string`, {
      field,
    });
  }
  const trimmed = value.trim();
  const match = STRICT_ISO_WITH_TZ_PATTERN.exec(trimmed);
  if (match === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must be a valid ISO-8601 timestamp with timezone`,
      { field, value },
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day ||
    utcCheck.getUTCHours() !== hour ||
    utcCheck.getUTCMinutes() !== minute ||
    utcCheck.getUTCSeconds() !== second
  ) {
    throw new OpcError('VALIDATION_ERROR', `${field} is not a valid calendar timestamp`, {
      field,
      value,
    });
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new OpcError('VALIDATION_ERROR', `${field} is not a valid calendar timestamp`, {
      field,
      value,
    });
  }
  return { iso: new Date(ms).toISOString(), ms };
}

function parseLimit(value: number | undefined, defaultLimit: number, maxLimit: number): number {
  if (value === undefined) {
    return defaultLimit;
  }
  const valid = assertPositiveSafeInt(value, 'limit');
  if (valid > maxLimit) {
    throw new OpcError('VALIDATION_ERROR', `limit exceeds maximum (${maxLimit})`, {
      limit: valid,
      maxLimit,
    });
  }
  return valid;
}

function normalizeRolloutPolicyInput(rawPolicy: unknown): {
  readonly policyJson: Record<string, unknown>;
  readonly initialTrafficBps: number | undefined;
} {
  if (!isPlainRecord(rawPolicy)) {
    throw new OpcError('VALIDATION_ERROR', 'rolloutPolicy must be a plain object', {
      field: 'rolloutPolicy',
    });
  }
  assertNoPrototypeKeys(rawPolicy, 'rolloutPolicy');

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawPolicy)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  canonicalizeJson(out);

  let initialTrafficBps: number | undefined;
  if (out['initialTrafficBps'] !== undefined) {
    initialTrafficBps = assertBoundedInt(
      out['initialTrafficBps'],
      'rolloutPolicy.initialTrafficBps',
      0,
      FULL_BPS,
    );
  }
  if (out['maxStepBps'] !== undefined) {
    assertBoundedInt(out['maxStepBps'], 'rolloutPolicy.maxStepBps', 1, FULL_BPS);
  }
  if (out['minObservationSamples'] !== undefined) {
    if (typeof out['minObservationSamples'] !== 'number') {
      throw new OpcError(
        'VALIDATION_ERROR',
        'rolloutPolicy.minObservationSamples must be a positive safe integer',
      );
    }
    assertPositiveSafeInt(out['minObservationSamples'], 'rolloutPolicy.minObservationSamples');
  }
  if (out['autoRollbackOnSloBreach'] !== undefined) {
    assertBooleanField(out['autoRollbackOnSloBreach'], 'rolloutPolicy.autoRollbackOnSloBreach');
  }

  return {
    policyJson: out,
    initialTrafficBps,
  };
}

function mapCostMeasurementRow(row: RawCostMeasurementRecordRow): CostMeasurementRecordView {
  return {
    measurementId: row.id,
    companyId: companyId(row.company_id),
    role: assertValidEnum<CostMeasurementRole>(
      row.role,
      COST_MEASUREMENT_ROLE_SET,
      'cost_measurement_record.role',
    ),
    scopeRef: row.scope_ref,
    targetHash: row.target_hash,
    proposalId: row.proposal_id !== null ? systemChangeProposalId(row.proposal_id) : null,
    workloadUnitKey: row.workload_unit_key,
    sampleSize: parseSafeIntColumn(row.sample_size, 'cost_measurement_record.sample_size'),
    observationWindowSeconds: parseSafeIntColumn(
      row.observation_window_seconds,
      'cost_measurement_record.observation_window_seconds',
    ),
    sourceKind: assertValidEnum<CostMeasurementSourceKind>(
      row.source_kind,
      COST_MEASUREMENT_SOURCE_KIND_SET,
      'cost_measurement_record.source_kind',
    ),
    directExecutionMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.direct_execution_micro_usd,
        'cost_measurement_record.direct_execution_micro_usd',
      ),
    ),
    maintenanceMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.maintenance_micro_usd, 'cost_measurement_record.maintenance_micro_usd'),
    ),
    humanMinutes: parseSafeIntColumn(row.human_minutes, 'cost_measurement_record.human_minutes'),
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.human_minutes_cost_micro_usd,
        'cost_measurement_record.human_minutes_cost_micro_usd',
      ),
    ),
    fullCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.full_cost_micro_usd, 'cost_measurement_record.full_cost_micro_usd'),
    ),
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    measurementDigest: row.measurement_digest,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'cost_measurement_record.recorded_at').iso,
  };
}

function reviveCostMeasurementRecord(record: CostMeasurementRecordView): CostMeasurementRecordView {
  return {
    ...record,
    directExecutionMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.directExecutionMicroUsd, 'costMeasurement.directExecutionMicroUsd'),
    ),
    maintenanceMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.maintenanceMicroUsd, 'costMeasurement.maintenanceMicroUsd'),
    ),
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.humanMinutesCostMicroUsd, 'costMeasurement.humanMinutesCostMicroUsd'),
    ),
    fullCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.fullCostMicroUsd, 'costMeasurement.fullCostMicroUsd'),
    ),
  };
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
    if (v !== undefined) {
      out[k] = serializeForCommandReceipt(v);
    }
  }
  return out;
}

function reviveBigInt(raw: unknown, field: string): bigint {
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

function mapRollbackPlanFromJson(raw: unknown): SystemRollbackPlan {
  const rec = parseJsonRecord(raw);
  const previousReleaseRef =
    typeof rec['previousReleaseRef'] === 'string' ? rec['previousReleaseRef'] : '';
  const dataMigrationCompatible =
    typeof rec['dataMigrationCompatible'] === 'boolean' ? rec['dataMigrationCompatible'] : false;
  const reconcileNotes =
    typeof rec['reconcileNotes'] === 'string' ? rec['reconcileNotes'] : undefined;
  return {
    previousReleaseRef,
    dataMigrationCompatible,
    ...(reconcileNotes !== undefined ? { reconcileNotes } : {}),
  };
}

function mapSystemProposalRow(row: RawSystemChangeProposalRow): SystemChangeProposalRecord {
  return {
    proposalId: systemChangeProposalId(row.id),
    companyId: companyId(row.company_id),
    findingId: diagnosisFindingId(row.finding_id),
    title: row.title,
    baseRelease: row.base_release,
    baselineHash: row.baseline_hash,
    candidateHash: row.candidate_hash,
    diffDigest: row.diff_digest,
    scopeRef: row.scope_ref,
    mutexGroup: row.mutex_group,
    coupledSubsystems: parseJsonStringArray(row.coupled_subsystems_json),
    riskLevel: assertValidEnum<DiagnosisSeverity>(
      row.risk_level,
      DIAGNOSIS_SEVERITY_SET,
      'system_change_proposal.risk_level',
    ),
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    targetMetrics: parseJsonRecord(row.target_metrics_json),
    dependencyClosureHash: row.dependency_closure_hash,
    lineageComplete: row.lineage_complete,
    costCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.cost_cap_micro_usd, 'system_change_proposal.cost_cap_micro_usd'),
    ),
    trafficCapBps: parseSafeIntColumn(row.traffic_cap_bps, 'system_change_proposal.traffic_cap_bps'),
    rollbackPlan: mapRollbackPlanFromJson(row.rollback_plan_json),
    rdClientRequestKey: row.rd_client_request_key,
    rdRuntimeState: assertValidEnum<RdRuntimeState>(
      row.rd_runtime_state,
      RD_RUNTIME_STATE_SET,
      'system_change_proposal.rd_runtime_state',
    ),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    implementerPrincipalId: principalId(row.implementer_principal_id),
    status: assertValidEnum<SystemProposalStatus>(
      row.status,
      SYSTEM_PROPOSAL_STATUS_SET,
      'system_change_proposal.status',
    ),
    version: parseSafeIntColumn(row.version, 'system_change_proposal.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'system_change_proposal.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'system_change_proposal.updated_at').iso,
  };
}

function mapReleaseDecisionRow(row: RawSystemReleaseDecisionRow): SystemReleaseDecisionRecord {
  return {
    decisionId: releaseDecisionId(row.id),
    companyId: companyId(row.company_id),
    proposalId: systemChangeProposalId(row.proposal_id),
    attestationId: buildAttestationId(row.attestation_id),
    baselineHash: row.baseline_hash,
    candidateHash: row.candidate_hash,
    scopeRef: row.scope_ref,
    decision: assertValidEnum<ReleaseDecisionKind>(
      row.decision,
      RELEASE_DECISION_KIND_SET,
      'system_release_decision.decision',
    ),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    implementerPrincipalId: principalId(row.implementer_principal_id),
    verifierPrincipalId: principalId(row.verifier_principal_id),
    approverPrincipalId: principalId(row.approver_principal_id),
    rolloutPolicy: parseJsonRecord(row.rollout_policy_json),
    fullCostComparison: parseJsonRecord(row.full_cost_comparison_json),
    netSavingsMicroUsd: microUsd(
      parseBigIntColumn(row.net_savings_micro_usd, 'system_release_decision.net_savings_micro_usd'),
    ),
    expiresAtIso: parseTimestampColumn(row.expires_at, 'system_release_decision.expires_at').iso,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'system_release_decision.recorded_at').iso,
    decisionDigest: row.decision_digest,
  };
}

function mapCanaryRolloutRow(row: RawCanaryRolloutStateRow): CanaryRolloutStateRecord {
  return {
    rolloutId: canaryRolloutId(row.id),
    companyId: companyId(row.company_id),
    proposalId: systemChangeProposalId(row.proposal_id),
    releaseDecisionId: releaseDecisionId(row.release_decision_id),
    mutexGroup: row.mutex_group,
    currentTrafficBps: parseSafeIntColumn(
      row.current_traffic_bps,
      'canary_rollout_state.current_traffic_bps',
    ),
    trafficCapBps: parseSafeIntColumn(
      row.traffic_cap_bps,
      'canary_rollout_state.traffic_cap_bps',
    ),
    cumulativeCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.cumulative_cost_micro_usd,
        'canary_rollout_state.cumulative_cost_micro_usd',
      ),
    ),
    costCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.cost_cap_micro_usd, 'canary_rollout_state.cost_cap_micro_usd'),
    ),
    status: assertValidEnum<CanaryRolloutStatus>(
      row.status,
      CANARY_ROLLOUT_STATUS_SET,
      'canary_rollout_state.status',
    ),
    fencedWorkerEpoch: parseBigIntColumn(
      row.fenced_worker_epoch,
      'canary_rollout_state.fenced_worker_epoch',
    ),
    unresolvedExternalEffectsCount: parseSafeIntColumn(
      row.unresolved_external_effects_count,
      'canary_rollout_state.unresolved_external_effects_count',
    ),
    historicalFactsPreserved: row.historical_facts_preserved,
    rollbackReason: row.rollback_reason,
    version: parseSafeIntColumn(row.version, 'canary_rollout_state.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'canary_rollout_state.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'canary_rollout_state.updated_at').iso,
  };
}

function mapCanaryTelemetryRow(
  row: RawCanaryTelemetryObservationRow,
): CanaryTelemetryObservationRecord {
  return {
    observationId: row.id,
    companyId: companyId(row.company_id),
    rolloutId: canaryRolloutId(row.rollout_id),
    observedTrafficBps: parseSafeIntColumn(
      row.observed_traffic_bps,
      'canary_telemetry_observation.observed_traffic_bps',
    ),
    sampleSize: parseSafeIntColumn(row.sample_size, 'canary_telemetry_observation.sample_size'),
    observedPasses: parseSafeIntColumn(
      row.observed_passes,
      'canary_telemetry_observation.observed_passes',
    ),
    unknownCount: parseSafeIntColumn(
      row.unknown_count,
      'canary_telemetry_observation.unknown_count',
    ),
    errorBudgetRemainingBps: parseSafeIntColumn(
      row.error_budget_remaining_bps,
      'canary_telemetry_observation.error_budget_remaining_bps',
    ),
    sloBreached: row.slo_breached,
    securityAlert: row.security_alert,
    qualityRegression: row.quality_regression,
    incompatibleDataMigration: row.incompatible_data_migration,
    incrementalCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.incremental_cost_micro_usd,
        'canary_telemetry_observation.incremental_cost_micro_usd',
      ),
    ),
    actionTaken: assertValidEnum<CanaryGuardAction>(
      row.action_taken,
      CANARY_GUARD_ACTION_SET,
      'canary_telemetry_observation.action_taken',
    ),
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'canary_telemetry_observation.recorded_at')
      .iso,
  };
}

function mapRollbackLogRow(row: RawRollbackExecutionLogRow): RollbackExecutionLogRecord {
  return {
    rollbackLogId: rollbackLogId(row.id),
    companyId: companyId(row.company_id),
    proposalId: systemChangeProposalId(row.proposal_id),
    rolloutId: canaryRolloutId(row.rollout_id),
    previousReleaseRef: row.previous_release_ref,
    dataMigrationCompatible: row.data_migration_compatible,
    fencedWorkerCount: parseSafeIntColumn(
      row.fenced_worker_count,
      'rollback_execution_log.fenced_worker_count',
    ),
    fencedWorkerEpoch: parseBigIntColumn(
      row.fenced_worker_epoch,
      'rollback_execution_log.fenced_worker_epoch',
    ),
    reconcileRefs: parseJsonStringArray(row.reconcile_refs_json),
    historicalFactsPreserved: row.historical_facts_preserved,
    irreversibleEffectsReconciled: row.irreversible_effects_reconciled,
    executedByPrincipalId: principalId(row.executed_by_principal_id),
    reason: row.reason,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'rollback_execution_log.recorded_at').iso,
  };
}

function reviveSystemProposalRecord(record: SystemChangeProposalRecord): SystemChangeProposalRecord {
  return {
    ...record,
    costCapMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.costCapMicroUsd, 'proposal.costCapMicroUsd'),
    ),
  };
}

function reviveReleaseDecisionRecord(
  record: SystemReleaseDecisionRecord,
): SystemReleaseDecisionRecord {
  return {
    ...record,
    netSavingsMicroUsd: microUsd(
      reviveBigInt(record.netSavingsMicroUsd, 'decision.netSavingsMicroUsd'),
    ),
  };
}

function reviveCanaryRolloutRecord(record: CanaryRolloutStateRecord): CanaryRolloutStateRecord {
  return {
    ...record,
    cumulativeCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.cumulativeCostMicroUsd, 'rollout.cumulativeCostMicroUsd'),
    ),
    costCapMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.costCapMicroUsd, 'rollout.costCapMicroUsd'),
    ),
    fencedWorkerEpoch: reviveBigInt(record.fencedWorkerEpoch, 'rollout.fencedWorkerEpoch'),
  };
}

function reviveCanaryTelemetryRecord(
  record: CanaryTelemetryObservationRecord,
): CanaryTelemetryObservationRecord {
  return {
    ...record,
    incrementalCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.incrementalCostMicroUsd, 'observation.incrementalCostMicroUsd'),
    ),
  };
}

function reviveRollbackLogRecord(record: RollbackExecutionLogRecord): RollbackExecutionLogRecord {
  return {
    ...record,
    fencedWorkerEpoch: reviveBigInt(record.fencedWorkerEpoch, 'rollbackLog.fencedWorkerEpoch'),
  };
}

function reviveIssueReleaseDecisionResult(
  res: IssueSystemReleaseDecisionResult,
): IssueSystemReleaseDecisionResult {
  return {
    decision: reviveReleaseDecisionRecord(res.decision),
    proposal: reviveSystemProposalRecord(res.proposal),
    rollout: res.rollout !== null ? reviveCanaryRolloutRecord(res.rollout) : null,
    rollbackLog: res.rollbackLog !== null ? reviveRollbackLogRecord(res.rollbackLog) : null,
    netSavingsMicroUsd: microUsd(reviveBigInt(res.netSavingsMicroUsd, 'netSavingsMicroUsd')),
  };
}

function reviveRecordCanaryTelemetryResult(
  res: RecordCanaryTelemetryAndGuardResult,
): RecordCanaryTelemetryAndGuardResult {
  return {
    observation: reviveCanaryTelemetryRecord(res.observation),
    rollout: reviveCanaryRolloutRecord(res.rollout),
    proposal: reviveSystemProposalRecord(res.proposal),
    guardDecision: res.guardDecision,
    rollbackLog: res.rollbackLog !== null ? reviveRollbackLogRecord(res.rollbackLog) : null,
  };
}

function reviveExecuteManualRollbackResult(
  res: ExecuteManualSystemRollbackResult,
): ExecuteManualSystemRollbackResult {
  return {
    rollout: reviveCanaryRolloutRecord(res.rollout),
    proposal: reviveSystemProposalRecord(res.proposal),
    rollbackLog: reviveRollbackLogRecord(res.rollbackLog),
    haltedForIncompatibleMigration: res.haltedForIncompatibleMigration,
  };
}

// ============================================================================
// Transaction Helpers (Denied Audit, Tenant Isolation, Fencing & XI-15 Refs)
// ============================================================================

async function executeWithDeniedAudit<TResult>(
  fn: (setDeniedAudit: (entry: DeniedAuditEntry) => void) => Promise<CommandExecutionResult<TResult>>,
  bus: CommandBus,
  onCaught?: (error: unknown) => DeniedAuditEntry | null,
): Promise<CommandExecutionResult<TResult>> {
  let deniedAuditEntry: DeniedAuditEntry | null = null;
  try {
    return await fn((entry) => {
      deniedAuditEntry = entry;
    });
  } catch (error) {
    const finalEntry = wasDeniedAuditRecorded(error)
      ? null
      : (deniedAuditEntry ?? onCaught?.(error) ?? null);
    if (finalEntry !== null) {
      await bus.recordDeniedAudit(finalEntry);
    }
    throw error;
  }
}

type CanaryTenantTable =
  | 'opc.system_change_proposal'
  | 'opc.build_attestation'
  | 'opc.canary_rollout_state'
  | 'opc.cost_measurement_record'
  | 'opc.combined_regression_attestation'
  | 'opc.usage_entry'
  | 'opc.slo_observation_snapshot'
  | 'opc.experiment'
  | 'opc.experiment_variant'
  | 'opc.experiment_outcome';

interface TenantRefCheck {
  readonly table: CanaryTenantTable;
  readonly id: string | null | undefined;
}

async function collectNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantRefCheck[],
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds: CompanyId[] = [];
  for (const ref of refs) {
    if (ref.id === undefined || ref.id === null || !UUID_PATTERN.test(ref.id)) {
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

async function collectLiveUnknownExternalEffectsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<{ readonly count: number; readonly refs: readonly string[] }> {
  const attemptRes = await client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.dispatch_attempt
     WHERE company_id = $1
       AND status = 'UNKNOWN'
     ORDER BY created_at ASC, id ASC`,
    [targetCompanyId],
  );
  const ticketRes = await client.query<{ readonly id: string }>(
    `SELECT t.id
     FROM opc.agent_request_ticket t
     WHERE t.company_id = $1
       AND t.state = 'UNKNOWN'
       AND NOT EXISTS (
         SELECT 1
         FROM opc.dispatch_attempt da
         WHERE da.company_id = t.company_id
           AND da.ticket_id = t.id
       )
     ORDER BY t.queued_at ASC, t.id ASC`,
    [targetCompanyId],
  );

  const refs: string[] = [];
  for (const row of attemptRes.rows) {
    refs.push(`dispatch_attempt:${row.id}`);
  }
  for (const row of ticketRes.rows) {
    refs.push(`agent_request_ticket:${row.id}`);
  }
  return {
    count: refs.length,
    refs,
  };
}

/**
 * Atomically fences active worker leases (`opc.lease` & `opc.compute_lease`) during rollback
 * or migration halt while preserving all historical facts (`XI-15`).
 */
async function fenceActiveWorkersForCanaryInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  nowIso: string,
): Promise<number> {
  let fencedCount = 0;

  // 1. Fence active kernel execution leases in canonical order: task -> step -> run -> lease
  const leaseRefs = (
    await client.query<{
      readonly id: string;
      readonly task_id: string;
      readonly step_id: string;
      readonly run_id: string;
    }>(
      `SELECT id, task_id, step_id, run_id
       FROM opc.lease
       WHERE company_id = $1
         AND active = true
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;

  if (leaseRefs.length > 0) {
    const taskIds = [...new Set(leaseRefs.map((r) => r.task_id))].sort();
    const stepIds = [...new Set(leaseRefs.map((r) => r.step_id))].sort();
    const runIds = [...new Set(leaseRefs.map((r) => r.run_id))].sort();
    const leaseIds = leaseRefs.map((r) => r.id).sort();

    await client.query(
      `SELECT id FROM opc.task WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [targetCompanyId, taskIds],
    );
    const stepRows = (
      await client.query<{ readonly id: string; readonly status: StepStatus }>(
        `SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
        [targetCompanyId, stepIds],
      )
    ).rows;
    const runRows = (
      await client.query<{
        readonly id: string;
        readonly step_id: string | null;
        readonly status: RunStatus;
      }>(
        `SELECT id, step_id, status FROM opc.run WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
        [targetCompanyId, runIds],
      )
    ).rows;
    await client.query(
      `SELECT id FROM opc.lease WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [targetCompanyId, leaseIds],
    );

    const fencedLeaseRes = await client.query<{
      readonly id: string;
      readonly step_id: string;
      readonly run_id: string;
    }>(
      `UPDATE opc.lease
       SET active = false,
           revoked = true,
           released_at = COALESCE(released_at, $3::timestamptz)
       WHERE company_id = $1
         AND id = ANY($2::uuid[])
         AND active = true
       RETURNING id, step_id, run_id`,
      [targetCompanyId, leaseIds, nowIso],
    );
    fencedCount += fencedLeaseRes.rows.length;

    const fencedStepIdSet = new Set(fencedLeaseRes.rows.map((r) => r.step_id));
    const fencedRunIdSet = new Set(fencedLeaseRes.rows.map((r) => r.run_id));
    const resetStepIdSet = new Set<string>();

    for (const s of stepRows) {
      if (!fencedStepIdSet.has(s.id) || TERMINAL_STEP_STATUSES.has(s.status)) {
        continue;
      }
      if (s.status === 'LEASED' || s.status === 'RUNNING') {
        assertStepTransition(s.status, 'RETRY_READY');
        resetStepIdSet.add(s.id);
        await client.query(
          `UPDATE opc.step
           SET status = 'RETRY_READY',
               epoch = epoch + 1,
               version = version + 1,
               updated_at = $3::timestamptz
           WHERE company_id = $1 AND id = $2`,
          [targetCompanyId, s.id, nowIso],
        );
      } else {
        await client.query(
          `UPDATE opc.step
           SET epoch = epoch + 1,
               version = version + 1,
               updated_at = $3::timestamptz
           WHERE company_id = $1 AND id = $2`,
          [targetCompanyId, s.id, nowIso],
        );
      }
    }

    for (const r of runRows) {
      if (TERMINAL_RUN_STATUSES.has(r.status)) {
        continue;
      }
      if (!fencedRunIdSet.has(r.id) && (r.step_id === null || !resetStepIdSet.has(r.step_id))) {
        continue;
      }
      assertRunTransition(r.status, 'LOST');
      await client.query(
        `UPDATE opc.run
         SET status = 'LOST',
             ended_at = COALESCE(ended_at, $3::timestamptz),
             version = version + 1,
             updated_at = $3::timestamptz
         WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, r.id, nowIso],
      );
    }
  }

  // 2. Fence active M6 compute leases as UNKNOWN_DISCONNECTED while preserving pool holds
  //    until releaseComputeLease reconciles with verified host releaseEvidenceRef (LIFE-06-04).
  const computeLeaseRefs = (
    await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.compute_lease
       WHERE company_id = $1
         AND state = 'ACTIVE'
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;

  if (computeLeaseRefs.length > 0) {
    const computeLeaseIds = computeLeaseRefs.map((r) => r.id).sort();

    await client.query(
      `SELECT id FROM opc.compute_lease WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [targetCompanyId, computeLeaseIds],
    );

    const fencedComputeRes = await client.query<{ readonly id: string }>(
      `UPDATE opc.compute_lease
       SET state = 'UNKNOWN_DISCONNECTED',
           lease_epoch = lease_epoch + 1,
           updated_at = $3::timestamptz
       WHERE company_id = $1
         AND id = ANY($2::uuid[])
         AND state = 'ACTIVE'
       RETURNING id`,
      [targetCompanyId, computeLeaseIds, nowIso],
    );
    fencedCount += fencedComputeRes.rows.length;
  }

  return fencedCount;
}

async function insertRollbackExecutionLogInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly proposalId: SystemChangeProposalId;
    readonly rolloutId: CanaryRolloutId;
    readonly previousReleaseRef: string;
    readonly dataMigrationCompatible: boolean;
    readonly fencedWorkerCount: number;
    readonly fencedWorkerEpoch: bigint;
    readonly reconcileRefs: readonly string[];
    readonly irreversibleEffectsReconciled: boolean;
    readonly executedByPrincipalId: PrincipalId;
    readonly reason: string;
    readonly recordedAtIso: string;
  },
): Promise<RollbackExecutionLogRecord> {
  const validPrevRef = assertNonEmptyText(
    params.previousReleaseRef,
    'rollbackPlan.previousReleaseRef',
  );
  const validReason = assertNonEmptyText(params.reason, 'rollback.reason');
  const logId = rollbackLogId(randomUUID());

  const res = await client.query<RawRollbackExecutionLogRow>(
    `INSERT INTO opc.rollback_execution_log (
       id, company_id, proposal_id, rollout_id, previous_release_ref,
       data_migration_compatible, fenced_worker_count, fenced_worker_epoch,
       reconcile_refs_json, historical_facts_preserved,
       irreversible_effects_reconciled, executed_by_principal_id,
       reason, recorded_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8,
       $9::jsonb, true,
       $10, $11,
       $12, $13::timestamptz
     )
     RETURNING ${ROLLBACK_EXECUTION_LOG_COLUMNS}`,
    [
      logId,
      params.companyId,
      params.proposalId,
      params.rolloutId,
      validPrevRef,
      params.dataMigrationCompatible,
      params.fencedWorkerCount,
      params.fencedWorkerEpoch.toString(),
      canonicalizeJson([...params.reconcileRefs]),
      params.irreversibleEffectsReconciled,
      params.executedByPrincipalId,
      validReason,
      params.recordedAtIso,
    ],
  );

  return mapRollbackLogRow(res.rows[0]!);
}

interface RawSystemScopeBaselineRow {
  readonly company_id: string;
  readonly scope_ref: string;
  readonly current_baseline_hash: string;
  readonly active_proposal_id: string | null;
  readonly active_release_ref: string;
  readonly previous_baseline_hash: string | null;
  readonly previous_release_ref: string | null;
  readonly previous_proposal_id: string | null;
  readonly active_artifact_ref: string | null;
  readonly active_artifact_sha256: string | null;
  readonly scope_halted: boolean;
  readonly version: string | number;
}

interface OverlappingMutexRolloutRef {
  readonly rolloutId: string;
  readonly proposalId: string;
  readonly candidateHash: string | null;
}

const COST_EVIDENCE_UUID_TABLE_MAP: Readonly<Record<string, string>> = {
  usage_entry: 'opc.usage_entry',
  slo_snapshot: 'opc.slo_observation_snapshot',
  operation_window: 'opc.operation_window',
  experiment_outcome: 'opc.experiment_outcome',
  experiment_arm_execution: 'opc.experiment_arm_execution',
  experiment: 'opc.experiment',
  commercial_fact: 'opc.commercial_fact',
  artifact_version: 'opc.artifact_version',
  artifact: 'opc.artifact_version',
  approval: 'opc.approval',
  approval_record: 'opc.approval',
  task: 'opc.task',
  run: 'opc.run',
  step: 'opc.step',
  step_result: 'opc.step_result',
  tech_debt: 'opc.tech_debt_item',
  tech_debt_item: 'opc.tech_debt_item',
  execution_experience: 'opc.execution_experience',
  self_diagnosis_finding: 'opc.self_diagnosis_finding',
  diagnosis_finding: 'opc.self_diagnosis_finding',
  system_change_proposal: 'opc.system_change_proposal',
  build_attestation: 'opc.build_attestation',
  audit_log: 'opc.audit_log',
  outbox_event: 'opc.outbox_event',
  recovery_drill: 'opc.recovery_drill',
  backup_snapshot: 'opc.backup_snapshot',
};

function rejectRemovedInputFields(rawInput: unknown, forbiddenFields: readonly string[]): void {
  if (!isPlainRecord(rawInput)) {
    return;
  }
  for (const field of forbiddenFields) {
    if (Object.hasOwn(rawInput, field) && rawInput[field] !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Caller-supplied '${field}' is no longer accepted; server derives this value from authoritative PostgreSQL records`,
        { field },
      );
    }
  }
}

function assertOptionalUuidArray(raw: unknown, field: string): readonly string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of UUID strings`, { field });
  }
  const dedup: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const valid = assertUuidString(raw[i], `${field}[${i}]`);
    const lower = valid.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      dedup.push(valid);
    }
  }
  return dedup;
}

function extractPrefixedUuidEvidenceRefs(
  evidenceRefs: readonly string[],
  prefix: string,
): readonly string[] {
  const fullPrefix = `${prefix}:`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ref of evidenceRefs) {
    if (!ref.toLowerCase().startsWith(fullPrefix)) {
      continue;
    }
    const candidate = ref.slice(fullPrefix.length).trim();
    if (UUID_PATTERN.test(candidate)) {
      const lower = candidate.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        out.push(candidate);
      }
    }
  }
  return out;
}

interface RestoreScopeBaselineResult {
  readonly restored: boolean;
  readonly scopeHalted: boolean;
  readonly restoredBaselineHash: string | null;
  readonly restoredProposalId: string | null;
}

/**
 * Quarantine-safe rollback resolution on `opc.system_scope_baseline` (`B4 F-003` + `B4 F-010`).
 * Verifies ownership under `FOR UPDATE` + `version` CAS (preventing non-owner rollbacks from
 * clobbering newer healthy active baselines), walks `opc.system_scope_baseline_history` in
 * `ORDER BY sequence_no DESC` skipping any quarantined proposal/rollout/hash, restores the
 * newest eligible non-quarantined predecessor, or sets `scope_halted = true` and halts active
 * canary rollouts on that scope when no eligible predecessor exists.
 */
async function restoreScopeBaselineIfOwnerInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  scopeRef: string,
  proposalId: string,
  candidateHash: string | null,
): Promise<RestoreScopeBaselineResult> {
  const res = await client.query<{
    readonly current_baseline_hash: string;
    readonly active_proposal_id: string | null;
    readonly scope_halted: boolean;
    readonly version: string | number;
  }>(
    `SELECT current_baseline_hash, active_proposal_id, scope_halted, version
     FROM opc.system_scope_baseline
     WHERE company_id = $1 AND scope_ref = $2
     FOR UPDATE`,
    [targetCompanyId, scopeRef],
  );
  const row = res.rows[0];
  if (row === undefined || row.active_proposal_id === null) {
    return {
      restored: false,
      scopeHalted: row?.scope_halted === true,
      restoredBaselineHash: null,
      restoredProposalId: null,
    };
  }

  const activeProposalId = row.active_proposal_id;
  const ownerMatched = activeProposalId.toLowerCase() === proposalId.toLowerCase();
  if (!ownerMatched) {
    const activeQuarantineRes = await client.query<{ readonly is_quarantined: boolean }>(
      `SELECT (
         COALESCE(p.status, '') = 'QUARANTINED'
         OR EXISTS (
           SELECT 1
           FROM opc.canary_rollout_state crs
           WHERE crs.company_id = $1
             AND crs.proposal_id = $2
             AND crs.status = 'QUARANTINED'
         )
         OR EXISTS (
           SELECT 1
           FROM opc.system_change_proposal pq
           WHERE pq.company_id = $1
             AND pq.scope_ref = $3
             AND pq.candidate_hash = $4
             AND pq.status = 'QUARANTINED'
         )
       ) AS is_quarantined
       FROM opc.system_change_proposal p
       WHERE p.company_id = $1 AND p.id = $2`,
      [targetCompanyId, activeProposalId, scopeRef, row.current_baseline_hash],
    );
    if (activeQuarantineRes.rows[0]?.is_quarantined !== true) {
      return {
        restored: false,
        scopeHalted: row.scope_halted,
        restoredBaselineHash: null,
        restoredProposalId: null,
      };
    }
  }

  const excludedProposalId = ownerMatched ? proposalId : activeProposalId;
  const excludedCandidateHash = ownerMatched
    ? (candidateHash ?? row.current_baseline_hash)
    : row.current_baseline_hash;
  const expectedVersion = parseSafeIntColumn(row.version, 'system_scope_baseline.version');

  const eligibleRes = await client.query<{
    readonly baseline_hash: string;
    readonly release_ref: string;
    readonly proposal_id: string | null;
    readonly artifact_ref: string | null;
    readonly artifact_sha256: string | null;
  }>(
    `SELECT h.baseline_hash, h.release_ref, h.proposal_id, h.artifact_ref, h.artifact_sha256
     FROM opc.system_scope_baseline_history h
     LEFT JOIN opc.system_change_proposal p
       ON p.company_id = h.company_id
      AND p.id = h.proposal_id
     WHERE h.company_id = $1
       AND h.scope_ref = $2
       AND h.proposal_id IS DISTINCT FROM $3::uuid
       AND h.proposal_id IS DISTINCT FROM $5::uuid
       AND h.baseline_hash <> $4
       AND ($6::text IS NULL OR h.baseline_hash <> $6)
       AND (
         h.proposal_id IS NULL
         OR (
           p.status IS NOT NULL
           AND p.status <> 'QUARANTINED'
           AND NOT EXISTS (
             SELECT 1
             FROM opc.canary_rollout_state crs_h
             WHERE crs_h.company_id = h.company_id
               AND crs_h.proposal_id = h.proposal_id
               AND crs_h.status = 'QUARANTINED'
           )
         )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM opc.system_change_proposal p_q
         WHERE p_q.company_id = h.company_id
           AND p_q.scope_ref = h.scope_ref
           AND p_q.candidate_hash = h.baseline_hash
           AND p_q.status = 'QUARANTINED'
       )
       AND NOT EXISTS (
         SELECT 1
         FROM opc.canary_rollout_state crs_q
         JOIN opc.system_change_proposal p_r
           ON p_r.company_id = crs_q.company_id
          AND p_r.id = crs_q.proposal_id
         WHERE crs_q.company_id = h.company_id
           AND p_r.scope_ref = h.scope_ref
           AND p_r.candidate_hash = h.baseline_hash
           AND crs_q.status = 'QUARANTINED'
       )
     ORDER BY h.sequence_no DESC
     LIMIT 2`,
    [
      targetCompanyId,
      scopeRef,
      excludedProposalId,
      excludedCandidateHash,
      proposalId,
      candidateHash,
    ],
  );

  const prev = eligibleRes.rows[0];
  if (prev !== undefined) {
    const priorPrev = eligibleRes.rows[1] ?? null;
    const updRes = await client.query<{ readonly version: string | number }>(
      `UPDATE opc.system_scope_baseline
       SET current_baseline_hash = $3,
           active_release_ref = $4,
           active_proposal_id = $5,
           active_artifact_ref = $6,
           active_artifact_sha256 = $7,
           previous_baseline_hash = $8,
           previous_release_ref = $9,
           previous_proposal_id = $10,
           scope_halted = false,
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND scope_ref = $2
         AND active_proposal_id = $11
         AND version = $12
       RETURNING version`,
      [
        targetCompanyId,
        scopeRef,
        prev.baseline_hash,
        prev.release_ref,
        prev.proposal_id,
        prev.artifact_ref,
        prev.artifact_sha256,
        priorPrev?.baseline_hash ?? null,
        priorPrev?.release_ref ?? null,
        priorPrev?.proposal_id ?? null,
        activeProposalId,
        expectedVersion,
      ],
    );
    return {
      restored: updRes.rows.length > 0,
      scopeHalted: false,
      restoredBaselineHash: prev.baseline_hash,
      restoredProposalId: prev.proposal_id,
    };
  }

  // No eligible non-quarantined predecessor remains: fail closed by halting scope and non-terminal canaries
  const haltRes = await client.query<{ readonly version: string | number }>(
    `UPDATE opc.system_scope_baseline
     SET active_proposal_id = NULL,
         active_artifact_ref = NULL,
         active_artifact_sha256 = NULL,
         previous_baseline_hash = NULL,
         previous_release_ref = NULL,
         previous_proposal_id = NULL,
         scope_halted = true,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1
       AND scope_ref = $2
       AND active_proposal_id = $3
       AND version = $4
     RETURNING version`,
    [targetCompanyId, scopeRef, activeProposalId, expectedVersion],
  );

  if (haltRes.rows.length > 0) {
    const activeCanaryRows = await client.query<{ readonly id: string }>(
      `SELECT crs.id
       FROM opc.canary_rollout_state crs
       JOIN opc.system_change_proposal scp
         ON scp.company_id = crs.company_id
        AND scp.id = crs.proposal_id
       WHERE crs.company_id = $1
         AND scp.scope_ref = $2
         AND crs.status IN ('CANARY_ACTIVE', 'EXPANDING')
       ORDER BY crs.id ASC
       FOR UPDATE OF crs`,
      [targetCompanyId, scopeRef],
    );
    if (activeCanaryRows.rows.length > 0) {
      await client.query(
        `UPDATE opc.canary_rollout_state
         SET status = 'HALTED_MIGRATION',
             current_traffic_bps = 0,
             fenced_worker_epoch = fenced_worker_epoch + 1,
             rollback_reason = COALESCE(rollback_reason, 'scope_halted_no_eligible_predecessor'),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1
           AND id = ANY($2::uuid[])
           AND status IN ('CANARY_ACTIVE', 'EXPANDING')`,
        [targetCompanyId, activeCanaryRows.rows.map((r) => r.id)],
      );
    }
  }

  return {
    restored: false,
    scopeHalted: true,
    restoredBaselineHash: null,
    restoredProposalId: null,
  };
}

async function loadOverlappingMutexRolloutsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  mutexGroup: string,
  excludeProposalId: string,
): Promise<readonly OverlappingMutexRolloutRef[]> {
  const res = await client.query<{
    readonly rollout_id: string;
    readonly proposal_id: string;
    readonly candidate_hash: string | null;
  }>(
    `SELECT crs.id AS rollout_id, crs.proposal_id, scp.candidate_hash
     FROM opc.canary_rollout_state crs
     JOIN opc.system_change_proposal scp
       ON scp.company_id = crs.company_id
      AND scp.id = crs.proposal_id
     WHERE crs.company_id = $1
       AND crs.mutex_group = $2
       AND crs.proposal_id <> $3
       AND crs.status IN ('CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION')
     ORDER BY crs.id ASC
     FOR SHARE OF crs`,
    [targetCompanyId, mutexGroup, excludeProposalId],
  );
  return res.rows.map((row) => ({
    rolloutId: row.rollout_id,
    proposalId: row.proposal_id,
    candidateHash: row.candidate_hash,
  }));
}

async function verifyCombinedRegressionAttestationInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly attestationId: string;
    readonly expectedMutexGroup: string;
    readonly requiredProposals: readonly {
      readonly proposalId: string;
      readonly candidateHash: string | null;
    }[];
    readonly audit: {
      readonly principalId: PrincipalId;
      readonly operation: 'PublishCapability' | 'RouteOrgRequest';
      readonly targetType: 'system_change_proposal' | 'canary_rollout_state';
      readonly targetId: string;
    };
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<RawCombinedRegressionAttestationRow> {
  const res = await client.query<
    RawCombinedRegressionAttestationRow & { readonly verifier_kind: ActorKind }
  >(
    `SELECT cra.id, cra.company_id, cra.mutex_group, cra.covered_proposals_json,
            cra.network_mode, cra.prod_creds_present, cra.firewall_passed,
            cra.sample_size, cra.observed_passes, cra.unknown_count,
            cra.verdict, cra.verifier_principal_id, p.kind AS verifier_kind
     FROM opc.combined_regression_attestation cra
     JOIN opc.principal p
       ON p.company_id = cra.company_id
      AND p.id = cra.verifier_principal_id
     WHERE cra.company_id = $1 AND cra.id = $2`,
    [params.companyId, params.attestationId],
  );
  const row = res.rows[0];
  const denyAndThrow = (
    code: 'FORBIDDEN' | 'CONFLICT_CAS',
    reason: string,
    extra: Record<string, unknown> = {},
  ): never => {
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.audit.principalId,
      operation: params.audit.operation,
      targetType: params.audit.targetType,
      targetId: params.audit.targetId,
      reason,
      metadata: {
        combinedRegressionAttestationId: params.attestationId,
        expectedMutexGroup: params.expectedMutexGroup,
        ...extra,
      },
    });
    throw new OpcError(code, reason, {
      combinedRegressionAttestationId: params.attestationId,
      expectedMutexGroup: params.expectedMutexGroup,
      ...extra,
    });
  };

  if (row === undefined) {
    return denyAndThrow(
      'FORBIDDEN',
      `Combined regression attestation '${params.attestationId}' not found in tenant`,
    );
  }
  if (row.verifier_kind === 'agent') {
    return denyAndThrow(
      'FORBIDDEN',
      'Combined regression attestation verifier principal cannot be kind agent',
    );
  }
  if (row.mutex_group !== params.expectedMutexGroup) {
    return denyAndThrow(
      'CONFLICT_CAS',
      `Combined regression attestation mutexGroup '${row.mutex_group}' does not match '${params.expectedMutexGroup}'`,
      { attestationMutexGroup: row.mutex_group },
    );
  }
  const sampleSize = parseSafeIntColumn(row.sample_size, 'combined_regression_attestation.sample_size');
  const observedPasses = parseSafeIntColumn(
    row.observed_passes,
    'combined_regression_attestation.observed_passes',
  );
  const unknownCount = parseSafeIntColumn(
    row.unknown_count,
    'combined_regression_attestation.unknown_count',
  );
  if (
    row.verdict !== 'PASS' ||
    !row.firewall_passed ||
    row.network_mode !== 'none' ||
    row.prod_creds_present !== false ||
    unknownCount !== 0 ||
    sampleSize <= 0 ||
    observedPasses <= 0 ||
    observedPasses > sampleSize
  ) {
    return denyAndThrow('FORBIDDEN', 'Combined regression attestation did not cleanly pass sandbox CI gates', {
      verdict: row.verdict,
      firewallPassed: row.firewall_passed,
      networkMode: row.network_mode,
      prodCredsPresent: row.prod_creds_present,
      sampleSize,
      observedPasses,
      unknownCount,
    });
  }

  if (!Array.isArray(row.covered_proposals_json)) {
    return denyAndThrow('FORBIDDEN', 'Combined regression attestation covered_proposals_json is malformed');
  }
  const coveredMap = new Map<string, string>();
  for (const item of row.covered_proposals_json) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawPropId = item['proposalId'];
    const rawCandHash = item['candidateHash'];
    if (
      typeof rawPropId !== 'string' ||
      !UUID_PATTERN.test(rawPropId) ||
      typeof rawCandHash !== 'string' ||
      !SHA256_HEX_PATTERN.test(rawCandHash)
    ) {
      continue;
    }
    const key = rawPropId.toLowerCase();
    const hashLower = rawCandHash.toLowerCase();
    const existingHash = coveredMap.get(key);
    if (existingHash !== undefined && existingHash !== hashLower) {
      return denyAndThrow(
        'CONFLICT_CAS',
        `Combined regression attestation contains conflicting candidateHash entries for proposal '${rawPropId}'`,
      );
    }
    coveredMap.set(key, hashLower);
  }

  const missingOrStale: string[] = [];
  for (const reqProp of params.requiredProposals) {
    const reqHash = reqProp.candidateHash?.toLowerCase() ?? null;
    const coveredHash = coveredMap.get(reqProp.proposalId.toLowerCase());
    if (reqHash === null || coveredHash === undefined || coveredHash !== reqHash) {
      missingOrStale.push(reqProp.proposalId);
    }
  }
  if (missingOrStale.length > 0) {
    return denyAndThrow(
      'CONFLICT_CAS',
      'Combined regression attestation is stale or partial and does not cover all live overlapping mutex candidates',
      { missingOrStaleProposalIds: missingOrStale },
    );
  }

  return row;
}

async function verifyCostEvidenceRefsInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly scopeRef: string;
    readonly rawScopeRef: string;
    readonly evidenceRefs: readonly string[];
    readonly requireAllVerified: boolean;
  },
): Promise<{ readonly valid: boolean; readonly rejectedRefs: readonly string[] }> {
  const rejectedRefs: string[] = [];

  for (const ref of params.evidenceRefs) {
    const colonIdx = ref.indexOf(':');
    if (colonIdx <= 0) {
      if (params.requireAllVerified) {
        rejectedRefs.push(ref);
      }
      continue;
    }

    const prefix = ref.slice(0, colonIdx).toLowerCase();
    const suffix = ref.slice(colonIdx + 1).trim();
    if (suffix.length === 0) {
      rejectedRefs.push(ref);
      continue;
    }

    if (prefix === 'system_scope_baseline') {
      const normalizedSuffix = canonicalizeRelativeScopeRef(suffix);
      if (normalizedSuffix !== params.scopeRef && suffix !== params.rawScopeRef) {
        rejectedRefs.push(ref);
        continue;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.system_scope_baseline
         WHERE company_id = $1 AND scope_ref = $2
         LIMIT 1`,
        [params.companyId, params.scopeRef],
      );
      if (res.rows.length === 0) {
        rejectedRefs.push(ref);
      }
      continue;
    }

    const targetTable = COST_EVIDENCE_UUID_TABLE_MAP[prefix];
    if (targetTable !== undefined) {
      if (!UUID_PATTERN.test(suffix)) {
        rejectedRefs.push(ref);
        continue;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists FROM ${targetTable} WHERE company_id = $1 AND id = $2 LIMIT 1`,
        [params.companyId, suffix],
      );
      if (res.rows.length === 0) {
        rejectedRefs.push(ref);
      }
      continue;
    }

    if (params.requireAllVerified) {
      rejectedRefs.push(ref);
    }
  }

  return {
    valid: rejectedRefs.length === 0,
    rejectedRefs,
  };
}

function matchesNormalizedScopeCandidate(
  candidate: string | null | undefined,
  normalizedScopeRef: string,
  rawScopeRef: string,
): boolean {
  if (candidate === null || candidate === undefined) {
    return false;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed === normalizedScopeRef || trimmed === rawScopeRef) {
    return true;
  }
  try {
    return canonicalizeRelativeScopeRef(trimmed) === normalizedScopeRef;
  } catch {
    return false;
  }
}

function computeDerivedObservationWindowSeconds(
  minStartMs: number | null,
  maxEndMs: number | null,
): number {
  if (minStartMs === null || maxEndMs === null || maxEndMs <= minStartMs) {
    return 1;
  }
  const spanSeconds = Math.ceil((maxEndMs - minStartMs) / 1000);
  return Math.max(1, Math.min(PG_INT4_MAX, spanSeconds));
}

async function resolveMeasuredCohortCostAndSampleInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly role: CostMeasurementRole;
    readonly sourceKind: 'MEASURED_LEDGER' | 'EXPERIMENT_OUTCOME';
    readonly targetHash: string;
    readonly proposalId: SystemChangeProposalId | null;
    readonly workloadUnitKey: string;
    readonly requestedSampleSize: number | undefined;
    readonly requestedObservationWindowSeconds: number | undefined;
    readonly usageEntryIds: readonly string[];
    readonly sloSnapshotIds: readonly string[];
    readonly experimentOutcomeIds: readonly string[];
    readonly experimentId: string | undefined;
    readonly variantId: string | undefined;
    readonly actorPrincipalId: PrincipalId;
    readonly scopeRef: string;
    readonly rawScopeRef: string;
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<{
  readonly directExecutionMicroUsd: MicroUsd;
  readonly sampleSize: number;
  readonly observationWindowSeconds: number;
  readonly derivedRefs: readonly string[];
}> {
  const derivedRefs: string[] = [];
  const denyCohort = (
    code: 'FORBIDDEN' | 'CONFLICT_CAS' | 'VALIDATION_ERROR',
    reason: string,
    extra: Record<string, unknown> = {},
  ): never => {
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: 'PublishCapability',
      targetType: 'cost_measurement_record',
      targetId: params.proposalId ?? params.scopeRef,
      reason,
      metadata: {
        action: 'record_cost_measurement',
        role: params.role,
        sourceKind: params.sourceKind,
        scopeRef: params.scopeRef,
        targetHash: params.targetHash,
        proposalId: params.proposalId,
        workloadUnitKey: params.workloadUnitKey,
        ...extra,
      },
    });
    throw new OpcError(code, reason, {
      role: params.role,
      sourceKind: params.sourceKind,
      scopeRef: params.scopeRef,
      ...extra,
    });
  };

  if (params.sourceKind === 'MEASURED_LEDGER') {
    if (params.usageEntryIds.length === 0) {
      return denyCohort(
        'VALIDATION_ERROR',
        'MEASURED_LEDGER cost measurement requires non-empty usageEntryIds',
      );
    }
    if (params.role === 'CANDIDATE' && params.sloSnapshotIds.length > 0) {
      return denyCohort(
        'FORBIDDEN',
        'Unattributed sloSnapshotIds cannot be used for CANDIDATE MEASURED_LEDGER cost derivation',
        { sloSnapshotIds: params.sloSnapshotIds },
      );
    }

    const usageRes = await client.query<{
      readonly usage_entry_id: string;
      readonly usage_amount: string | number | bigint;
      readonly usage_task_id: string | null;
      readonly usage_step_id: string | null;
      readonly usage_business_scope: string | null;
      readonly usage_executed_release_hash: string | null;
      readonly usage_metadata_json: unknown;
      readonly usage_created_at: Date | string;
      readonly run_id: string | null;
      readonly run_task_id: string | null;
      readonly run_step_id: string | null;
      readonly run_canary_proposal_id: string | null;
      readonly run_executed_release_hash: string | null;
      readonly run_started_at: Date | string | null;
      readonly run_ended_at: Date | string | null;
      readonly step_capability_ref: string | null;
      readonly task_business_scope: string | null;
      readonly task_metadata_json: unknown;
      readonly rollout_proposal_id: string | null;
    }>(
      `SELECT
         ue.id AS usage_entry_id,
         ue.amount AS usage_amount,
         ue.task_id AS usage_task_id,
         ue.step_id AS usage_step_id,
         ue.business_scope AS usage_business_scope,
         ue.executed_release_hash AS usage_executed_release_hash,
         ue.metadata_json AS usage_metadata_json,
         ue.created_at AS usage_created_at,
         r.id AS run_id,
         r.task_id AS run_task_id,
         r.step_id AS run_step_id,
         r.canary_proposal_id AS run_canary_proposal_id,
         r.executed_release_hash AS run_executed_release_hash,
         r.started_at AS run_started_at,
         r.ended_at AS run_ended_at,
         s.capability_ref AS step_capability_ref,
         t.business_scope AS task_business_scope,
         t.metadata_json AS task_metadata_json,
         crs.proposal_id AS rollout_proposal_id
       FROM opc.usage_entry ue
       LEFT JOIN LATERAL (
         SELECT r_cand.*
         FROM opc.run r_cand
         WHERE r_cand.company_id = ue.company_id
           AND (
             (
               (ue.metadata_json->>'runId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND r_cand.id = (ue.metadata_json->>'runId')::uuid
             )
             OR (
               NOT COALESCE((ue.metadata_json->>'runId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
               AND ue.step_id IS NOT NULL
               AND r_cand.step_id = ue.step_id
             )
           )
         ORDER BY
           CASE
             WHEN ue.executed_release_hash IS NOT NULL
              AND r_cand.executed_release_hash = ue.executed_release_hash THEN 0
             ELSE 1
           END,
           r_cand.attempt_no DESC,
           r_cand.updated_at DESC,
           r_cand.id DESC
         LIMIT 1
       ) r ON true
       LEFT JOIN opc.step s
         ON s.company_id = ue.company_id
        AND s.id = COALESCE(ue.step_id, r.step_id)
       LEFT JOIN opc.task t
         ON t.company_id = ue.company_id
        AND t.id = COALESCE(ue.task_id, r.task_id, s.task_id)
       LEFT JOIN opc.canary_rollout_state crs
         ON crs.company_id = r.company_id
        AND crs.id = r.canary_rollout_id
       WHERE ue.company_id = $1
         AND ue.id = ANY($2::uuid[])`,
      [params.companyId, [...params.usageEntryIds]],
    );
    if (usageRes.rows.length !== params.usageEntryIds.length) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'One or more usageEntryIds do not exist within this company',
      );
    }

    let totalMicroUsd = 0n;
    const distinctRunIds = new Set<string>();
    let minStartMs: number | null = null;
    let maxEndMs: number | null = null;

    for (const row of usageRes.rows) {
      if (row.run_id === null) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' does not belong to a verified opc.run`,
          { usageEntryId: row.usage_entry_id },
        );
      }
      if (
        (row.usage_step_id !== null &&
          row.run_step_id !== null &&
          row.usage_step_id.toLowerCase() !== row.run_step_id.toLowerCase()) ||
        (row.usage_task_id !== null &&
          row.run_task_id !== null &&
          row.usage_task_id.toLowerCase() !== row.run_task_id.toLowerCase())
      ) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' step/task provenance conflicts with linked run '${row.run_id}'`,
          { usageEntryId: row.usage_entry_id, runId: row.run_id },
        );
      }

      const scopeMatched =
        matchesNormalizedScopeCandidate(row.step_capability_ref, params.scopeRef, params.rawScopeRef) ||
        matchesNormalizedScopeCandidate(row.task_business_scope, params.scopeRef, params.rawScopeRef) ||
        matchesNormalizedScopeCandidate(
          row.usage_business_scope,
          params.scopeRef,
          params.rawScopeRef,
        );
      if (!scopeMatched) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' scope does not match '${params.scopeRef}'`,
          {
            usageEntryId: row.usage_entry_id,
            stepCapabilityRef: row.step_capability_ref,
            taskBusinessScope: row.task_business_scope,
            usageBusinessScope: row.usage_business_scope,
          },
        );
      }

      if (
        row.usage_executed_release_hash !== null &&
        row.run_executed_release_hash !== null &&
        row.usage_executed_release_hash.toLowerCase() !==
          row.run_executed_release_hash.toLowerCase()
      ) {
        return denyCohort(
          'CONFLICT_CAS',
          `Usage entry '${row.usage_entry_id}' executed_release_hash conflicts with run '${row.run_id}' executed_release_hash`,
          {
            usageEntryId: row.usage_entry_id,
            runId: row.run_id,
            usageReleaseHash: row.usage_executed_release_hash,
            runReleaseHash: row.run_executed_release_hash,
          },
        );
      }

      const effectiveReleaseHash =
        row.usage_executed_release_hash ?? row.run_executed_release_hash;
      if (effectiveReleaseHash === null) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' and run '${row.run_id}' lack explicit executed_release_hash provenance`,
          { usageEntryId: row.usage_entry_id, runId: row.run_id },
        );
      }
      if (effectiveReleaseHash.toLowerCase() !== params.targetHash.toLowerCase()) {
        return denyCohort(
          'CONFLICT_CAS',
          `Usage entry '${row.usage_entry_id}' executed_release_hash '${effectiveReleaseHash}' does not match measurement targetHash '${params.targetHash}'`,
          {
            usageEntryId: row.usage_entry_id,
            runId: row.run_id,
            actualReleaseHash: effectiveReleaseHash,
          },
        );
      }

      if (params.role === 'CANDIDATE') {
        if (
          row.run_canary_proposal_id !== null &&
          row.rollout_proposal_id !== null &&
          row.run_canary_proposal_id.toLowerCase() !== row.rollout_proposal_id.toLowerCase()
        ) {
          return denyCohort(
            'FORBIDDEN',
            `Run '${row.run_id}' has conflicting canary_proposal_id vs rollout proposal_id`,
            { usageEntryId: row.usage_entry_id, runId: row.run_id },
          );
        }
        const effectiveProposalId = row.run_canary_proposal_id ?? row.rollout_proposal_id;
        if (
          effectiveProposalId === null ||
          params.proposalId === null ||
          effectiveProposalId.toLowerCase() !== params.proposalId.toLowerCase()
        ) {
          return denyCohort(
            'FORBIDDEN',
            `CANDIDATE usage entry '${row.usage_entry_id}' run '${row.run_id}' is not attributed to proposal '${String(params.proposalId)}'`,
            {
              usageEntryId: row.usage_entry_id,
              runId: row.run_id,
              runProposalId: effectiveProposalId,
            },
          );
        }
      }

      const usageMeta = isPlainRecord(row.usage_metadata_json) ? row.usage_metadata_json : {};
      const taskMeta = isPlainRecord(row.task_metadata_json) ? row.task_metadata_json : {};
      const rawUsageRunId = usageMeta['runId'];
      if (
        rawUsageRunId !== undefined &&
        rawUsageRunId !== null &&
        (typeof rawUsageRunId !== 'string' ||
          rawUsageRunId.toLowerCase() !== row.run_id.toLowerCase())
      ) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' metadata runId '${String(rawUsageRunId)}' conflicts with linked run '${row.run_id}'`,
          { usageEntryId: row.usage_entry_id, runId: row.run_id, metaRunId: rawUsageRunId },
        );
      }
      const usageWorkload = usageMeta['workloadUnitKey'];
      if (
        usageWorkload !== undefined &&
        usageWorkload !== null &&
        usageWorkload !== params.workloadUnitKey
      ) {
        return denyCohort(
          'FORBIDDEN',
          `Usage entry '${row.usage_entry_id}' metadata workloadUnitKey '${String(usageWorkload)}' does not match '${params.workloadUnitKey}'`,
          { usageEntryId: row.usage_entry_id, actualWorkloadUnitKey: usageWorkload },
        );
      }
      const taskWorkload = taskMeta['workloadUnitKey'];
      if (
        taskWorkload !== undefined &&
        taskWorkload !== null &&
        taskWorkload !== params.workloadUnitKey
      ) {
        return denyCohort(
          'FORBIDDEN',
          `Task for usage entry '${row.usage_entry_id}' workloadUnitKey '${String(taskWorkload)}' does not match '${params.workloadUnitKey}'`,
          { usageEntryId: row.usage_entry_id, actualWorkloadUnitKey: taskWorkload },
        );
      }

      distinctRunIds.add(row.run_id);
      totalMicroUsd += parseBigIntColumn(row.usage_amount, 'usage_entry.amount');

      const createdMs = parseTimestampColumn(row.usage_created_at, 'usage_entry.created_at').ms;
      const startMs =
        row.run_started_at !== null
          ? parseTimestampColumn(row.run_started_at, 'run.started_at').ms
          : createdMs;
      const rawEndMs =
        row.run_ended_at !== null
          ? parseTimestampColumn(row.run_ended_at, 'run.ended_at').ms
          : createdMs;
      const endMs = rawEndMs >= startMs ? rawEndMs : startMs;
      minStartMs = minStartMs === null || startMs < minStartMs ? startMs : minStartMs;
      maxEndMs = maxEndMs === null || endMs > maxEndMs ? endMs : maxEndMs;

      derivedRefs.push(`usage_entry:${row.usage_entry_id}`);
      derivedRefs.push(`run:${row.run_id}`);
    }

    if (params.sloSnapshotIds.length > 0) {
      const sloRes = await client.query<{
        readonly id: string;
        readonly cold_start_cost_micro_usd: string | number | bigint;
        readonly reuse_cost_micro_usd: string | number | bigint;
        readonly window_business_scope: string;
      }>(
        `SELECT sos.id,
                sos.cold_start_cost_micro_usd,
                sos.reuse_cost_micro_usd,
                ow.business_scope AS window_business_scope
         FROM opc.slo_observation_snapshot sos
         JOIN opc.operation_window ow
           ON ow.company_id = sos.company_id
          AND ow.id = sos.window_id
         WHERE sos.company_id = $1
           AND sos.id = ANY($2::uuid[])`,
        [params.companyId, [...params.sloSnapshotIds]],
      );
      if (sloRes.rows.length !== params.sloSnapshotIds.length) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'One or more sloSnapshotIds do not exist within this company',
        );
      }
      for (const row of sloRes.rows) {
        if (
          !matchesNormalizedScopeCandidate(
            row.window_business_scope,
            params.scopeRef,
            params.rawScopeRef,
          )
        ) {
          return denyCohort(
            'FORBIDDEN',
            `SLO snapshot '${row.id}' operation_window.business_scope '${row.window_business_scope}' does not match '${params.scopeRef}'`,
            { sloSnapshotId: row.id, windowBusinessScope: row.window_business_scope },
          );
        }
        totalMicroUsd +=
          parseBigIntColumn(
            row.cold_start_cost_micro_usd,
            'slo_observation_snapshot.cold_start_cost_micro_usd',
          ) +
          parseBigIntColumn(
            row.reuse_cost_micro_usd,
            'slo_observation_snapshot.reuse_cost_micro_usd',
          );
        derivedRefs.push(`slo_snapshot:${row.id}`);
      }
    }

    if (totalMicroUsd < 0n) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Derived MEASURED_LEDGER directExecutionMicroUsd cannot be negative (${totalMicroUsd.toString()})`,
      );
    }

    const derivedSampleSize = distinctRunIds.size;
    if (
      params.requestedSampleSize !== undefined &&
      params.requestedSampleSize !== derivedSampleSize
    ) {
      return denyCohort(
        'FORBIDDEN',
        `Requested sampleSize (${params.requestedSampleSize}) does not match DB-derived distinct run count (${derivedSampleSize})`,
        {
          requestedSampleSize: params.requestedSampleSize,
          derivedSampleSize,
        },
      );
    }

    const derivedSpanSeconds = computeDerivedObservationWindowSeconds(minStartMs, maxEndMs);
    if (
      params.requestedObservationWindowSeconds !== undefined &&
      params.requestedObservationWindowSeconds > derivedSpanSeconds
    ) {
      return denyCohort(
        'FORBIDDEN',
        `Requested observationWindowSeconds (${params.requestedObservationWindowSeconds}) exceeds verified DB cohort span (${derivedSpanSeconds}s)`,
        {
          requestedObservationWindowSeconds: params.requestedObservationWindowSeconds,
          derivedObservationWindowSeconds: derivedSpanSeconds,
        },
      );
    }

    return {
      directExecutionMicroUsd: nonNegativeMicroUsd(totalMicroUsd),
      sampleSize: derivedSampleSize,
      observationWindowSeconds:
        params.requestedObservationWindowSeconds ?? derivedSpanSeconds,
      derivedRefs: [...new Set(derivedRefs)],
    };
  }

  // sourceKind === 'EXPERIMENT_OUTCOME'
  interface JoinedExperimentOutcomeRow {
    readonly eo_id: string;
    readonly execution_id: string | null;
    readonly eae_id: string | null;
    readonly eae_target_release_hash: string | null;
    readonly eae_proposal_id: string | null;
    readonly eae_scope_ref: string | null;
    readonly eae_workload_unit_key: string | null;
    readonly eae_direct_inference_micro_usd: string | number | bigint | null;
    readonly eae_embedding_micro_usd: string | number | bigint | null;
    readonly eae_tool_sandbox_micro_usd: string | number | bigint | null;
    readonly eae_retry_failure_micro_usd: string | number | bigint | null;
    readonly eae_verification_micro_usd: string | number | bigint | null;
    readonly eae_recorded_at: Date | string | null;
  }

  let outcomeRows: JoinedExperimentOutcomeRow[];

  if (params.experimentOutcomeIds.length > 0) {
    const res = await client.query<JoinedExperimentOutcomeRow>(
      `SELECT
         eo.id AS eo_id,
         eo.execution_id,
         eae.id AS eae_id,
         eae.target_release_hash AS eae_target_release_hash,
         eae.proposal_id AS eae_proposal_id,
         eae.scope_ref AS eae_scope_ref,
         eae.workload_unit_key AS eae_workload_unit_key,
         eae.direct_inference_micro_usd AS eae_direct_inference_micro_usd,
         eae.embedding_micro_usd AS eae_embedding_micro_usd,
         eae.tool_sandbox_micro_usd AS eae_tool_sandbox_micro_usd,
         eae.retry_failure_micro_usd AS eae_retry_failure_micro_usd,
         eae.verification_micro_usd AS eae_verification_micro_usd,
         eae.recorded_at AS eae_recorded_at
       FROM opc.experiment_outcome eo
       LEFT JOIN opc.experiment_arm_execution eae
         ON eae.company_id = eo.company_id
        AND eae.id = eo.execution_id
       WHERE eo.company_id = $1
         AND eo.id = ANY($2::uuid[])
         AND ($3::uuid IS NULL OR eo.experiment_id = $3)
         AND ($4::uuid IS NULL OR eo.variant_id = $4)`,
      [
        params.companyId,
        [...params.experimentOutcomeIds],
        params.experimentId ?? null,
        params.variantId ?? null,
      ],
    );
    if (res.rows.length !== params.experimentOutcomeIds.length) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'One or more experimentOutcomeIds do not exist or do not match the specified experiment/variant',
      );
    }
    outcomeRows = res.rows;
  } else {
    const varRes = await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.experiment_variant
       WHERE company_id = $1 AND experiment_id = $2 AND id = $3`,
      [params.companyId, params.experimentId!, params.variantId!],
    );
    if (varRes.rows.length === 0) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'Experiment variant not found or access denied',
      );
    }
    const res = await client.query<JoinedExperimentOutcomeRow>(
      `SELECT
         eo.id AS eo_id,
         eo.execution_id,
         eae.id AS eae_id,
         eae.target_release_hash AS eae_target_release_hash,
         eae.proposal_id AS eae_proposal_id,
         eae.scope_ref AS eae_scope_ref,
         eae.workload_unit_key AS eae_workload_unit_key,
         eae.direct_inference_micro_usd AS eae_direct_inference_micro_usd,
         eae.embedding_micro_usd AS eae_embedding_micro_usd,
         eae.tool_sandbox_micro_usd AS eae_tool_sandbox_micro_usd,
         eae.retry_failure_micro_usd AS eae_retry_failure_micro_usd,
         eae.verification_micro_usd AS eae_verification_micro_usd,
         eae.recorded_at AS eae_recorded_at
       FROM opc.experiment_outcome eo
       LEFT JOIN opc.experiment_arm_execution eae
         ON eae.company_id = eo.company_id
        AND eae.id = eo.execution_id
       WHERE eo.company_id = $1
         AND eo.experiment_id = $2
         AND eo.variant_id = $3
       ORDER BY eo.created_at ASC, eo.id ASC`,
      [params.companyId, params.experimentId!, params.variantId!],
    );
    outcomeRows = res.rows;
    if (outcomeRows.length === 0) {
      return denyCohort(
        'FORBIDDEN',
        'Experiment variant has zero recorded outcomes with execution provenance',
        {
          experimentId: params.experimentId,
          variantId: params.variantId,
        },
      );
    }
  }

  const verifiedExecutions = new Map<string, { readonly cost: bigint; readonly recordedMs: number }>();
  for (const row of outcomeRows) {
    if (row.execution_id === null || row.eae_id === null || row.eae_recorded_at === null) {
      return denyCohort(
        'FORBIDDEN',
        `Experiment outcome '${row.eo_id}' lacks verified experiment_arm_execution provenance`,
        { experimentOutcomeId: row.eo_id },
      );
    }
    if (!matchesNormalizedScopeCandidate(row.eae_scope_ref, params.scopeRef, params.rawScopeRef)) {
      return denyCohort(
        'FORBIDDEN',
        `Experiment execution '${row.eae_id}' scope_ref '${String(row.eae_scope_ref)}' does not match '${params.scopeRef}'`,
        {
          experimentOutcomeId: row.eo_id,
          executionId: row.eae_id,
          actualScopeRef: row.eae_scope_ref,
        },
      );
    }
    if (row.eae_target_release_hash === null) {
      return denyCohort(
        'FORBIDDEN',
        `Experiment execution '${row.eae_id}' lacks target_release_hash attribution`,
        { experimentOutcomeId: row.eo_id, executionId: row.eae_id },
      );
    }
    if (row.eae_target_release_hash.toLowerCase() !== params.targetHash.toLowerCase()) {
      return denyCohort(
        'CONFLICT_CAS',
        `Experiment execution '${row.eae_id}' target_release_hash '${row.eae_target_release_hash}' does not match '${params.targetHash}'`,
        {
          experimentOutcomeId: row.eo_id,
          executionId: row.eae_id,
          actualReleaseHash: row.eae_target_release_hash,
        },
      );
    }
    if (params.role === 'CANDIDATE') {
      if (
        row.eae_proposal_id === null ||
        params.proposalId === null ||
        row.eae_proposal_id.toLowerCase() !== params.proposalId.toLowerCase()
      ) {
        return denyCohort(
          'FORBIDDEN',
          `Experiment execution '${row.eae_id}' proposal_id '${String(row.eae_proposal_id)}' does not match '${String(params.proposalId)}'`,
          {
            experimentOutcomeId: row.eo_id,
            executionId: row.eae_id,
            actualProposalId: row.eae_proposal_id,
          },
        );
      }
    }
    if (
      row.eae_workload_unit_key !== null &&
      row.eae_workload_unit_key !== params.workloadUnitKey
    ) {
      return denyCohort(
        'FORBIDDEN',
        `Experiment execution '${row.eae_id}' workload_unit_key '${row.eae_workload_unit_key}' does not match '${params.workloadUnitKey}'`,
        {
          experimentOutcomeId: row.eo_id,
          executionId: row.eae_id,
          actualWorkloadUnitKey: row.eae_workload_unit_key,
        },
      );
    }

    if (!verifiedExecutions.has(row.eae_id)) {
      const execCost =
        parseBigIntColumn(
          row.eae_direct_inference_micro_usd!,
          'experiment_arm_execution.direct_inference_micro_usd',
        ) +
        parseBigIntColumn(
          row.eae_embedding_micro_usd!,
          'experiment_arm_execution.embedding_micro_usd',
        ) +
        parseBigIntColumn(
          row.eae_tool_sandbox_micro_usd!,
          'experiment_arm_execution.tool_sandbox_micro_usd',
        ) +
        parseBigIntColumn(
          row.eae_retry_failure_micro_usd!,
          'experiment_arm_execution.retry_failure_micro_usd',
        ) +
        parseBigIntColumn(
          row.eae_verification_micro_usd!,
          'experiment_arm_execution.verification_micro_usd',
        );
      const recordedMs = parseTimestampColumn(
        row.eae_recorded_at,
        'experiment_arm_execution.recorded_at',
      ).ms;
      verifiedExecutions.set(row.eae_id, { cost: execCost, recordedMs });
    }

    derivedRefs.push(`experiment_outcome:${row.eo_id}`);
    derivedRefs.push(`experiment_arm_execution:${row.eae_id}`);
  }

  let totalExpMicroUsd = 0n;
  let minRecordedMs: number | null = null;
  let maxRecordedMs: number | null = null;
  for (const entry of verifiedExecutions.values()) {
    totalExpMicroUsd += entry.cost;
    minRecordedMs =
      minRecordedMs === null || entry.recordedMs < minRecordedMs ? entry.recordedMs : minRecordedMs;
    maxRecordedMs =
      maxRecordedMs === null || entry.recordedMs > maxRecordedMs ? entry.recordedMs : maxRecordedMs;
  }

  const derivedSampleSize = verifiedExecutions.size;
  if (
    params.requestedSampleSize !== undefined &&
    params.requestedSampleSize !== derivedSampleSize
  ) {
    return denyCohort(
      'FORBIDDEN',
      `Requested sampleSize (${params.requestedSampleSize}) does not match DB-derived distinct execution count (${derivedSampleSize})`,
      {
        requestedSampleSize: params.requestedSampleSize,
        derivedSampleSize,
      },
    );
  }

  const derivedSpanSeconds = computeDerivedObservationWindowSeconds(minRecordedMs, maxRecordedMs);
  if (
    params.requestedObservationWindowSeconds !== undefined &&
    params.requestedObservationWindowSeconds > derivedSpanSeconds
  ) {
    return denyCohort(
      'FORBIDDEN',
      `Requested observationWindowSeconds (${params.requestedObservationWindowSeconds}) exceeds verified experiment execution span (${derivedSpanSeconds}s)`,
      {
        requestedObservationWindowSeconds: params.requestedObservationWindowSeconds,
        derivedObservationWindowSeconds: derivedSpanSeconds,
      },
    );
  }

  return {
    directExecutionMicroUsd: nonNegativeMicroUsd(totalExpMicroUsd),
    sampleSize: derivedSampleSize,
    observationWindowSeconds: params.requestedObservationWindowSeconds ?? derivedSpanSeconds,
    derivedRefs: [...new Set(derivedRefs)],
  };
}

async function loadAndVerifyCostMeasurementPairInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly baselineMeasurementId: string;
    readonly candidateMeasurementId: string;
    readonly scopeRef: string;
    readonly liveBaselineHash: string;
    readonly candidateHash: string;
    readonly proposalId: string;
    readonly minRequiredSamples: number;
    readonly approverPrincipalId: PrincipalId;
    readonly decisionKind: ReleaseDecisionKind;
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<{
  readonly baseline: CostMeasurementRecordView;
  readonly candidate: CostMeasurementRecordView;
}> {
  const baseRes = await client.query<RawCostMeasurementRecordRow>(
    `SELECT ${COST_MEASUREMENT_RECORD_COLUMNS}
     FROM opc.cost_measurement_record
     WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.baselineMeasurementId],
  );
  const rawBase = baseRes.rows[0];
  if (rawBase === undefined) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      `Baseline cost measurement '${params.baselineMeasurementId}' not found or access denied`,
    );
  }

  const candRes = await client.query<RawCostMeasurementRecordRow>(
    `SELECT ${COST_MEASUREMENT_RECORD_COLUMNS}
     FROM opc.cost_measurement_record
     WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.candidateMeasurementId],
  );
  const rawCand = candRes.rows[0];
  if (rawCand === undefined) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      `Candidate cost measurement '${params.candidateMeasurementId}' not found or access denied`,
    );
  }

  const baseline = mapCostMeasurementRow(rawBase);
  const candidate = mapCostMeasurementRow(rawCand);

  const denyMeasurement = (
    code: 'FORBIDDEN' | 'CONFLICT_CAS',
    reason: string,
    extra: Record<string, unknown> = {},
  ): never => {
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.approverPrincipalId,
      operation: 'PublishCapability',
      targetType: 'system_change_proposal',
      targetId: params.proposalId,
      reason,
      metadata: {
        action: 'issue_system_release_decision',
        decision: params.decisionKind,
        baselineMeasurementId: params.baselineMeasurementId,
        candidateMeasurementId: params.candidateMeasurementId,
        ...extra,
      },
    });
    throw new OpcError(code, reason, {
      proposalId: params.proposalId,
      baselineMeasurementId: params.baselineMeasurementId,
      candidateMeasurementId: params.candidateMeasurementId,
      ...extra,
    });
  };

  if (baseline.role !== 'BASELINE') {
    denyMeasurement('FORBIDDEN', `baselineMeasurementId must have role BASELINE, got ${baseline.role}`);
  }
  if (baseline.scopeRef !== params.scopeRef) {
    denyMeasurement(
      'FORBIDDEN',
      `Baseline cost measurement scopeRef '${baseline.scopeRef}' does not match proposal scopeRef '${params.scopeRef}'`,
    );
  }
  if (baseline.targetHash !== params.liveBaselineHash) {
    denyMeasurement(
      'CONFLICT_CAS',
      `Baseline cost measurement targetHash '${baseline.targetHash}' does not match live baseline '${params.liveBaselineHash}'`,
      { liveBaselineHash: params.liveBaselineHash, measurementTargetHash: baseline.targetHash },
    );
  }

  if (candidate.role !== 'CANDIDATE') {
    denyMeasurement('FORBIDDEN', `candidateMeasurementId must have role CANDIDATE, got ${candidate.role}`);
  }
  if (candidate.scopeRef !== params.scopeRef) {
    denyMeasurement(
      'FORBIDDEN',
      `Candidate cost measurement scopeRef '${candidate.scopeRef}' does not match proposal scopeRef '${params.scopeRef}'`,
    );
  }
  if (candidate.proposalId === null || candidate.proposalId.toLowerCase() !== params.proposalId.toLowerCase()) {
    denyMeasurement(
      'FORBIDDEN',
      `Candidate cost measurement proposalId '${String(candidate.proposalId)}' does not match '${params.proposalId}'`,
    );
  }
  if (candidate.targetHash !== params.candidateHash) {
    denyMeasurement(
      'CONFLICT_CAS',
      `Candidate cost measurement targetHash '${candidate.targetHash}' does not match proposal candidateHash '${params.candidateHash}'`,
      { expectedCandidateHash: params.candidateHash, measurementTargetHash: candidate.targetHash },
    );
  }
  if (candidate.sourceKind === 'HUMAN_FROZEN_BASELINE') {
    denyMeasurement(
      'FORBIDDEN',
      'Candidate cost measurement cannot use HUMAN_FROZEN_BASELINE sourceKind',
    );
  }

  if (baseline.workloadUnitKey !== candidate.workloadUnitKey) {
    denyMeasurement(
      'FORBIDDEN',
      `Baseline workloadUnitKey '${baseline.workloadUnitKey}' does not match candidate workloadUnitKey '${candidate.workloadUnitKey}'`,
      {
        baselineWorkloadUnitKey: baseline.workloadUnitKey,
        candidateWorkloadUnitKey: candidate.workloadUnitKey,
      },
    );
  }
  if (candidate.sampleSize < params.minRequiredSamples) {
    denyMeasurement(
      'FORBIDDEN',
      `Candidate cost measurement sampleSize (${candidate.sampleSize}) is below minRequiredSamples (${params.minRequiredSamples})`,
      {
        candidateSampleSize: candidate.sampleSize,
        minRequiredSamples: params.minRequiredSamples,
      },
    );
  }

  return { baseline, candidate };
}

// ============================================================================
// 1. Human-Only 3-Domain SoD System Release Decision (`PublishCapability`)
// ============================================================================

/**
 * Issues an immutable `opc.system_release_decision` (`PublishCapability`, strict
 * `tx.actor.kind === 'human'` only), enforcing 3-domain SoD, `baselineHash` CAS
 * binding (`CONFLICT_CAS`), expiration/revocation/security checks, authoritative
 * `R-05` full-cost net savings including persisted R&D + CI costs, coupled-subsystem
 * mutex exclusivity (`ADV-11`), and telemetry-gated promotion from `'CANARY'`.
 */
export async function issueSystemReleaseDecision(
  bus: CommandBus,
  input: IssueSystemReleaseDecisionInput,
  deps?: IssueSystemReleaseDecisionDeps,
): Promise<CommandExecutionResult<IssueSystemReleaseDecisionResult>> {
  rejectRemovedInputFields(input, [
    'combinedRegressionPassed',
    'fullCostComparison',
    'baselineFullCostMicroUsd',
    'candidateDirectCostMicroUsd',
    'candidateExecutionMicroUsd',
    'candidateMaintenanceMicroUsd',
    'candidateHumanMinutesCostMicroUsd',
  ]);

  const targetProposalId = systemChangeProposalId(input.proposalId);
  const targetAttestationId = buildAttestationId(input.attestationId);
  const decisionKind = assertValidEnum<ReleaseDecisionKind>(
    input.decision,
    RELEASE_DECISION_KIND_SET,
    'decision',
  );
  const requestedBaselineHash =
    input.currentBaselineHash !== undefined
      ? assertSha256Hex(input.currentBaselineHash, 'currentBaselineHash')
      : undefined;
  const expiresAt = parseStrictIsoTimestamp(input.expiresAtIso, 'expiresAtIso');
  const { policyJson, initialTrafficBps: policyInitialBps } = normalizeRolloutPolicyInput(
    input.rolloutPolicy,
  );
  const explicitInitialTrafficBps =
    input.initialTrafficBps !== undefined
      ? assertBoundedInt(input.initialTrafficBps, 'initialTrafficBps', 0, FULL_BPS)
      : undefined;
  const requestedTrafficBps = explicitInitialTrafficBps ?? policyInitialBps;
  const baselineMeasurementId =
    input.baselineMeasurementId !== undefined
      ? assertUuidString(input.baselineMeasurementId, 'baselineMeasurementId')
      : undefined;
  const candidateMeasurementId =
    input.candidateMeasurementId !== undefined
      ? assertUuidString(input.candidateMeasurementId, 'candidateMeasurementId')
      : undefined;
  const combinedRegressionAttestationId =
    input.combinedRegressionAttestationId !== undefined
      ? assertUuidString(input.combinedRegressionAttestationId, 'combinedRegressionAttestationId')
      : undefined;
  if (
    (decisionKind === 'CANARY' || decisionKind === 'PROMOTE') &&
    (baselineMeasurementId === undefined || candidateMeasurementId === undefined)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${decisionKind} decision requires both baselineMeasurementId and candidateMeasurementId`,
      { decision: decisionKind },
    );
  }
  const qualityNonInferior = assertBooleanField(input.qualityNonInferior, 'qualityNonInferior');
  const securityGatesPassed = assertBooleanField(input.securityGatesPassed, 'securityGatesPassed');
  const minRequiredSamples =
    input.minRequiredSamples !== undefined
      ? assertPositiveSafeInt(input.minRequiredSamples, 'minRequiredSamples')
      : 1;
  const attestationRevoked = assertBooleanField(
    input.attestationRevoked ?? false,
    'attestationRevoked',
  );
  const reason =
    input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : undefined;

  const execRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<IssueSystemReleaseDecisionResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'system_change_proposal',
          targetId: targetProposalId,
          metadata: {
            action: 'issue_system_release_decision',
            decision: decisionKind,
            attestationId: targetAttestationId,
          },
        },
        payload: {
          action: 'issue_system_release_decision',
          proposalId: targetProposalId,
          attestationId: targetAttestationId,
          decision: decisionKind,
          currentBaselineHash: requestedBaselineHash ?? null,
          expiresAtIso: expiresAt.iso,
          initialTrafficBps: requestedTrafficBps ?? null,
          rolloutPolicy: policyJson,
          baselineMeasurementId: baselineMeasurementId ?? null,
          candidateMeasurementId: candidateMeasurementId ?? null,
          combinedRegressionAttestationId: combinedRegressionAttestationId ?? null,
          qualityNonInferior,
          securityGatesPassed,
          minRequiredSamples,
          attestationRevoked,
          reason: reason ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: targetProposalId },
            { table: 'opc.build_attestation', id: targetAttestationId },
            { table: 'opc.cost_measurement_record', id: baselineMeasurementId },
            { table: 'opc.cost_measurement_record', id: candidateMeasurementId },
            { table: 'opc.combined_regression_attestation', id: combinedRegressionAttestationId },
          ]),
        handler: async (tx) => {
          // 1. Strict Human-Only Gate (blocks service principals even with capability.publish!)
          if (tx.actor.kind !== 'human') {
            const denyReason = `Only human principals may issue system release decisions (got actor kind '${tx.actor.kind}')`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: denyReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              proposalId: targetProposalId,
              actorKind: tx.actor.kind,
            });
          }

          // 2. Canonical Lock Order: canary_rollout_state (when PROMOTE/REVOKE) -> system_change_proposal
          let prelockedRollout: RawCanaryRolloutStateRow | null = null;
          if (decisionKind === 'PROMOTE' || decisionKind === 'REVOKE') {
            const preRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
               FROM opc.canary_rollout_state
               WHERE company_id = $1 AND proposal_id = $2
               ORDER BY created_at DESC, id ASC
               LIMIT 1
               FOR UPDATE`,
              [tx.companyId, targetProposalId],
            );
            prelockedRollout = preRolloutRes.rows[0] ?? null;
          }

          const propRes = await tx.client.query<RawSystemChangeProposalRow>(
            `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
             FROM opc.system_change_proposal
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetProposalId],
          );
          const propRow = propRes.rows[0];
          if (propRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System change proposal not found or access denied',
            );
          }

          const attRes = await tx.client.query<RawBuildAttestationGateRow>(
            `SELECT id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
                    candidate_artifact_ref, candidate_artifact_sha256,
                    network_mode, prod_creds_present, firewall_passed,
                    proposer_principal_id, implementer_principal_id, verifier_principal_id,
                    sample_size, observed_passes, unknown_count, verdict,
                    rd_cost_micro_usd, ci_cost_micro_usd
             FROM opc.build_attestation
             WHERE company_id = $1 AND id = $2 AND proposal_id = $3`,
            [tx.companyId, targetAttestationId, targetProposalId],
          );
          const attRow = attRes.rows[0];
          if (attRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Build attestation not found for proposal or access denied',
            );
          }

          const verifierRes = await tx.client.query<{ readonly kind: ActorKind }>(
            `SELECT kind
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, attRow.verifier_principal_id],
          );
          const verifierRow = verifierRes.rows[0];
          if (verifierRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Build attestation verifier principal not found',
            );
          }

          // 3. Load authoritative R&D + cumulative CI costs from opc.build_attestation
          const costSumRes = await tx.client.query<{
            readonly total_ci_cost: string;
            readonly max_rd_cost: string;
          }>(
            `SELECT COALESCE(SUM(ci_cost_micro_usd), 0)::text AS total_ci_cost,
                    COALESCE(MAX(rd_cost_micro_usd), 0)::text AS max_rd_cost
             FROM opc.build_attestation
             WHERE company_id = $1 AND proposal_id = $2`,
            [tx.companyId, targetProposalId],
          );
          const attRdCost = nonNegativeMicroUsd(
            parseBigIntColumn(attRow.rd_cost_micro_usd, 'build_attestation.rd_cost_micro_usd'),
          );
          const maxProposalRdCost = nonNegativeMicroUsd(
            parseBigIntColumn(
              costSumRes.rows[0]?.max_rd_cost ?? '0',
              'build_attestation.rd_cost_micro_usd_max',
            ),
          );
          const authoritativeRdCost =
            attRdCost >= maxProposalRdCost ? attRdCost : maxProposalRdCost;
          const totalCiCost = nonNegativeMicroUsd(
            parseBigIntColumn(
              costSumRes.rows[0]?.total_ci_cost ?? '0',
              'build_attestation.ci_cost_micro_usd_sum',
            ),
          );
          const attestationCiCost = nonNegativeMicroUsd(
            parseBigIntColumn(attRow.ci_cost_micro_usd, 'build_attestation.ci_cost_micro_usd'),
          );

          // 4. Enforce strict 3-domain SoD across ALL decision kinds (matches 0007 CHECK constraint)
          const proposerNorm = propRow.proposer_principal_id.toLowerCase();
          const implementerNorm = propRow.implementer_principal_id.toLowerCase();
          const verifierNorm = attRow.verifier_principal_id.toLowerCase();
          const approverNorm = tx.actor.principalId.toLowerCase();

          if (verifierNorm === proposerNorm || verifierNorm === implementerNorm) {
            const sodReason = 'sod_verifier_must_be_distinct_from_proposer_and_implementer';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: sodReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                proposerPrincipalId: propRow.proposer_principal_id,
                implementerPrincipalId: propRow.implementer_principal_id,
                verifierPrincipalId: attRow.verifier_principal_id,
                approverPrincipalId: tx.actor.principalId,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', sodReason, {
              proposalId: targetProposalId,
            });
          }

          if (
            approverNorm === proposerNorm ||
            approverNorm === implementerNorm ||
            approverNorm === verifierNorm
          ) {
            const sodReason =
              'sod_approver_must_be_distinct_from_proposer_implementer_and_verifier';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: sodReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                proposerPrincipalId: propRow.proposer_principal_id,
                implementerPrincipalId: propRow.implementer_principal_id,
                verifierPrincipalId: attRow.verifier_principal_id,
                approverPrincipalId: tx.actor.principalId,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', sodReason, {
              proposalId: targetProposalId,
            });
          }

          // 5. Query live prior revocations on this proposal/attestation
          const priorRevokeRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.system_release_decision
             WHERE company_id = $1
               AND proposal_id = $2
               AND decision = 'REVOKE'
             LIMIT 1`,
            [tx.companyId, targetProposalId],
          );
          const priorRevokeExists = priorRevokeRes.rows.length > 0;
          const isRevoked =
            attestationRevoked ||
            priorRevokeExists ||
            propRow.status === 'QUARANTINED' ||
            propRow.status === 'ROLLED_BACK' ||
            propRow.status === 'REJECTED';

          const proposalTrafficCapBps = parseSafeIntColumn(
            propRow.traffic_cap_bps,
            'system_change_proposal.traffic_cap_bps',
          );
          const proposalCostCapMicroUsd = nonNegativeMicroUsd(
            parseBigIntColumn(
              propRow.cost_cap_micro_usd,
              'system_change_proposal.cost_cap_micro_usd',
            ),
          );

          const buildAndInsertDecision = async (
            effectiveNetSavings: MicroUsd,
            costComparisonRecord: Readonly<Record<string, unknown>>,
          ): Promise<SystemReleaseDecisionRecord> => {
            const newDecisionId = releaseDecisionId(randomUUID());
            const decisionDigest = sha256Canonical({
              decisionId: newDecisionId,
              companyId: tx.companyId,
              proposalId: targetProposalId,
              attestationId: targetAttestationId,
              baselineHash: propRow.baseline_hash,
              candidateHash: attRow.candidate_hash,
              scopeRef: propRow.scope_ref,
              decision: decisionKind,
              proposerPrincipalId: propRow.proposer_principal_id,
              implementerPrincipalId: propRow.implementer_principal_id,
              verifierPrincipalId: attRow.verifier_principal_id,
              approverPrincipalId: tx.actor.principalId,
              rolloutPolicy: policyJson,
              fullCostComparison: costComparisonRecord,
              netSavingsMicroUsd: effectiveNetSavings.toString(),
              expiresAtIso: expiresAt.iso,
              recordedAtIso: tx.nowIso,
            });

            const insRes = await tx.client.query<RawSystemReleaseDecisionRow>(
              `INSERT INTO opc.system_release_decision (
                 id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash,
                 scope_ref, decision, proposer_principal_id, implementer_principal_id,
                 verifier_principal_id, approver_principal_id, rollout_policy_json,
                 full_cost_comparison_json, net_savings_micro_usd, expires_at,
                 recorded_at, decision_digest
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10,
                 $11, $12, $13::jsonb,
                 $14::jsonb, $15, $16::timestamptz,
                 $17::timestamptz, $18
               )
               RETURNING ${SYSTEM_RELEASE_DECISION_COLUMNS}`,
              [
                newDecisionId,
                tx.companyId,
                targetProposalId,
                targetAttestationId,
                propRow.baseline_hash,
                attRow.candidate_hash,
                propRow.scope_ref,
                decisionKind,
                propRow.proposer_principal_id,
                propRow.implementer_principal_id,
                attRow.verifier_principal_id,
                tx.actor.principalId,
                canonicalizeJson(policyJson),
                canonicalizeJson(costComparisonRecord),
                effectiveNetSavings.toString(),
                expiresAt.iso,
                tx.nowIso,
                decisionDigest,
              ],
            );
            return mapReleaseDecisionRow(insRes.rows[0]!);
          };

          // 6. Handle REJECT & REVOKE branches
          if (decisionKind === 'REJECT' || decisionKind === 'REVOKE') {
            if (expiresAt.ms <= tx.nowMs) {
              const expReason = 'release_decision_expired';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason: expReason,
                metadata: {
                  action: 'issue_system_release_decision',
                  decision: decisionKind,
                  expiresAtIso: expiresAt.iso,
                  nowIso: tx.nowIso,
                },
              });
              throw new OpcError('FORBIDDEN', expReason, {
                proposalId: targetProposalId,
                expiresAtIso: expiresAt.iso,
              });
            }

            let netSavingsMicroUsd = microUsd(0n - (authoritativeRdCost + totalCiCost));
            let rejectCostComparisonRecord: Record<string, unknown> = {
              mode: 'REJECT_OR_REVOKE_NO_MEASUREMENTS',
              rdCostMicroUsd: authoritativeRdCost.toString(),
              totalCiCostMicroUsd: totalCiCost.toString(),
              attestationCiCostMicroUsd: attestationCiCost.toString(),
              candidateTotalFullCostMicroUsd: (authoritativeRdCost + totalCiCost).toString(),
              netSavingsMicroUsd: netSavingsMicroUsd.toString(),
            };

            if (baselineMeasurementId !== undefined && candidateMeasurementId !== undefined) {
              const bRes = await tx.client.query<RawCostMeasurementRecordRow>(
                `SELECT ${COST_MEASUREMENT_RECORD_COLUMNS}
                 FROM opc.cost_measurement_record
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, baselineMeasurementId],
              );
              const cRes = await tx.client.query<RawCostMeasurementRecordRow>(
                `SELECT ${COST_MEASUREMENT_RECORD_COLUMNS}
                 FROM opc.cost_measurement_record
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, candidateMeasurementId],
              );
              if (bRes.rows[0] !== undefined && cRes.rows[0] !== undefined) {
                const bRec = mapCostMeasurementRow(bRes.rows[0]);
                const cRec = mapCostMeasurementRow(cRes.rows[0]);
                const candTotal = nonNegativeMicroUsd(
                  authoritativeRdCost + totalCiCost + cRec.fullCostMicroUsd,
                );
                netSavingsMicroUsd = microUsd(bRec.fullCostMicroUsd - candTotal);
                rejectCostComparisonRecord = {
                  mode: 'REJECT_OR_REVOKE_WITH_MEASUREMENTS',
                  baselineMeasurementId: bRec.measurementId,
                  candidateMeasurementId: cRec.measurementId,
                  workloadUnitKey: cRec.workloadUnitKey,
                  baselineFullCostMicroUsd: bRec.fullCostMicroUsd.toString(),
                  rdCostMicroUsd: authoritativeRdCost.toString(),
                  totalCiCostMicroUsd: totalCiCost.toString(),
                  attestationCiCostMicroUsd: attestationCiCost.toString(),
                  candidateFullCostMicroUsd: cRec.fullCostMicroUsd.toString(),
                  candidateTotalFullCostMicroUsd: candTotal.toString(),
                  netSavingsMicroUsd: netSavingsMicroUsd.toString(),
                };
              }
            }

            if (decisionKind === 'REJECT') {
              assertSystemProposalTransition(propRow.status, 'REJECTED');
              const decisionRecord = await buildAndInsertDecision(
                netSavingsMicroUsd,
                rejectCostComparisonRecord,
              );

              const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
                `UPDATE opc.system_change_proposal
                 SET status = 'REJECTED',
                     version = version + 1,
                     updated_at = clock_timestamp()
                 WHERE company_id = $1 AND id = $2
                 RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
                [tx.companyId, targetProposalId],
              );
              const updatedProposal = mapSystemProposalRow(updPropRes.rows[0]!);
              const result: IssueSystemReleaseDecisionResult = {
                decision: decisionRecord,
                proposal: updatedProposal,
                rollout: null,
                rollbackLog: null,
                netSavingsMicroUsd,
              };

              return {
                result,
                receiptResult: serializeForCommandReceipt(
                  result,
                ) as IssueSystemReleaseDecisionResult,
                targetType: 'system_release_decision',
                targetId: decisionRecord.decisionId,
                auditSummary: `Human approver ${tx.actor.principalId} issued REJECT decision ${decisionRecord.decisionId} on proposal ${targetProposalId}`,
                auditMetadata: {
                  proposalId: targetProposalId,
                  attestationId: targetAttestationId,
                  decision: 'REJECT',
                  netSavingsMicroUsd: netSavingsMicroUsd.toString(),
                  reason: reason ?? null,
                },
                events: [
                  {
                    eventType: 'SYSTEM_RELEASE_DECISION_ISSUED',
                    aggregateType: 'system_release_decision',
                    aggregateId: decisionRecord.decisionId,
                    correlationKey: targetProposalId,
                    payload: {
                      decisionId: decisionRecord.decisionId,
                      proposalId: targetProposalId,
                      attestationId: targetAttestationId,
                      decision: 'REJECT',
                      proposalStatus: updatedProposal.status,
                      netSavingsMicroUsd: netSavingsMicroUsd.toString(),
                      decisionDigest: decisionRecord.decisionDigest,
                    },
                  },
                ],
              };
            }

            // decisionKind === 'REVOKE'
            assertSystemProposalTransition(propRow.status, 'QUARANTINED');
            const decisionRecord = await buildAndInsertDecision(
              netSavingsMicroUsd,
              rejectCostComparisonRecord,
            );

            const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
              `UPDATE opc.system_change_proposal
               SET status = 'QUARANTINED',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
              [tx.companyId, targetProposalId],
            );
            const updatedProposal = mapSystemProposalRow(updPropRes.rows[0]!);

            const existingRollout = prelockedRollout;
            let updatedRollout: CanaryRolloutStateRecord | null = null;
            let rollbackLogRecord: RollbackExecutionLogRecord | null = null;

            if (existingRollout !== null) {
              assertCanaryRolloutTransition(existingRollout.status, 'QUARANTINED');
              const revokeReason = reason ?? 'revoked_by_human';
              const fencedWorkerCount = await fenceActiveWorkersForCanaryInTx(
                tx.client,
                tx.companyId,
                tx.nowIso,
              );
              const unknownEffects = await collectLiveUnknownExternalEffectsInTx(
                tx.client,
                tx.companyId,
              );

              const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
                `UPDATE opc.canary_rollout_state
                 SET status = 'QUARANTINED',
                     current_traffic_bps = 0,
                     fenced_worker_epoch = fenced_worker_epoch + 1,
                     unresolved_external_effects_count = $3,
                     rollback_reason = $4,
                     version = version + 1,
                     updated_at = clock_timestamp()
                 WHERE company_id = $1 AND id = $2
                 RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
                [tx.companyId, existingRollout.id, unknownEffects.count, revokeReason],
              );
              updatedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);

              rollbackLogRecord = await insertRollbackExecutionLogInTx(tx.client, {
                companyId: tx.companyId,
                proposalId: updatedProposal.proposalId,
                rolloutId: updatedRollout.rolloutId,
                previousReleaseRef: updatedProposal.rollbackPlan.previousReleaseRef,
                dataMigrationCompatible: updatedProposal.rollbackPlan.dataMigrationCompatible,
                fencedWorkerCount,
                fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch,
                reconcileRefs: unknownEffects.refs,
                irreversibleEffectsReconciled: unknownEffects.count === 0,
                executedByPrincipalId: tx.actor.principalId,
                reason: revokeReason,
                recordedAtIso: tx.nowIso,
              });
            }

            await restoreScopeBaselineIfOwnerInTx(
              tx.client,
              tx.companyId,
              propRow.scope_ref,
              propRow.id,
              propRow.candidate_hash,
            );

            const result: IssueSystemReleaseDecisionResult = {
              decision: decisionRecord,
              proposal: updatedProposal,
              rollout: updatedRollout,
              rollbackLog: rollbackLogRecord,
              netSavingsMicroUsd,
            };

            return {
              result,
              receiptResult: serializeForCommandReceipt(
                result,
              ) as IssueSystemReleaseDecisionResult,
              targetType: 'system_release_decision',
              targetId: decisionRecord.decisionId,
              auditSummary: `Human approver ${tx.actor.principalId} issued REVOKE decision ${decisionRecord.decisionId} on proposal ${targetProposalId} (QUARANTINED)`,
              auditMetadata: {
                proposalId: targetProposalId,
                attestationId: targetAttestationId,
                decision: 'REVOKE',
                rolloutId: updatedRollout?.rolloutId ?? null,
                rollbackLogId: rollbackLogRecord?.rollbackLogId ?? null,
                fencedWorkerCount: rollbackLogRecord?.fencedWorkerCount ?? 0,
                netSavingsMicroUsd: netSavingsMicroUsd.toString(),
                reason: reason ?? 'revoked_by_human',
              },
              events: [
                {
                  eventType: 'SYSTEM_RELEASE_DECISION_ISSUED',
                  aggregateType: 'system_release_decision',
                  aggregateId: decisionRecord.decisionId,
                  correlationKey: targetProposalId,
                  payload: {
                    decisionId: decisionRecord.decisionId,
                    proposalId: targetProposalId,
                    attestationId: targetAttestationId,
                    decision: 'REVOKE',
                    proposalStatus: updatedProposal.status,
                    rolloutId: updatedRollout?.rolloutId ?? null,
                    rolloutStatus: updatedRollout?.status ?? null,
                    rollbackLogId: rollbackLogRecord?.rollbackLogId ?? null,
                    netSavingsMicroUsd: netSavingsMicroUsd.toString(),
                    decisionDigest: decisionRecord.decisionDigest,
                  },
                },
              ],
            };
          }

          // 7. CANARY / PROMOTE state machine & strict canary-gated promotion checks
          let lockedPromoteRollout: RawCanaryRolloutStateRow | null = null;
          if (decisionKind === 'CANARY') {
            if (propRow.status !== 'EXPERIMENT') {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                `CANARY decision requires proposal status EXPERIMENT, got ${propRow.status}`,
                { proposalId: targetProposalId, status: propRow.status },
              );
            }
          } else {
            // decisionKind === 'PROMOTE'
            if (propRow.status !== 'CANARY') {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                `PROMOTE decision requires proposal status CANARY (cannot skip canary), got ${propRow.status}`,
                { proposalId: targetProposalId, status: propRow.status },
              );
            }
            const rolloutRow = prelockedRollout;
            if (
              rolloutRow === null ||
              (rolloutRow.status !== 'CANARY_ACTIVE' && rolloutRow.status !== 'EXPANDING')
            ) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                `PROMOTE requires active canary rollout in CANARY_ACTIVE or EXPANDING status (got ${rolloutRow?.status ?? 'none'})`,
                { proposalId: targetProposalId, rolloutStatus: rolloutRow?.status ?? null },
              );
            }
            lockedPromoteRollout = rolloutRow;

            // Require at least 1 healthy canary telemetry observation before PROMOTE
            const healthyObsRes = await tx.client.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM opc.canary_telemetry_observation
               WHERE company_id = $1
                 AND rollout_id = $2
                 AND action_taken IN ('CONTINUE', 'EXPAND')
                 AND slo_breached = false
                 AND security_alert = false
                 AND quality_regression = false
                 AND error_budget_remaining_bps >= 0
                 AND incompatible_data_migration = false`,
              [tx.companyId, rolloutRow.id],
            );
            const healthyObsCount = Number.parseInt(healthyObsRes.rows[0]?.cnt ?? '0', 10);
            if (healthyObsCount < 1) {
              const noTelemetryReason =
                'Cannot PROMOTE canary rollout before at least one healthy live canary telemetry observation is recorded';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason: noTelemetryReason,
                metadata: {
                  action: 'issue_system_release_decision',
                  decision: 'PROMOTE',
                  rolloutId: rolloutRow.id,
                },
              });
              throw new OpcError('FORBIDDEN', noTelemetryReason, {
                proposalId: targetProposalId,
                rolloutId: rolloutRow.id,
              });
            }
          }

          // Validate effective traffic bps within proposal trafficCapBps
          const effectiveTrafficBps =
            decisionKind === 'CANARY'
              ? (requestedTrafficBps ?? Math.min(1000, proposalTrafficCapBps))
              : (explicitInitialTrafficBps ?? proposalTrafficCapBps);
          if (effectiveTrafficBps < 1 || effectiveTrafficBps > proposalTrafficCapBps) {
            const capReason = `Requested release traffic ${effectiveTrafficBps} bps must be between 1 and proposal trafficCapBps (${proposalTrafficCapBps})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: capReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                requestedTrafficBps: effectiveTrafficBps,
                trafficCapBps: proposalTrafficCapBps,
              },
            });
            throw new OpcError('FORBIDDEN', capReason, {
              proposalId: targetProposalId,
              requestedTrafficBps: effectiveTrafficBps,
              trafficCapBps: proposalTrafficCapBps,
            });
          }

          // 8a-pre. Enforce immutable attested artifact binding & store integrity before release (B4 F-007)
          if (
            attRow.candidate_artifact_ref === null ||
            attRow.candidate_artifact_ref.trim().length === 0 ||
            attRow.candidate_artifact_sha256 === null ||
            !SHA256_HEX_PATTERN.test(attRow.candidate_artifact_sha256)
          ) {
            const missingArtifactReason = `Build attestation '${targetAttestationId}' lacks executable artifact binding (candidate_artifact_ref / candidate_artifact_sha256)`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: missingArtifactReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                attestationId: targetAttestationId,
                candidateArtifactRef: attRow.candidate_artifact_ref,
                candidateArtifactSha256: attRow.candidate_artifact_sha256,
              },
            });
            throw new OpcError('FORBIDDEN', missingArtifactReason, {
              proposalId: targetProposalId,
              attestationId: targetAttestationId,
            });
          }

          if (deps?.artifactStore !== undefined) {
            try {
              const verifiedBytes = await deps.artifactStore.readVerified(
                attRow.candidate_artifact_ref,
                attRow.candidate_artifact_sha256,
              );
              const computedSha = createHash('sha256').update(verifiedBytes).digest('hex');
              if (computedSha !== attRow.candidate_artifact_sha256.toLowerCase()) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'Candidate artifact SHA-256 mismatch against build attestation',
                  {
                    candidateArtifactRef: attRow.candidate_artifact_ref,
                    expectedSha256: attRow.candidate_artifact_sha256,
                    actualSha256: computedSha,
                  },
                );
              }
            } catch (err: unknown) {
              const verifyReason =
                err instanceof Error
                  ? `Candidate artifact verification failed: ${err.message}`
                  : 'Candidate artifact verification failed';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason: verifyReason,
                metadata: {
                  action: 'issue_system_release_decision',
                  decision: decisionKind,
                  attestationId: targetAttestationId,
                  candidateArtifactRef: attRow.candidate_artifact_ref,
                  candidateArtifactSha256: attRow.candidate_artifact_sha256,
                },
              });
              if (err instanceof OpcError) {
                throw err;
              }
              throw new OpcError('FORBIDDEN', verifyReason, {
                proposalId: targetProposalId,
                attestationId: targetAttestationId,
              });
            }
          }

          // 8a. Authoritative Live Scope Baseline Registry Lock & Drift CAS (B4 F-003 / F-010)
          const scopeBaselineRes = await tx.client.query<RawSystemScopeBaselineRow>(
            `SELECT company_id, scope_ref, current_baseline_hash, active_proposal_id,
                    active_release_ref, previous_baseline_hash, previous_release_ref,
                    previous_proposal_id, active_artifact_ref, active_artifact_sha256,
                    scope_halted, version
             FROM opc.system_scope_baseline
             WHERE company_id = $1 AND scope_ref = $2
             FOR UPDATE`,
            [tx.companyId, propRow.scope_ref],
          );
          const scopeBaselineRow = scopeBaselineRes.rows[0];
          if (scopeBaselineRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              `Authoritative system_scope_baseline not registered for scope '${propRow.scope_ref}'`,
              { proposalId: targetProposalId, scopeRef: propRow.scope_ref },
            );
          }
          if (scopeBaselineRow.scope_halted) {
            const haltedReason = `Authoritative system_scope_baseline for scope '${propRow.scope_ref}' is halted with no clean non-quarantined predecessor`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: haltedReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                scopeRef: propRow.scope_ref,
                scopeHalted: true,
              },
            });
            throw new OpcError('FORBIDDEN', haltedReason, {
              proposalId: targetProposalId,
              scopeRef: propRow.scope_ref,
              scopeHalted: true,
            });
          }
          if (scopeBaselineRow.active_proposal_id !== null) {
            const activeQuarantineCheck = await tx.client.query<{ readonly quarantined: boolean }>(
              `SELECT (
                 EXISTS (
                   SELECT 1
                   FROM opc.system_change_proposal p
                   WHERE p.company_id = $1 AND p.id = $2 AND p.status = 'QUARANTINED'
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM opc.canary_rollout_state crs
                   WHERE crs.company_id = $1 AND crs.proposal_id = $2 AND crs.status = 'QUARANTINED'
                 )
               ) AS quarantined`,
              [tx.companyId, scopeBaselineRow.active_proposal_id],
            );
            if (activeQuarantineCheck.rows[0]?.quarantined === true) {
              const quarantineReason = `Current active baseline proposal '${scopeBaselineRow.active_proposal_id}' for scope '${propRow.scope_ref}' is quarantined`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason: quarantineReason,
                metadata: {
                  action: 'issue_system_release_decision',
                  decision: decisionKind,
                  scopeRef: propRow.scope_ref,
                  activeProposalId: scopeBaselineRow.active_proposal_id,
                },
              });
              throw new OpcError('FORBIDDEN', quarantineReason, {
                proposalId: targetProposalId,
                scopeRef: propRow.scope_ref,
                activeProposalId: scopeBaselineRow.active_proposal_id,
              });
            }
          }
          const liveBaselineHash = scopeBaselineRow.current_baseline_hash;
          if (
            liveBaselineHash !== propRow.baseline_hash ||
            (requestedBaselineHash !== undefined && requestedBaselineHash !== liveBaselineHash)
          ) {
            const casReason =
              liveBaselineHash !== propRow.baseline_hash
                ? `Authoritative scope baseline (${liveBaselineHash}) has drifted from proposal baseline (${propRow.baseline_hash})`
                : `Caller currentBaselineHash (${requestedBaselineHash}) does not match live scope baseline (${liveBaselineHash})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: casReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                scopeRef: propRow.scope_ref,
                proposalBaselineHash: propRow.baseline_hash,
                liveBaselineHash,
                ...(requestedBaselineHash !== undefined
                  ? { callerCurrentBaselineHash: requestedBaselineHash }
                  : {}),
              },
            });
            throw new OpcError('CONFLICT_CAS', casReason, {
              proposalId: targetProposalId,
              scopeRef: propRow.scope_ref,
              proposalBaselineHash: propRow.baseline_hash,
              liveBaselineHash,
              ...(requestedBaselineHash !== undefined
                ? { callerCurrentBaselineHash: requestedBaselineHash }
                : {}),
            });
          }

          // 8b. Authoritative Full-Cost Comparable Measurements (B4 F-008)
          const targetCandidateHash = propRow.candidate_hash ?? attRow.candidate_hash;
          const { baseline: baselineMeasurement, candidate: candidateMeasurement } =
            await loadAndVerifyCostMeasurementPairInTx(tx.client, {
              companyId: tx.companyId,
              baselineMeasurementId: baselineMeasurementId!,
              candidateMeasurementId: candidateMeasurementId!,
              scopeRef: propRow.scope_ref,
              liveBaselineHash,
              candidateHash: targetCandidateHash,
              proposalId: targetProposalId,
              minRequiredSamples,
              approverPrincipalId: tx.actor.principalId,
              decisionKind,
              setDeniedAudit,
            });

          const candidateTotalFullCostMicroUsd = nonNegativeMicroUsd(
            authoritativeRdCost + totalCiCost + candidateMeasurement.fullCostMicroUsd,
          );
          const computedNetSavingsMicroUsd = microUsd(
            baselineMeasurement.fullCostMicroUsd - candidateTotalFullCostMicroUsd,
          );
          const fullCostComparisonRecord: Record<string, unknown> = {
            baselineMeasurementId: baselineMeasurement.measurementId,
            candidateMeasurementId: candidateMeasurement.measurementId,
            workloadUnitKey: candidateMeasurement.workloadUnitKey,
            baselineSourceKind: baselineMeasurement.sourceKind,
            candidateSourceKind: candidateMeasurement.sourceKind,
            baselineSampleSize: baselineMeasurement.sampleSize,
            candidateSampleSize: candidateMeasurement.sampleSize,
            baselineMeasurementDigest: baselineMeasurement.measurementDigest,
            candidateMeasurementDigest: candidateMeasurement.measurementDigest,
            baselineFullCostMicroUsd: baselineMeasurement.fullCostMicroUsd.toString(),
            rdCostMicroUsd: authoritativeRdCost.toString(),
            totalCiCostMicroUsd: totalCiCost.toString(),
            attestationCiCostMicroUsd: attestationCiCost.toString(),
            candidateDirectExecutionMicroUsd:
              candidateMeasurement.directExecutionMicroUsd.toString(),
            candidateMaintenanceMicroUsd: candidateMeasurement.maintenanceMicroUsd.toString(),
            candidateHumanMinutes: candidateMeasurement.humanMinutes,
            candidateHumanMinutesCostMicroUsd:
              candidateMeasurement.humanMinutesCostMicroUsd.toString(),
            candidateMeasurementFullCostMicroUsd: candidateMeasurement.fullCostMicroUsd.toString(),
            candidateTotalFullCostMicroUsd: candidateTotalFullCostMicroUsd.toString(),
            netSavingsMicroUsd: computedNetSavingsMicroUsd.toString(),
          };

          // 8c. Live Overlapping Mutex Rollouts & Combined Regression Attestation (B4 F-006)
          const overlappingRollouts =
            propRow.mutex_group !== null
              ? await loadOverlappingMutexRolloutsInTx(
                  tx.client,
                  tx.companyId,
                  propRow.mutex_group,
                  targetProposalId,
                )
              : [];
          const overlappingMutexRolloutCount = overlappingRollouts.length;
          let combinedRegressionPassed = false;
          if (overlappingMutexRolloutCount > 0 && combinedRegressionAttestationId !== undefined) {
            await verifyCombinedRegressionAttestationInTx(tx.client, {
              companyId: tx.companyId,
              attestationId: combinedRegressionAttestationId,
              expectedMutexGroup: propRow.mutex_group!,
              requiredProposals: [
                { proposalId: targetProposalId, candidateHash: targetCandidateHash },
                ...overlappingRollouts.map((r) => ({
                  proposalId: r.proposalId,
                  candidateHash: r.candidateHash,
                })),
              ],
              audit: {
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
              },
              setDeniedAudit,
            });
            combinedRegressionPassed = true;
          } else if (
            combinedRegressionAttestationId !== undefined &&
            propRow.mutex_group !== null
          ) {
            await verifyCombinedRegressionAttestationInTx(tx.client, {
              companyId: tx.companyId,
              attestationId: combinedRegressionAttestationId,
              expectedMutexGroup: propRow.mutex_group,
              requiredProposals: [
                { proposalId: targetProposalId, candidateHash: targetCandidateHash },
              ],
              audit: {
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
              },
              setDeniedAudit,
            });
            combinedRegressionPassed = true;
          }

          // 9. Call pure domain Release Gate evaluator
          const gateResult = evaluateBuildAttestationAndReleaseGate({
            proposalBaselineHash: propRow.baseline_hash,
            currentBaselineHash: liveBaselineHash,
            candidateHash: targetCandidateHash,
            attestationCandidateHash: attRow.candidate_hash,
            attestationVerdict: attRow.verdict,
            attestationRevoked: isRevoked,
            firewallPassed: attRow.firewall_passed,
            networkMode: attRow.network_mode,
            prodCredsPresent: attRow.prod_creds_present,
            sampleSize: parseSafeIntColumn(attRow.sample_size, 'build_attestation.sample_size'),
            observedPasses: parseSafeIntColumn(
              attRow.observed_passes,
              'build_attestation.observed_passes',
            ),
            unknownCount: parseSafeIntColumn(
              attRow.unknown_count,
              'build_attestation.unknown_count',
            ),
            minRequiredSamples,
            proposerPrincipalId: propRow.proposer_principal_id,
            implementerPrincipalId: propRow.implementer_principal_id,
            verifierPrincipalId: attRow.verifier_principal_id,
            approverPrincipalId: tx.actor.principalId,
            approverKind: tx.actor.kind,
            verifierKind: verifierRow.kind,
            nowMs: tx.nowMs,
            decisionExpiresAtMs: expiresAt.ms,
            overlappingMutexRolloutCount,
            combinedRegressionPassed,
            candidateFullCostMicroUsd: candidateTotalFullCostMicroUsd,
            baselineFullCostMicroUsd: baselineMeasurement.fullCostMicroUsd,
            qualityNonInferior,
            securityGatesPassed,
          });

          if (!gateResult.allowed) {
            const denyReason = gateResult.reasons.join('; ');
            const denyCode = gateResult.code === 'OK' ? 'FORBIDDEN' : gateResult.code;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: denyReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: decisionKind,
                attestationId: targetAttestationId,
                gateCode: denyCode,
                reasons: gateResult.reasons,
                netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
              },
            });
            throw new OpcError(denyCode, denyReason, {
              proposalId: targetProposalId,
              attestationId: targetAttestationId,
              reasons: gateResult.reasons,
              netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
            });
          }

          const initialRolloutCumulativeCost = nonNegativeMicroUsd(
            authoritativeRdCost + totalCiCost,
          );
          if (decisionKind === 'CANARY' && initialRolloutCumulativeCost > proposalCostCapMicroUsd) {
            const budgetReason = `Proposal R&D+CI cost (${initialRolloutCumulativeCost.toString()}) exceeds proposal costCapMicroUsd (${proposalCostCapMicroUsd.toString()})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason: budgetReason,
              metadata: {
                action: 'issue_system_release_decision',
                decision: 'CANARY',
                initialCumulativeCostMicroUsd: initialRolloutCumulativeCost.toString(),
                costCapMicroUsd: proposalCostCapMicroUsd.toString(),
              },
            });
            throw new OpcError('BUDGET_EXCEEDED', budgetReason, {
              proposalId: targetProposalId,
              initialCumulativeCostMicroUsd: initialRolloutCumulativeCost.toString(),
              costCapMicroUsd: proposalCostCapMicroUsd.toString(),
            });
          }
          if (decisionKind === 'PROMOTE') {
            const rolloutCumulativeCost = nonNegativeMicroUsd(
              parseBigIntColumn(
                lockedPromoteRollout!.cumulative_cost_micro_usd,
                'canary_rollout_state.cumulative_cost_micro_usd',
              ),
            );
            if (rolloutCumulativeCost > proposalCostCapMicroUsd) {
              const budgetReason = `Canary cumulativeCostMicroUsd (${rolloutCumulativeCost.toString()}) exceeds proposal costCapMicroUsd (${proposalCostCapMicroUsd.toString()})`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason: budgetReason,
                metadata: {
                  action: 'issue_system_release_decision',
                  decision: 'PROMOTE',
                  rolloutId: lockedPromoteRollout!.id,
                  cumulativeCostMicroUsd: rolloutCumulativeCost.toString(),
                  costCapMicroUsd: proposalCostCapMicroUsd.toString(),
                },
              });
              throw new OpcError('BUDGET_EXCEEDED', budgetReason, {
                proposalId: targetProposalId,
                rolloutId: lockedPromoteRollout!.id,
                cumulativeCostMicroUsd: rolloutCumulativeCost.toString(),
                costCapMicroUsd: proposalCostCapMicroUsd.toString(),
              });
            }
          }

          // 10. Persist immutable opc.system_release_decision & transition proposal + rollout
          const decisionRecord = await buildAndInsertDecision(
            gateResult.netSavingsMicroUsd,
            fullCostComparisonRecord,
          );

          if (decisionKind === 'CANARY') {
            assertSystemProposalTransition(propRow.status, 'CANARY');
            const unknownEffects = await collectLiveUnknownExternalEffectsInTx(
              tx.client,
              tx.companyId,
            );

            const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
              `UPDATE opc.system_change_proposal
               SET status = 'CANARY',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
              [tx.companyId, targetProposalId],
            );
            const updatedProposal = mapSystemProposalRow(updPropRes.rows[0]!);

            const newRolloutId = canaryRolloutId(randomUUID());
            const insRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `INSERT INTO opc.canary_rollout_state (
                 id, company_id, proposal_id, release_decision_id, mutex_group,
                 current_traffic_bps, traffic_cap_bps, cumulative_cost_micro_usd,
                 cost_cap_micro_usd, status, fenced_worker_epoch,
                 unresolved_external_effects_count, historical_facts_preserved,
                 rollback_reason, version, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 $6, $7, $8,
                 $9, 'CANARY_ACTIVE', 1,
                 $10, true,
                 NULL, 1, $11::timestamptz, $11::timestamptz
               )
               RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
              [
                newRolloutId,
                tx.companyId,
                targetProposalId,
                decisionRecord.decisionId,
                propRow.mutex_group,
                effectiveTrafficBps,
                proposalTrafficCapBps,
                initialRolloutCumulativeCost.toString(),
                proposalCostCapMicroUsd.toString(),
                unknownEffects.count,
                tx.nowIso,
              ],
            );
            const createdRollout = mapCanaryRolloutRow(insRolloutRes.rows[0]!);

            const result: IssueSystemReleaseDecisionResult = {
              decision: decisionRecord,
              proposal: updatedProposal,
              rollout: createdRollout,
              rollbackLog: null,
              netSavingsMicroUsd: gateResult.netSavingsMicroUsd,
            };

            return {
              result,
              receiptResult: serializeForCommandReceipt(
                result,
              ) as IssueSystemReleaseDecisionResult,
              targetType: 'system_release_decision',
              targetId: decisionRecord.decisionId,
              auditSummary: `Human approver ${tx.actor.principalId} issued CANARY decision ${decisionRecord.decisionId} (rollout=${createdRollout.rolloutId}, trafficBps=${createdRollout.currentTrafficBps})`,
              auditMetadata: {
                proposalId: targetProposalId,
                attestationId: targetAttestationId,
                decision: 'CANARY',
                rolloutId: createdRollout.rolloutId,
                trafficBps: createdRollout.currentTrafficBps,
                netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
              },
              events: [
                {
                  eventType: 'SYSTEM_RELEASE_DECISION_ISSUED',
                  aggregateType: 'system_release_decision',
                  aggregateId: decisionRecord.decisionId,
                  correlationKey: targetProposalId,
                  payload: {
                    decisionId: decisionRecord.decisionId,
                    proposalId: targetProposalId,
                    attestationId: targetAttestationId,
                    decision: 'CANARY',
                    proposalStatus: updatedProposal.status,
                    rolloutId: createdRollout.rolloutId,
                    rolloutStatus: createdRollout.status,
                    currentTrafficBps: createdRollout.currentTrafficBps,
                    netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
                    decisionDigest: decisionRecord.decisionDigest,
                  },
                },
              ],
            };
          }

          // decisionKind === 'PROMOTE'
          const promoteRolloutRow = lockedPromoteRollout!;
          assertCanaryRolloutTransition(promoteRolloutRow.status, 'PROMOTED');
          assertSystemProposalTransition(propRow.status, 'ACTIVE');

          const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
            `UPDATE opc.canary_rollout_state
             SET status = 'PROMOTED',
                 current_traffic_bps = $3,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
            [tx.companyId, promoteRolloutRow.id, effectiveTrafficBps],
          );
          const promotedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);

          const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
            `UPDATE opc.system_change_proposal
             SET status = 'ACTIVE',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
            [tx.companyId, targetProposalId],
          );
          const activeProposal = mapSystemProposalRow(updPropRes.rows[0]!);

          // Atomically append immutable baseline history & advance authoritative opc.system_scope_baseline (B4 F-003 / F-007 / F-010)
          const promotedReleaseRef = `release:${targetProposalId}:${targetCandidateHash.slice(0, 12)}`;
          const expectedBaselineVersion = parseSafeIntColumn(
            scopeBaselineRow.version,
            'system_scope_baseline.version',
          );
          const histMetaRes = await tx.client.query<{
            readonly row_count: string;
            readonly max_seq: string;
          }>(
            `SELECT COUNT(*)::text AS row_count,
                    COALESCE(MAX(sequence_no), 0)::text AS max_seq
             FROM opc.system_scope_baseline_history
             WHERE company_id = $1 AND scope_ref = $2`,
            [tx.companyId, propRow.scope_ref],
          );
          const existingHistoryCount = Number.parseInt(histMetaRes.rows[0]?.row_count ?? '0', 10);
          let nextHistorySeq = BigInt(histMetaRes.rows[0]?.max_seq ?? '0') + 1n;

          if (existingHistoryCount === 0) {
            await tx.client.query(
              `INSERT INTO opc.system_scope_baseline_history (
                 id, company_id, scope_ref, baseline_hash, release_ref,
                 proposal_id, artifact_ref, artifact_sha256, sequence_no, recorded_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
              [
                randomUUID(),
                tx.companyId,
                propRow.scope_ref,
                scopeBaselineRow.current_baseline_hash,
                scopeBaselineRow.active_release_ref,
                scopeBaselineRow.active_proposal_id,
                scopeBaselineRow.active_artifact_ref,
                scopeBaselineRow.active_artifact_sha256,
                nextHistorySeq.toString(),
                tx.nowIso,
              ],
            );
            nextHistorySeq += 1n;
          }

          await tx.client.query(
            `INSERT INTO opc.system_scope_baseline_history (
               id, company_id, scope_ref, baseline_hash, release_ref,
               proposal_id, artifact_ref, artifact_sha256, sequence_no, recorded_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
            [
              randomUUID(),
              tx.companyId,
              propRow.scope_ref,
              targetCandidateHash,
              promotedReleaseRef,
              targetProposalId,
              attRow.candidate_artifact_ref,
              attRow.candidate_artifact_sha256,
              nextHistorySeq.toString(),
              tx.nowIso,
            ],
          );

          const updBaselineRes = await tx.client.query<{ readonly version: string | number }>(
            `UPDATE opc.system_scope_baseline
             SET previous_baseline_hash = current_baseline_hash,
                 previous_release_ref = active_release_ref,
                 previous_proposal_id = active_proposal_id,
                 current_baseline_hash = $3,
                 active_proposal_id = $4,
                 active_release_ref = $5,
                 active_artifact_ref = $6,
                 active_artifact_sha256 = $7,
                 scope_halted = false,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND scope_ref = $2 AND version = $8
             RETURNING version`,
            [
              tx.companyId,
              propRow.scope_ref,
              targetCandidateHash,
              targetProposalId,
              promotedReleaseRef,
              attRow.candidate_artifact_ref,
              attRow.candidate_artifact_sha256,
              expectedBaselineVersion,
            ],
          );
          if (updBaselineRes.rows.length === 0) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Concurrent modification detected on system_scope_baseline for scope '${propRow.scope_ref}'`,
              {
                proposalId: targetProposalId,
                scopeRef: propRow.scope_ref,
                expectedVersion: expectedBaselineVersion,
              },
            );
          }

          const result: IssueSystemReleaseDecisionResult = {
            decision: decisionRecord,
            proposal: activeProposal,
            rollout: promotedRollout,
            rollbackLog: null,
            netSavingsMicroUsd: gateResult.netSavingsMicroUsd,
          };

          return {
            result,
            receiptResult: serializeForCommandReceipt(
              result,
            ) as IssueSystemReleaseDecisionResult,
            targetType: 'system_release_decision',
            targetId: decisionRecord.decisionId,
            auditSummary: `Human approver ${tx.actor.principalId} issued PROMOTE decision ${decisionRecord.decisionId} (rollout=${promotedRollout.rolloutId}, trafficBps=${promotedRollout.currentTrafficBps})`,
            auditMetadata: {
              proposalId: targetProposalId,
              attestationId: targetAttestationId,
              decision: 'PROMOTE',
              rolloutId: promotedRollout.rolloutId,
              trafficBps: promotedRollout.currentTrafficBps,
              netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
              promotedBaselineHash: targetCandidateHash,
            },
            events: [
              {
                eventType: 'SYSTEM_RELEASE_DECISION_ISSUED',
                aggregateType: 'system_release_decision',
                aggregateId: decisionRecord.decisionId,
                correlationKey: targetProposalId,
                payload: {
                  decisionId: decisionRecord.decisionId,
                  proposalId: targetProposalId,
                  attestationId: targetAttestationId,
                  decision: 'PROMOTE',
                  proposalStatus: activeProposal.status,
                  rolloutId: promotedRollout.rolloutId,
                  rolloutStatus: promotedRollout.status,
                  currentTrafficBps: promotedRollout.currentTrafficBps,
                  netSavingsMicroUsd: gateResult.netSavingsMicroUsd.toString(),
                  promotedBaselineHash: targetCandidateHash,
                  decisionDigest: decisionRecord.decisionDigest,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'system_change_proposal',
          targetId: targetProposalId,
          reason: error.message,
          metadata: {
            action: 'issue_system_release_decision',
            decision: decisionKind,
            attestationId: targetAttestationId,
          },
        };
      }
      return null;
    },
  );

  if (execRes.replayed) {
    return {
      ...execRes,
      result: reviveIssueReleaseDecisionResult(execRes.result),
    };
  }
  return execRes;
}

// ============================================================================
// 2. Canary Telemetry & Automatic SLO/Security/Cost Rollback (`RouteOrgRequest`)
// ============================================================================

/**
 * Records an immutable `opc.canary_telemetry_observation` (`RouteOrgRequest`), enforces
 * closed sample conservation, evaluates `evaluateCanaryRolloutGuard`, and atomically
 * expands traffic, halts on incompatible data migration (`ADV-11`), or executes
 * non-resurrectable `AUTO_ROLLBACK_QUARANTINE` with old-worker fencing and `XI-15`
 * preservation of historical facts and unresolved external reconciliation refs.
 */
export async function recordCanaryTelemetryAndGuard(
  bus: CommandBus,
  input: RecordCanaryTelemetryAndGuardInput,
): Promise<CommandExecutionResult<RecordCanaryTelemetryAndGuardResult>> {
  rejectRemovedInputFields(input, ['combinedRegressionPassed']);

  const targetRolloutId = canaryRolloutId(input.rolloutId);
  const telemetryOnly = assertBooleanField(input.telemetryOnly ?? false, 'telemetryOnly');
  let requestedTrafficBps: number | undefined;
  if (telemetryOnly) {
    if (input.requestedTrafficBps !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'requestedTrafficBps must not be specified when telemetryOnly is true',
        { requestedTrafficBps: input.requestedTrafficBps },
      );
    }
  } else {
    requestedTrafficBps = assertBoundedInt(
      input.requestedTrafficBps,
      'requestedTrafficBps',
      1,
      FULL_BPS,
    );
  }
  const sampleSize = assertNonNegativePgInt32(
    assertUnknownNonNegativeSafeInt(input.sampleSize, 'sampleSize'),
    'sampleSize',
  );
  const observedPasses = assertNonNegativePgInt32(
    assertUnknownNonNegativeSafeInt(input.observedPasses, 'observedPasses'),
    'observedPasses',
  );
  const unknownCount = assertNonNegativePgInt32(
    assertUnknownNonNegativeSafeInt(input.unknownCount, 'unknownCount'),
    'unknownCount',
  );
  if (unknownCount > sampleSize || observedPasses > sampleSize - unknownCount) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount are required',
      { sampleSize, observedPasses, unknownCount },
    );
  }
  const errorBudgetRemainingBps = assertBoundedInt(
    input.errorBudgetRemainingBps,
    'errorBudgetRemainingBps',
    -FULL_BPS,
    FULL_BPS,
  );
  const sloBreached = assertBooleanField(input.sloBreached, 'sloBreached');
  const securityAlert = assertBooleanField(input.securityAlert, 'securityAlert');
  const qualityRegression = assertBooleanField(input.qualityRegression, 'qualityRegression');
  const incompatibleDataMigration = assertBooleanField(
    input.incompatibleDataMigration ?? false,
    'incompatibleDataMigration',
  );
  const incrementalCostMicroUsd = assertNonNegativeMicroUsdBigInt(
    input.incrementalCostMicroUsd,
    'incrementalCostMicroUsd',
  );
  const combinedRegressionAttestationId =
    input.combinedRegressionAttestationId !== undefined
      ? assertUuidString(input.combinedRegressionAttestationId, 'combinedRegressionAttestationId')
      : undefined;
  const callerReconcileRefs =
    input.reconcileRefs !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.reconcileRefs, 'reconcileRefs')
      : [];
  const reason =
    input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : undefined;

  const execRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RecordCanaryTelemetryAndGuardResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'canary_rollout_state',
          targetId: targetRolloutId,
          metadata: { action: 'record_canary_telemetry_and_guard' },
        },
        payload: {
          action: 'record_canary_telemetry_and_guard',
          rolloutId: targetRolloutId,
          ...(telemetryOnly
            ? { telemetryOnly: true, requestedTrafficBps: null }
            : { requestedTrafficBps }),
          sampleSize,
          observedPasses,
          unknownCount,
          errorBudgetRemainingBps,
          sloBreached,
          securityAlert,
          qualityRegression,
          incompatibleDataMigration,
          incrementalCostMicroUsd: incrementalCostMicroUsd.toString(),
          combinedRegressionAttestationId: combinedRegressionAttestationId ?? null,
          reconcileRefs: callerReconcileRefs,
          reason: reason ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.canary_rollout_state', id: targetRolloutId },
            { table: 'opc.combined_regression_attestation', id: combinedRegressionAttestationId },
          ]),
        handler: async (tx) => {
          if (tx.actor.kind === 'agent') {
            const denyReason = 'Agent principals cannot record canary telemetry or expand traffic';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'canary_rollout_state',
              targetId: targetRolloutId,
              reason: denyReason,
              metadata: {
                action: 'record_canary_telemetry_and_guard',
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              rolloutId: targetRolloutId,
              actorKind: tx.actor.kind,
            });
          }

          const rolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
            `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
             FROM opc.canary_rollout_state
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetRolloutId],
          );
          const rolloutRow = rolloutRes.rows[0];
          if (rolloutRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Canary rollout not found or access denied',
            );
          }

          const propRes = await tx.client.query<RawSystemChangeProposalRow>(
            `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
             FROM opc.system_change_proposal
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, rolloutRow.proposal_id],
          );
          const propRow = propRes.rows[0];
          if (propRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System change proposal not found or access denied',
            );
          }

          if (
            rolloutRow.status === 'AUTO_ROLLED_BACK' ||
            rolloutRow.status === 'QUARANTINED' ||
            propRow.status === 'REJECTED' ||
            propRow.status === 'QUARANTINED' ||
            propRow.status === 'ROLLED_BACK'
          ) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot record canary telemetry for terminal non-resurrectable rollout ${targetRolloutId} (rolloutStatus=${rolloutRow.status}, proposalStatus=${propRow.status})`,
              {
                rolloutId: targetRolloutId,
                rolloutStatus: rolloutRow.status,
                proposalStatus: propRow.status,
              },
            );
          }

          const overlappingRollouts =
            rolloutRow.mutex_group !== null
              ? await loadOverlappingMutexRolloutsInTx(
                  tx.client,
                  tx.companyId,
                  rolloutRow.mutex_group,
                  rolloutRow.proposal_id,
                )
              : [];
          const overlappingMutexActive = overlappingRollouts.length > 0;

          const unknownEffects = await collectLiveUnknownExternalEffectsInTx(
            tx.client,
            tx.companyId,
          );
          const combinedReconcileRefs = [
            ...new Set([...unknownEffects.refs, ...callerReconcileRefs]),
          ];

          const currentTrafficBps = parseSafeIntColumn(
            rolloutRow.current_traffic_bps,
            'canary_rollout_state.current_traffic_bps',
          );
          const effectiveRequestedTrafficBps = telemetryOnly
            ? currentTrafficBps
            : requestedTrafficBps!;
          const trafficCapBps = parseSafeIntColumn(
            rolloutRow.traffic_cap_bps,
            'canary_rollout_state.traffic_cap_bps',
          );
          const currentCumulativeCost = nonNegativeMicroUsd(
            parseBigIntColumn(
              rolloutRow.cumulative_cost_micro_usd,
              'canary_rollout_state.cumulative_cost_micro_usd',
            ),
          );
          const costCapMicroUsd = nonNegativeMicroUsd(
            parseBigIntColumn(
              rolloutRow.cost_cap_micro_usd,
              'canary_rollout_state.cost_cap_micro_usd',
            ),
          );
          const projectedCumulativeCost = nonNegativeMicroUsd(
            currentCumulativeCost + incrementalCostMicroUsd,
          );

          const isBreachOrHalt =
            incompatibleDataMigration ||
            sloBreached ||
            securityAlert ||
            qualityRegression ||
            errorBudgetRemainingBps < 0 ||
            projectedCumulativeCost > costCapMicroUsd ||
            rolloutRow.status === 'HALTED_MIGRATION';

          let combinedRegressionPassed = false;
          if (
            !isBreachOrHalt &&
            effectiveRequestedTrafficBps > currentTrafficBps &&
            rolloutRow.status !== 'PROMOTED'
          ) {
            if (overlappingMutexActive) {
              if (combinedRegressionAttestationId === undefined) {
                const overlapDenyReason = `Expanding canary rollout ${targetRolloutId} while overlapping mutex_group '${rolloutRow.mutex_group}' rollouts are active requires a verified combinedRegressionAttestationId`;
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'RouteOrgRequest',
                  targetType: 'canary_rollout_state',
                  targetId: targetRolloutId,
                  reason: overlapDenyReason,
                  metadata: {
                    action: 'record_canary_telemetry_and_guard',
                    mutexGroup: rolloutRow.mutex_group,
                    overlappingProposalIds: overlappingRollouts.map((r) => r.proposalId),
                  },
                });
                throw new OpcError('FORBIDDEN', overlapDenyReason, {
                  rolloutId: targetRolloutId,
                  mutexGroup: rolloutRow.mutex_group,
                  overlappingProposalIds: overlappingRollouts.map((r) => r.proposalId),
                });
              }
              await verifyCombinedRegressionAttestationInTx(tx.client, {
                companyId: tx.companyId,
                attestationId: combinedRegressionAttestationId,
                expectedMutexGroup: rolloutRow.mutex_group!,
                requiredProposals: [
                  { proposalId: propRow.id, candidateHash: propRow.candidate_hash },
                  ...overlappingRollouts.map((r) => ({
                    proposalId: r.proposalId,
                    candidateHash: r.candidateHash,
                  })),
                ],
                audit: {
                  principalId: tx.actor.principalId,
                  operation: 'RouteOrgRequest',
                  targetType: 'canary_rollout_state',
                  targetId: targetRolloutId,
                },
                setDeniedAudit,
              });
              combinedRegressionPassed = true;
            } else if (
              combinedRegressionAttestationId !== undefined &&
              rolloutRow.mutex_group !== null
            ) {
              await verifyCombinedRegressionAttestationInTx(tx.client, {
                companyId: tx.companyId,
                attestationId: combinedRegressionAttestationId,
                expectedMutexGroup: rolloutRow.mutex_group,
                requiredProposals: [
                  { proposalId: propRow.id, candidateHash: propRow.candidate_hash },
                ],
                audit: {
                  principalId: tx.actor.principalId,
                  operation: 'RouteOrgRequest',
                  targetType: 'canary_rollout_state',
                  targetId: targetRolloutId,
                },
                setDeniedAudit,
              });
              combinedRegressionPassed = true;
            }
          }

          const guardDecision = evaluateCanaryRolloutGuard({
            currentStatus: rolloutRow.status,
            currentTrafficBps,
            requestedTrafficBps: effectiveRequestedTrafficBps,
            trafficCapBps,
            cumulativeCostMicroUsd: projectedCumulativeCost,
            costCapMicroUsd,
            errorBudgetRemainingBps: BigInt(errorBudgetRemainingBps),
            sloBreached,
            securityAlert,
            qualityRegression,
            incompatibleDataMigration,
            overlappingMutexActive,
            combinedRegressionPassed,
            unresolvedExternalActionCount: combinedReconcileRefs.length,
          });

          const observationId = randomUUID();
          const obsRes = await tx.client.query<RawCanaryTelemetryObservationRow>(
            `INSERT INTO opc.canary_telemetry_observation (
               id, company_id, rollout_id, observed_traffic_bps, sample_size,
               observed_passes, unknown_count, error_budget_remaining_bps,
               slo_breached, security_alert, quality_regression,
               incompatible_data_migration, incremental_cost_micro_usd,
               action_taken, recorded_by_principal_id, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8,
               $9, $10, $11,
               $12, $13,
               $14, $15, $16::timestamptz
             )
             RETURNING ${CANARY_TELEMETRY_OBSERVATION_COLUMNS}`,
            [
              observationId,
              tx.companyId,
              targetRolloutId,
              currentTrafficBps,
              sampleSize,
              observedPasses,
              unknownCount,
              errorBudgetRemainingBps,
              sloBreached,
              securityAlert,
              qualityRegression,
              incompatibleDataMigration,
              incrementalCostMicroUsd.toString(),
              guardDecision.action,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );
          const observation = mapCanaryTelemetryRow(obsRes.rows[0]!);
          const rollbackPlan = mapRollbackPlanFromJson(propRow.rollback_plan_json);

          if (guardDecision.action === 'AUTO_ROLLBACK_QUARANTINE') {
            const effectiveReason =
              reason ??
              (guardDecision.reasons.length > 0
                ? guardDecision.reasons.join('; ')
                : 'canary_slo_auto_rollback');
            assertCanaryRolloutTransition(rolloutRow.status, 'AUTO_ROLLED_BACK');
            assertSystemProposalTransition(propRow.status, 'QUARANTINED');

            const fencedWorkerCount = await fenceActiveWorkersForCanaryInTx(
              tx.client,
              tx.companyId,
              tx.nowIso,
            );

            const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `UPDATE opc.canary_rollout_state
               SET status = 'AUTO_ROLLED_BACK',
                   current_traffic_bps = 0,
                   cumulative_cost_micro_usd = $3,
                   fenced_worker_epoch = fenced_worker_epoch + 1,
                   unresolved_external_effects_count = $4,
                   rollback_reason = $5,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
              [
                tx.companyId,
                targetRolloutId,
                projectedCumulativeCost.toString(),
                combinedReconcileRefs.length,
                effectiveReason,
              ],
            );
            const updatedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);

            const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
              `UPDATE opc.system_change_proposal
               SET status = 'QUARANTINED',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
              [tx.companyId, propRow.id],
            );
            const updatedProposal = mapSystemProposalRow(updPropRes.rows[0]!);

            await restoreScopeBaselineIfOwnerInTx(
              tx.client,
              tx.companyId,
              propRow.scope_ref,
              propRow.id,
              propRow.candidate_hash,
            );

            const rollbackLog = await insertRollbackExecutionLogInTx(tx.client, {
              companyId: tx.companyId,
              proposalId: updatedProposal.proposalId,
              rolloutId: updatedRollout.rolloutId,
              previousReleaseRef: rollbackPlan.previousReleaseRef,
              dataMigrationCompatible: rollbackPlan.dataMigrationCompatible,
              fencedWorkerCount,
              fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch,
              reconcileRefs: combinedReconcileRefs,
              irreversibleEffectsReconciled: combinedReconcileRefs.length === 0,
              executedByPrincipalId: tx.actor.principalId,
              reason: effectiveReason,
              recordedAtIso: tx.nowIso,
            });

            const result: RecordCanaryTelemetryAndGuardResult = {
              observation,
              rollout: updatedRollout,
              proposal: updatedProposal,
              guardDecision,
              rollbackLog,
            };

            return {
              result,
              receiptResult: serializeForCommandReceipt(
                result,
              ) as RecordCanaryTelemetryAndGuardResult,
              targetType: 'canary_rollout_state',
              targetId: updatedRollout.rolloutId,
              auditSummary: `Canary rollout ${updatedRollout.rolloutId} AUTO_ROLLED_BACK and proposal ${updatedProposal.proposalId} QUARANTINED (${effectiveReason})`,
              auditMetadata: {
                rolloutId: updatedRollout.rolloutId,
                proposalId: updatedProposal.proposalId,
                observationId: observation.observationId,
                rollbackLogId: rollbackLog.rollbackLogId,
                actionTaken: guardDecision.action,
                fencedWorkerCount,
                fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch.toString(),
                unresolvedExternalEffectsCount: updatedRollout.unresolvedExternalEffectsCount,
                reasons: guardDecision.reasons,
                ...(telemetryOnly ? { telemetryOnly: true } : {}),
              },
              events: [
                {
                  eventType: 'CANARY_AUTO_ROLLED_BACK',
                  aggregateType: 'canary_rollout_state',
                  aggregateId: updatedRollout.rolloutId,
                  correlationKey: updatedProposal.proposalId,
                  payload: {
                    rolloutId: updatedRollout.rolloutId,
                    proposalId: updatedProposal.proposalId,
                    observationId: observation.observationId,
                    rollbackLogId: rollbackLog.rollbackLogId,
                    rolloutStatus: updatedRollout.status,
                    proposalStatus: updatedProposal.status,
                    currentTrafficBps: updatedRollout.currentTrafficBps,
                    fencedWorkerCount,
                    fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch.toString(),
                    unresolvedExternalEffectsCount: updatedRollout.unresolvedExternalEffectsCount,
                    historicalFactsPreserved: true,
                    reasons: guardDecision.reasons,
                    ...(telemetryOnly ? { telemetryOnly: true } : {}),
                  },
                },
              ],
            };
          }

          if (guardDecision.action === 'HALT_INCOMPATIBLE_MIGRATION') {
            const effectiveReason =
              reason ??
              (guardDecision.reasons.length > 0
                ? guardDecision.reasons.join('; ')
                : 'incompatible_data_migration_halts_rollback_switch');
            if (rolloutRow.status !== 'HALTED_MIGRATION') {
              assertCanaryRolloutTransition(rolloutRow.status, 'HALTED_MIGRATION');
            }

            const fencedWorkerCount = await fenceActiveWorkersForCanaryInTx(
              tx.client,
              tx.companyId,
              tx.nowIso,
            );

            const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `UPDATE opc.canary_rollout_state
               SET status = 'HALTED_MIGRATION',
                   current_traffic_bps = $3,
                   cumulative_cost_micro_usd = $4,
                   fenced_worker_epoch = fenced_worker_epoch + 1,
                   unresolved_external_effects_count = $5,
                   rollback_reason = $6,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
              [
                tx.companyId,
                targetRolloutId,
                currentTrafficBps,
                projectedCumulativeCost.toString(),
                combinedReconcileRefs.length,
                effectiveReason,
              ],
            );
            const updatedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);
            const currentProposal = mapSystemProposalRow(propRow);

            const rollbackLog = await insertRollbackExecutionLogInTx(tx.client, {
              companyId: tx.companyId,
              proposalId: currentProposal.proposalId,
              rolloutId: updatedRollout.rolloutId,
              previousReleaseRef: rollbackPlan.previousReleaseRef,
              dataMigrationCompatible: false,
              fencedWorkerCount,
              fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch,
              reconcileRefs: combinedReconcileRefs,
              irreversibleEffectsReconciled: false,
              executedByPrincipalId: tx.actor.principalId,
              reason: effectiveReason,
              recordedAtIso: tx.nowIso,
            });

            const result: RecordCanaryTelemetryAndGuardResult = {
              observation,
              rollout: updatedRollout,
              proposal: currentProposal,
              guardDecision,
              rollbackLog,
            };

            return {
              result,
              receiptResult: serializeForCommandReceipt(
                result,
              ) as RecordCanaryTelemetryAndGuardResult,
              targetType: 'canary_rollout_state',
              targetId: updatedRollout.rolloutId,
              auditSummary: `Canary rollout ${updatedRollout.rolloutId} halted (HALTED_MIGRATION) on incompatible data migration`,
              auditMetadata: {
                rolloutId: updatedRollout.rolloutId,
                proposalId: currentProposal.proposalId,
                observationId: observation.observationId,
                rollbackLogId: rollbackLog.rollbackLogId,
                actionTaken: guardDecision.action,
                fencedWorkerCount,
                fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch.toString(),
                trafficBps: updatedRollout.currentTrafficBps,
                ...(telemetryOnly ? { telemetryOnly: true } : {}),
              },
              events: [
                {
                  eventType: 'CANARY_MIGRATION_HALTED',
                  aggregateType: 'canary_rollout_state',
                  aggregateId: updatedRollout.rolloutId,
                  correlationKey: currentProposal.proposalId,
                  payload: {
                    rolloutId: updatedRollout.rolloutId,
                    proposalId: currentProposal.proposalId,
                    observationId: observation.observationId,
                    rollbackLogId: rollbackLog.rollbackLogId,
                    rolloutStatus: updatedRollout.status,
                    currentTrafficBps: updatedRollout.currentTrafficBps,
                    fencedWorkerCount,
                    fencedWorkerEpoch: updatedRollout.fencedWorkerEpoch.toString(),
                    dataMigrationCompatible: false,
                    ...(telemetryOnly ? { telemetryOnly: true } : {}),
                  },
                },
              ],
            };
          }

          // Healthy observation: EXPAND or CONTINUE
          const nextRolloutStatus: CanaryRolloutStatus =
            !telemetryOnly && guardDecision.action === 'EXPAND' && rolloutRow.status !== 'PROMOTED'
              ? 'EXPANDING'
              : rolloutRow.status;
          if (nextRolloutStatus !== rolloutRow.status) {
            assertCanaryRolloutTransition(rolloutRow.status, nextRolloutStatus);
          }

          const nextTrafficBps =
            telemetryOnly || rolloutRow.status === 'PROMOTED'
              ? currentTrafficBps
              : guardDecision.nextTrafficBps;

          const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
            `UPDATE opc.canary_rollout_state
             SET status = $3,
                 current_traffic_bps = $4,
                 cumulative_cost_micro_usd = $5,
                 unresolved_external_effects_count = $6,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
            [
              tx.companyId,
              targetRolloutId,
              nextRolloutStatus,
              nextTrafficBps,
              projectedCumulativeCost.toString(),
              combinedReconcileRefs.length,
            ],
          );
          const updatedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);
          const currentProposal = mapSystemProposalRow(propRow);

          const result: RecordCanaryTelemetryAndGuardResult = {
            observation,
            rollout: updatedRollout,
            proposal: currentProposal,
            guardDecision,
            rollbackLog: null,
          };

          const eventType =
            !telemetryOnly && guardDecision.action === 'EXPAND'
              ? 'CANARY_TRAFFIC_EXPANDED'
              : 'CANARY_TELEMETRY_RECORDED';

          return {
            result,
            receiptResult: serializeForCommandReceipt(
              result,
            ) as RecordCanaryTelemetryAndGuardResult,
            targetType: 'canary_rollout_state',
            targetId: updatedRollout.rolloutId,
            auditSummary: `Recorded canary telemetry (${guardDecision.action}) for rollout ${updatedRollout.rolloutId} (trafficBps=${updatedRollout.currentTrafficBps})`,
            auditMetadata: {
              rolloutId: updatedRollout.rolloutId,
              proposalId: currentProposal.proposalId,
              observationId: observation.observationId,
              actionTaken: guardDecision.action,
              trafficBps: updatedRollout.currentTrafficBps,
              cumulativeCostMicroUsd: updatedRollout.cumulativeCostMicroUsd.toString(),
              reasons: guardDecision.reasons,
              ...(telemetryOnly ? { telemetryOnly: true } : {}),
            },
            events: [
              {
                eventType,
                aggregateType: 'canary_rollout_state',
                aggregateId: updatedRollout.rolloutId,
                correlationKey: currentProposal.proposalId,
                payload: {
                  rolloutId: updatedRollout.rolloutId,
                  proposalId: currentProposal.proposalId,
                  observationId: observation.observationId,
                  actionTaken: guardDecision.action,
                  rolloutStatus: updatedRollout.status,
                  currentTrafficBps: updatedRollout.currentTrafficBps,
                  cumulativeCostMicroUsd: updatedRollout.cumulativeCostMicroUsd.toString(),
                  reasons: guardDecision.reasons,
                  ...(telemetryOnly ? { telemetryOnly: true } : {}),
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'RouteOrgRequest',
          targetType: 'canary_rollout_state',
          targetId: targetRolloutId,
          reason: error.message,
          metadata: { action: 'record_canary_telemetry_and_guard' },
        };
      }
      return null;
    },
  );

  if (execRes.replayed) {
    return {
      ...execRes,
      result: reviveRecordCanaryTelemetryResult(execRes.result),
    };
  }
  return execRes;
}

// ============================================================================
// 3. Manual System Rollback (`PublishCapability`, `human | service` ONLY)
// ============================================================================

/**
 * Executes an explicit operator/service rollback (`PublishCapability`, `human | service` only),
 * respecting `ADV-11` incompatible data-migration halts, fencing active worker leases,
 * preserving all historical facts (`XI-15`), recording immutable `opc.rollback_execution_log`,
 * and preventing resurrection of rolled-back rollouts/proposals.
 */
export async function executeManualSystemRollback(
  bus: CommandBus,
  input: ExecuteManualSystemRollbackInput,
): Promise<CommandExecutionResult<ExecuteManualSystemRollbackResult>> {
  const targetRolloutId = canaryRolloutId(input.rolloutId);
  const reason = assertNonEmptyText(input.reason, 'reason');
  const callerReconcileRefs =
    input.reconcileRefs !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.reconcileRefs, 'reconcileRefs')
      : [];
  const markIrreversibleReconciled = assertBooleanField(
    input.markIrreversibleReconciled ?? false,
    'markIrreversibleReconciled',
  );

  const execRes = await executeWithDeniedAudit(
    async () =>
      await bus.execute<ExecuteManualSystemRollbackResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'canary_rollout_state',
          targetId: targetRolloutId,
          metadata: { action: 'execute_manual_system_rollback' },
        },
        payload: {
          action: 'execute_manual_system_rollback',
          rolloutId: targetRolloutId,
          reason,
          reconcileRefs: callerReconcileRefs,
          markIrreversibleReconciled,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.canary_rollout_state', id: targetRolloutId },
          ]),
        handler: async (tx) => {
          const rolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
            `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
             FROM opc.canary_rollout_state
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetRolloutId],
          );
          const rolloutRow = rolloutRes.rows[0];
          if (rolloutRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Canary rollout not found or access denied',
            );
          }

          const propRes = await tx.client.query<RawSystemChangeProposalRow>(
            `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
             FROM opc.system_change_proposal
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, rolloutRow.proposal_id],
          );
          const propRow = propRes.rows[0];
          if (propRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System change proposal not found or access denied',
            );
          }

          if (
            rolloutRow.status === 'AUTO_ROLLED_BACK' ||
            rolloutRow.status === 'QUARANTINED' ||
            propRow.status === 'REJECTED' ||
            propRow.status === 'QUARANTINED' ||
            propRow.status === 'ROLLED_BACK'
          ) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot manually roll back terminal rollout ${targetRolloutId} (rolloutStatus=${rolloutRow.status}, proposalStatus=${propRow.status})`,
              {
                rolloutId: targetRolloutId,
                rolloutStatus: rolloutRow.status,
                proposalStatus: propRow.status,
              },
            );
          }

          const rollbackPlan = mapRollbackPlanFromJson(propRow.rollback_plan_json);
          const unknownEffects = await collectLiveUnknownExternalEffectsInTx(
            tx.client,
            tx.companyId,
          );
          const combinedReconcileRefs = [
            ...new Set([...unknownEffects.refs, ...callerReconcileRefs]),
          ];
          const fencedWorkerCount = await fenceActiveWorkersForCanaryInTx(
            tx.client,
            tx.companyId,
            tx.nowIso,
          );

          // ADV-11: Incompatible data migration halts as HALTED_MIGRATION on first manual rollback rather than force-switching
          if (!rollbackPlan.dataMigrationCompatible && rolloutRow.status !== 'HALTED_MIGRATION') {
            assertCanaryRolloutTransition(rolloutRow.status, 'HALTED_MIGRATION');
            const currentTrafficBps = parseSafeIntColumn(
              rolloutRow.current_traffic_bps,
              'canary_rollout_state.current_traffic_bps',
            );

            const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `UPDATE opc.canary_rollout_state
               SET status = 'HALTED_MIGRATION',
                   current_traffic_bps = $3,
                   fenced_worker_epoch = fenced_worker_epoch + 1,
                   unresolved_external_effects_count = $4,
                   rollback_reason = $5,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
              [
                tx.companyId,
                targetRolloutId,
                currentTrafficBps,
                combinedReconcileRefs.length,
                reason,
              ],
            );
            const haltedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);
            const currentProposal = mapSystemProposalRow(propRow);

            const rollbackLog = await insertRollbackExecutionLogInTx(tx.client, {
              companyId: tx.companyId,
              proposalId: currentProposal.proposalId,
              rolloutId: haltedRollout.rolloutId,
              previousReleaseRef: rollbackPlan.previousReleaseRef,
              dataMigrationCompatible: false,
              fencedWorkerCount,
              fencedWorkerEpoch: haltedRollout.fencedWorkerEpoch,
              reconcileRefs: combinedReconcileRefs,
              irreversibleEffectsReconciled: false,
              executedByPrincipalId: tx.actor.principalId,
              reason,
              recordedAtIso: tx.nowIso,
            });

            const result: ExecuteManualSystemRollbackResult = {
              rollout: haltedRollout,
              proposal: currentProposal,
              rollbackLog,
              haltedForIncompatibleMigration: true,
            };

            return {
              result,
              receiptResult: serializeForCommandReceipt(
                result,
              ) as ExecuteManualSystemRollbackResult,
              targetType: 'rollback_execution_log',
              targetId: rollbackLog.rollbackLogId,
              auditSummary: `Manual rollback halted rollout ${haltedRollout.rolloutId} in HALTED_MIGRATION due to incompatible data migration (${reason})`,
              auditMetadata: {
                rolloutId: haltedRollout.rolloutId,
                proposalId: currentProposal.proposalId,
                rollbackLogId: rollbackLog.rollbackLogId,
                haltedForIncompatibleMigration: true,
                fencedWorkerCount,
                fencedWorkerEpoch: haltedRollout.fencedWorkerEpoch.toString(),
              },
              events: [
                {
                  eventType: 'SYSTEM_MANUAL_ROLLBACK_EXECUTED',
                  aggregateType: 'rollback_execution_log',
                  aggregateId: rollbackLog.rollbackLogId,
                  correlationKey: currentProposal.proposalId,
                  payload: {
                    rollbackLogId: rollbackLog.rollbackLogId,
                    rolloutId: haltedRollout.rolloutId,
                    proposalId: currentProposal.proposalId,
                    rolloutStatus: haltedRollout.status,
                    proposalStatus: currentProposal.status,
                    haltedForIncompatibleMigration: true,
                    dataMigrationCompatible: false,
                    fencedWorkerCount,
                    fencedWorkerEpoch: haltedRollout.fencedWorkerEpoch.toString(),
                    historicalFactsPreserved: true,
                  },
                },
              ],
            };
          }

          assertCanaryRolloutTransition(rolloutRow.status, 'QUARANTINED');
          assertSystemProposalTransition(propRow.status, 'ROLLED_BACK');

          const updRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
            `UPDATE opc.canary_rollout_state
             SET status = 'QUARANTINED',
                 current_traffic_bps = 0,
                 fenced_worker_epoch = fenced_worker_epoch + 1,
                 unresolved_external_effects_count = $3,
                 rollback_reason = $4,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CANARY_ROLLOUT_STATE_COLUMNS}`,
            [tx.companyId, targetRolloutId, combinedReconcileRefs.length, reason],
          );
          const quarantinedRollout = mapCanaryRolloutRow(updRolloutRes.rows[0]!);

          const updPropRes = await tx.client.query<RawSystemChangeProposalRow>(
            `UPDATE opc.system_change_proposal
             SET status = 'ROLLED_BACK',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
            [tx.companyId, propRow.id],
          );
          const rolledBackProposal = mapSystemProposalRow(updPropRes.rows[0]!);

          await restoreScopeBaselineIfOwnerInTx(
            tx.client,
            tx.companyId,
            propRow.scope_ref,
            propRow.id,
            propRow.candidate_hash,
          );

          const irreversibleEffectsReconciled =
            combinedReconcileRefs.length === 0 ||
            (markIrreversibleReconciled && unknownEffects.count === 0);

          const rollbackLog = await insertRollbackExecutionLogInTx(tx.client, {
            companyId: tx.companyId,
            proposalId: rolledBackProposal.proposalId,
            rolloutId: quarantinedRollout.rolloutId,
            previousReleaseRef: rollbackPlan.previousReleaseRef,
            dataMigrationCompatible: rollbackPlan.dataMigrationCompatible,
            fencedWorkerCount,
            fencedWorkerEpoch: quarantinedRollout.fencedWorkerEpoch,
            reconcileRefs: combinedReconcileRefs,
            irreversibleEffectsReconciled,
            executedByPrincipalId: tx.actor.principalId,
            reason,
            recordedAtIso: tx.nowIso,
          });

          const result: ExecuteManualSystemRollbackResult = {
            rollout: quarantinedRollout,
            proposal: rolledBackProposal,
            rollbackLog,
            haltedForIncompatibleMigration: false,
          };

          return {
            result,
            receiptResult: serializeForCommandReceipt(
              result,
            ) as ExecuteManualSystemRollbackResult,
            targetType: 'rollback_execution_log',
            targetId: rollbackLog.rollbackLogId,
            auditSummary: `Executed manual system rollback on rollout ${quarantinedRollout.rolloutId} -> proposal ROLLED_BACK (${reason})`,
            auditMetadata: {
              rolloutId: quarantinedRollout.rolloutId,
              proposalId: rolledBackProposal.proposalId,
              rollbackLogId: rollbackLog.rollbackLogId,
              haltedForIncompatibleMigration: false,
              fencedWorkerCount,
              fencedWorkerEpoch: quarantinedRollout.fencedWorkerEpoch.toString(),
              irreversibleEffectsReconciled,
            },
            events: [
              {
                eventType: 'SYSTEM_MANUAL_ROLLBACK_EXECUTED',
                aggregateType: 'rollback_execution_log',
                aggregateId: rollbackLog.rollbackLogId,
                correlationKey: rolledBackProposal.proposalId,
                payload: {
                  rollbackLogId: rollbackLog.rollbackLogId,
                  rolloutId: quarantinedRollout.rolloutId,
                  proposalId: rolledBackProposal.proposalId,
                  rolloutStatus: quarantinedRollout.status,
                  proposalStatus: rolledBackProposal.status,
                  haltedForIncompatibleMigration: false,
                  dataMigrationCompatible: rollbackPlan.dataMigrationCompatible,
                  fencedWorkerCount,
                  fencedWorkerEpoch: quarantinedRollout.fencedWorkerEpoch.toString(),
                  irreversibleEffectsReconciled,
                  historicalFactsPreserved: true,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'canary_rollout_state',
          targetId: targetRolloutId,
          reason: error.message,
          metadata: { action: 'execute_manual_system_rollback' },
        };
      }
      return null;
    },
  );

  if (execRes.replayed) {
    return {
      ...execRes,
      result: reviveExecuteManualRollbackResult(execRes.result),
    };
  }
  return execRes;
}

// ============================================================================
// 4. Read-Only Queries (`QueryAuthorizedView`, zero `idempotencyKey`)
// ============================================================================

/**
 * Lists tenant immutable `opc.system_release_decision` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listReleaseDecisions(
  bus: CommandBus,
  input: ListReleaseDecisionsInput,
): Promise<CommandExecutionResult<readonly SystemReleaseDecisionRecord[]>> {
  const proposalFilter =
    input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const decisionFilter =
    input.decision !== undefined
      ? assertValidEnum<ReleaseDecisionKind>(
          input.decision,
          RELEASE_DECISION_KIND_SET,
          'decision',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execRes = await bus.execute<readonly SystemReleaseDecisionRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListReleaseDecisions',
      proposalId: proposalFilter,
      decision: decisionFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      proposalFilter !== null
        ? await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: proposalFilter },
          ])
        : {},
    handler: async (tx) => {
      const res = await tx.client.query<RawSystemReleaseDecisionRow>(
        `SELECT ${SYSTEM_RELEASE_DECISION_COLUMNS}
         FROM opc.system_release_decision
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR proposal_id = $2)
           AND ($3::text IS NULL OR decision = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, proposalFilter, decisionFilter, limit],
      );
      const records = res.rows.map(mapReleaseDecisionRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly SystemReleaseDecisionRecord[],
        targetType: 'system_release_decision',
        targetId: proposalFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} system release decision(s)`,
      };
    },
  });

  if (execRes.replayed) {
    return {
      ...execRes,
      result: execRes.result.map(reviveReleaseDecisionRecord),
    };
  }
  return execRes;
}

/**
 * Lists tenant `opc.canary_rollout_state` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listCanaryRollouts(
  bus: CommandBus,
  input: ListCanaryRolloutsInput,
): Promise<CommandExecutionResult<readonly CanaryRolloutStateRecord[]>> {
  const proposalFilter =
    input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<CanaryRolloutStatus>(
          input.status,
          CANARY_ROLLOUT_STATUS_SET,
          'status',
        )
      : null;
  const mutexGroupFilter =
    input.mutexGroup !== undefined ? assertNonEmptyText(input.mutexGroup, 'mutexGroup') : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execRes = await bus.execute<readonly CanaryRolloutStateRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCanaryRollouts',
      proposalId: proposalFilter,
      status: statusFilter,
      mutexGroup: mutexGroupFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      proposalFilter !== null
        ? await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: proposalFilter },
          ])
        : {},
    handler: async (tx) => {
      const res = await tx.client.query<RawCanaryRolloutStateRow>(
        `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
         FROM opc.canary_rollout_state
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR proposal_id = $2)
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR mutex_group = $4)
         ORDER BY updated_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, proposalFilter, statusFilter, mutexGroupFilter, limit],
      );
      const records = res.rows.map(mapCanaryRolloutRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly CanaryRolloutStateRecord[],
        targetType: 'canary_rollout_state',
        targetId: proposalFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} canary rollout(s)`,
      };
    },
  });

  if (execRes.replayed) {
    return {
      ...execRes,
      result: execRes.result.map(reviveCanaryRolloutRecord),
    };
  }
  return execRes;
}

/**
 * Lists tenant immutable `opc.canary_telemetry_observation` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listCanaryTelemetry(
  bus: CommandBus,
  input: ListCanaryTelemetryInput,
): Promise<CommandExecutionResult<readonly CanaryTelemetryObservationRecord[]>> {
  const rolloutFilter = input.rolloutId !== undefined ? canaryRolloutId(input.rolloutId) : null;
  const actionFilter =
    input.actionTaken !== undefined
      ? assertValidEnum<CanaryGuardAction>(
          input.actionTaken,
          CANARY_GUARD_ACTION_SET,
          'actionTaken',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execRes = await bus.execute<readonly CanaryTelemetryObservationRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCanaryTelemetry',
      rolloutId: rolloutFilter,
      actionTaken: actionFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      rolloutFilter !== null
        ? await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.canary_rollout_state', id: rolloutFilter },
          ])
        : {},
    handler: async (tx) => {
      const res = await tx.client.query<RawCanaryTelemetryObservationRow>(
        `SELECT ${CANARY_TELEMETRY_OBSERVATION_COLUMNS}
         FROM opc.canary_telemetry_observation
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR rollout_id = $2)
           AND ($3::text IS NULL OR action_taken = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, rolloutFilter, actionFilter, limit],
      );
      const records = res.rows.map(mapCanaryTelemetryRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly CanaryTelemetryObservationRecord[],
        targetType: 'canary_telemetry_observation',
        targetId: rolloutFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} canary telemetry observation(s)`,
      };
    },
  });

  if (execRes.replayed) {
    return {
      ...execRes,
      result: execRes.result.map(reviveCanaryTelemetryRecord),
    };
  }
  return execRes;
}

/**
 * Lists tenant immutable `opc.rollback_execution_log` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listRollbackLogs(
  bus: CommandBus,
  input: ListRollbackLogsInput,
): Promise<CommandExecutionResult<readonly RollbackExecutionLogRecord[]>> {
  const proposalFilter =
    input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const rolloutFilter = input.rolloutId !== undefined ? canaryRolloutId(input.rolloutId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execRes = await bus.execute<readonly RollbackExecutionLogRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListRollbackLogs',
      proposalId: proposalFilter,
      rolloutId: rolloutFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.system_change_proposal', id: proposalFilter },
        { table: 'opc.canary_rollout_state', id: rolloutFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawRollbackExecutionLogRow>(
        `SELECT ${ROLLBACK_EXECUTION_LOG_COLUMNS}
         FROM opc.rollback_execution_log
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR proposal_id = $2)
           AND ($3::uuid IS NULL OR rollout_id = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, proposalFilter, rolloutFilter, limit],
      );
      const records = res.rows.map(mapRollbackLogRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly RollbackExecutionLogRecord[],
        targetType: 'rollback_execution_log',
        targetId: rolloutFilter ?? proposalFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} rollback execution log(s)`,
      };
    },
  });

  if (execRes.replayed) {
    return {
      ...execRes,
      result: execRes.result.map(reviveRollbackLogRecord),
    };
  }
  return execRes;
}

// ============================================================================
// 5. Authoritative Full-Cost Measurement Registry (`B4 F-008`)
// ============================================================================

/**
 * Records an immutable authoritative `opc.cost_measurement_record` (`PublishCapability`,
 * `human | service` ONLY). For `MEASURED_LEDGER` and `EXPERIMENT_OUTCOME`, derives
 * `directExecutionMicroUsd` strictly from persisted PostgreSQL ledger/SLO/experiment rows
 * (never accepting caller-spoofed execution costs). Permits `HUMAN_FROZEN_BASELINE`
 * strictly for `BASELINE` role with verified tenant PG16 evidence references.
 */
export async function recordCostMeasurement(
  bus: CommandBus,
  input: RecordCostMeasurementInput,
): Promise<CommandExecutionResult<CostMeasurementRecordView>> {
  const role = assertValidEnum<CostMeasurementRole>(input.role, COST_MEASUREMENT_ROLE_SET, 'role');
  const rawScopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const scopeRef = canonicalizeRelativeScopeRef(rawScopeRef);
  const targetHash = assertSha256Hex(input.targetHash, 'targetHash');
  const proposalId = input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const workloadUnitKey = assertNonEmptyText(input.workloadUnitKey, 'workloadUnitKey');
  const requestedSampleSize =
    input.sampleSize !== undefined
      ? assertBoundedInt(input.sampleSize, 'sampleSize', 1, PG_INT4_MAX)
      : undefined;
  const requestedObservationWindowSeconds =
    input.observationWindowSeconds !== undefined
      ? assertBoundedInt(input.observationWindowSeconds, 'observationWindowSeconds', 1, PG_INT4_MAX)
      : undefined;
  const sourceKind = assertValidEnum<CostMeasurementSourceKind>(
    input.sourceKind,
    COST_MEASUREMENT_SOURCE_KIND_SET,
    'sourceKind',
  );
  if (role === 'CANDIDATE' && sourceKind === 'HUMAN_FROZEN_BASELINE') {
    throw new OpcError(
      'VALIDATION_ERROR',
      'CANDIDATE cost measurements cannot use HUMAN_FROZEN_BASELINE sourceKind',
      { role, sourceKind },
    );
  }
  if (role === 'CANDIDATE' && proposalId === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'CANDIDATE cost measurements require proposalId',
      { role },
    );
  }

  const maintenanceMicroUsd = assertNonNegativeMicroUsdBigInt(
    input.maintenanceMicroUsd,
    'maintenanceMicroUsd',
  );
  const humanMinutes = assertNonNegativePgInt32(
    assertUnknownNonNegativeSafeInt(input.humanMinutes, 'humanMinutes'),
    'humanMinutes',
  );
  const humanMinutesCostMicroUsd = assertNonNegativeMicroUsdBigInt(
    input.humanMinutesCostMicroUsd,
    'humanMinutesCostMicroUsd',
  );

  const evidenceRefs = [...new Set(assertStringArrayTrimmedNonEmpty(input.evidenceRefs, 'evidenceRefs'))];
  if (evidenceRefs.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'evidenceRefs must be non-empty', {
      field: 'evidenceRefs',
    });
  }

  const explicitUsageEntryIds = assertOptionalUuidArray(input.usageEntryIds, 'usageEntryIds');
  const explicitSloSnapshotIds = assertOptionalUuidArray(input.sloSnapshotIds, 'sloSnapshotIds');
  const explicitOutcomeIds = assertOptionalUuidArray(
    input.experimentOutcomeIds,
    'experimentOutcomeIds',
  );
  const experimentId =
    input.experimentId !== undefined
      ? assertUuidString(input.experimentId, 'experimentId')
      : undefined;
  const variantId =
    input.variantId !== undefined ? assertUuidString(input.variantId, 'variantId') : undefined;

  let usageEntryIds: readonly string[] = [];
  let sloSnapshotIds: readonly string[] = [];
  let experimentOutcomeIds: readonly string[] = [];
  let humanDirectExecutionMicroUsd: MicroUsd | undefined;

  if (sourceKind === 'HUMAN_FROZEN_BASELINE') {
    if (requestedSampleSize === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'HUMAN_FROZEN_BASELINE cost measurement requires sampleSize',
        { sourceKind },
      );
    }
    if (requestedObservationWindowSeconds === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'HUMAN_FROZEN_BASELINE cost measurement requires observationWindowSeconds',
        { sourceKind },
      );
    }
    if (input.directExecutionMicroUsd === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'HUMAN_FROZEN_BASELINE cost measurement requires directExecutionMicroUsd',
        { sourceKind },
      );
    }
    humanDirectExecutionMicroUsd = assertNonNegativeMicroUsdBigInt(
      input.directExecutionMicroUsd,
      'directExecutionMicroUsd',
    );
  } else {
    if (input.directExecutionMicroUsd !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Caller-supplied directExecutionMicroUsd is forbidden when sourceKind is ${sourceKind}; server derives it authoritatively from PostgreSQL`,
        { sourceKind },
      );
    }
    if (sourceKind === 'MEASURED_LEDGER') {
      usageEntryIds =
        explicitUsageEntryIds ?? extractPrefixedUuidEvidenceRefs(evidenceRefs, 'usage_entry');
      sloSnapshotIds =
        explicitSloSnapshotIds ?? extractPrefixedUuidEvidenceRefs(evidenceRefs, 'slo_snapshot');
      if (usageEntryIds.length === 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'MEASURED_LEDGER requires non-empty usageEntryIds',
          { sourceKind },
        );
      }
    } else {
      // EXPERIMENT_OUTCOME
      if ((experimentId !== undefined) !== (variantId !== undefined)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'experimentId and variantId must either both be provided or both be omitted',
          { sourceKind },
        );
      }
      experimentOutcomeIds =
        explicitOutcomeIds ?? extractPrefixedUuidEvidenceRefs(evidenceRefs, 'experiment_outcome');
      if (
        experimentOutcomeIds.length === 0 &&
        (experimentId === undefined || variantId === undefined)
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'EXPERIMENT_OUTCOME requires experimentOutcomeIds or (experimentId, variantId)',
          { sourceKind },
        );
      }
    }
  }

  const execRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<CostMeasurementRecordView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'cost_measurement_record',
          targetId: proposalId ?? scopeRef,
          metadata: { action: 'record_cost_measurement', role, scopeRef },
        },
        payload: {
          action: 'record_cost_measurement',
          role,
          scopeRef,
          targetHash,
          proposalId,
          workloadUnitKey,
          requestedSampleSize: requestedSampleSize ?? null,
          requestedObservationWindowSeconds: requestedObservationWindowSeconds ?? null,
          sourceKind,
          maintenanceMicroUsd: maintenanceMicroUsd.toString(),
          humanMinutes,
          humanMinutesCostMicroUsd: humanMinutesCostMicroUsd.toString(),
          evidenceRefs,
          usageEntryIds,
          sloSnapshotIds,
          experimentOutcomeIds,
          experimentId: experimentId ?? null,
          variantId: variantId ?? null,
          humanDirectExecutionMicroUsd:
            humanDirectExecutionMicroUsd !== undefined
              ? humanDirectExecutionMicroUsd.toString()
              : null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: proposalId },
            ...usageEntryIds.map((id) => ({ table: 'opc.usage_entry' as const, id })),
            ...sloSnapshotIds.map((id) => ({
              table: 'opc.slo_observation_snapshot' as const,
              id,
            })),
            ...experimentOutcomeIds.map((id) => ({
              table: 'opc.experiment_outcome' as const,
              id,
            })),
            { table: 'opc.experiment', id: experimentId },
            { table: 'opc.experiment_variant', id: variantId },
          ]),
        handler: async (tx) => {
          if (tx.actor.kind === 'agent') {
            const denyReason = `Agent principals cannot record authoritative cost measurements (got actor kind '${tx.actor.kind}')`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'cost_measurement_record',
              targetId: proposalId ?? scopeRef,
              reason: denyReason,
              metadata: {
                action: 'record_cost_measurement',
                role,
                scopeRef,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              role,
              scopeRef,
              actorKind: tx.actor.kind,
            });
          }

          if (sourceKind === 'HUMAN_FROZEN_BASELINE' && tx.actor.kind !== 'human') {
            const denyReason = `HUMAN_FROZEN_BASELINE cost measurements require human actor kind (got '${tx.actor.kind}')`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'cost_measurement_record',
              targetId: proposalId ?? scopeRef,
              reason: denyReason,
              metadata: {
                action: 'record_cost_measurement',
                role,
                scopeRef,
                sourceKind,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              role,
              scopeRef,
              sourceKind,
              actorKind: tx.actor.kind,
            });
          }

          if (proposalId !== null) {
            const propRes = await tx.client.query<{
              readonly scope_ref: string;
              readonly candidate_hash: string | null;
            }>(
              `SELECT scope_ref, candidate_hash
               FROM opc.system_change_proposal
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, proposalId],
            );
            const propRow = propRes.rows[0];
            if (propRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'System change proposal not found or access denied',
              );
            }
            if (propRow.scope_ref !== scopeRef) {
              const scopeDeny = `Cost measurement scopeRef '${scopeRef}' does not match proposal scopeRef '${propRow.scope_ref}'`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'cost_measurement_record',
                targetId: proposalId,
                reason: scopeDeny,
                metadata: {
                  action: 'record_cost_measurement',
                  scopeRef,
                  proposalScopeRef: propRow.scope_ref,
                },
              });
              throw new OpcError('FORBIDDEN', scopeDeny, {
                proposalId,
                scopeRef,
                proposalScopeRef: propRow.scope_ref,
              });
            }
            if (
              role === 'CANDIDATE' &&
              (propRow.candidate_hash === null || propRow.candidate_hash !== targetHash)
            ) {
              const hashDeny = `Candidate cost measurement targetHash (${targetHash}) does not match proposal candidateHash (${String(propRow.candidate_hash)})`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'cost_measurement_record',
                targetId: proposalId,
                reason: hashDeny,
                metadata: {
                  action: 'record_cost_measurement',
                  targetHash,
                  proposalCandidateHash: propRow.candidate_hash,
                },
              });
              throw new OpcError('CONFLICT_CAS', hashDeny, {
                proposalId,
                targetHash,
                proposalCandidateHash: propRow.candidate_hash,
              });
            }
          }

          const refVerify = await verifyCostEvidenceRefsInTx(tx.client, {
            companyId: tx.companyId,
            scopeRef,
            rawScopeRef,
            evidenceRefs,
            requireAllVerified: sourceKind === 'HUMAN_FROZEN_BASELINE',
          });
          if (!refVerify.valid) {
            const evDeny = 'Cost measurement evidenceRefs contain unverified or cross-tenant references';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'cost_measurement_record',
              targetId: proposalId ?? scopeRef,
              reason: evDeny,
              metadata: {
                action: 'record_cost_measurement',
                sourceKind,
                rejectedRefs: refVerify.rejectedRefs,
              },
            });
            throw new OpcError('FORBIDDEN', evDeny, {
              sourceKind,
              rejectedRefs: refVerify.rejectedRefs,
            });
          }

          let directExecutionMicroUsd: MicroUsd;
          let sampleSize: number;
          let observationWindowSeconds: number;
          let storedEvidenceRefs: readonly string[] = evidenceRefs;

          if (sourceKind === 'HUMAN_FROZEN_BASELINE') {
            directExecutionMicroUsd = humanDirectExecutionMicroUsd!;
            sampleSize = requestedSampleSize!;
            observationWindowSeconds = requestedObservationWindowSeconds!;
          } else {
            const derived = await resolveMeasuredCohortCostAndSampleInTx(tx.client, {
              companyId: tx.companyId,
              role,
              sourceKind,
              targetHash,
              proposalId,
              workloadUnitKey,
              requestedSampleSize,
              requestedObservationWindowSeconds,
              usageEntryIds,
              sloSnapshotIds,
              experimentOutcomeIds,
              experimentId,
              variantId,
              actorPrincipalId: tx.actor.principalId,
              scopeRef,
              rawScopeRef,
              setDeniedAudit,
            });
            directExecutionMicroUsd = derived.directExecutionMicroUsd;
            sampleSize = derived.sampleSize;
            observationWindowSeconds = derived.observationWindowSeconds;
            storedEvidenceRefs = [...new Set([...evidenceRefs, ...derived.derivedRefs])];
          }

          const fullCostMicroUsd = nonNegativeMicroUsd(
            directExecutionMicroUsd + maintenanceMicroUsd + humanMinutesCostMicroUsd,
          );
          const measurementId = randomUUID();
          const measurementDigest = sha256Canonical({
            measurementId,
            companyId: tx.companyId,
            role,
            scopeRef,
            targetHash,
            proposalId,
            workloadUnitKey,
            sampleSize,
            observationWindowSeconds,
            sourceKind,
            directExecutionMicroUsd: directExecutionMicroUsd.toString(),
            maintenanceMicroUsd: maintenanceMicroUsd.toString(),
            humanMinutes,
            humanMinutesCostMicroUsd: humanMinutesCostMicroUsd.toString(),
            fullCostMicroUsd: fullCostMicroUsd.toString(),
            evidenceRefs: [...storedEvidenceRefs],
            recordedByPrincipalId: tx.actor.principalId,
            recordedAtIso: tx.nowIso,
          });

          const insRes = await tx.client.query<RawCostMeasurementRecordRow>(
            `INSERT INTO opc.cost_measurement_record (
               id, company_id, role, scope_ref, target_hash, proposal_id,
               workload_unit_key, sample_size, observation_window_seconds, source_kind,
               direct_execution_micro_usd, maintenance_micro_usd, human_minutes,
               human_minutes_cost_micro_usd, full_cost_micro_usd, evidence_refs_json,
               measurement_digest, recorded_by_principal_id, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13,
               $14, $15, $16::jsonb,
               $17, $18, $19::timestamptz
             )
             RETURNING ${COST_MEASUREMENT_RECORD_COLUMNS}`,
            [
              measurementId,
              tx.companyId,
              role,
              scopeRef,
              targetHash,
              proposalId,
              workloadUnitKey,
              sampleSize,
              observationWindowSeconds,
              sourceKind,
              directExecutionMicroUsd.toString(),
              maintenanceMicroUsd.toString(),
              humanMinutes,
              humanMinutesCostMicroUsd.toString(),
              fullCostMicroUsd.toString(),
              JSON.stringify(storedEvidenceRefs),
              measurementDigest,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );

          const record = mapCostMeasurementRow(insRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as CostMeasurementRecordView,
            targetType: 'cost_measurement_record',
            targetId: record.measurementId,
            auditSummary: `Recorded ${record.role} ${record.sourceKind} cost measurement ${record.measurementId} for '${record.scopeRef}' (workload='${record.workloadUnitKey}', fullCostMicroUsd=${record.fullCostMicroUsd.toString()})`,
            auditMetadata: {
              measurementId: record.measurementId,
              role: record.role,
              scopeRef: record.scopeRef,
              targetHash: record.targetHash,
              proposalId: record.proposalId,
              workloadUnitKey: record.workloadUnitKey,
              sourceKind: record.sourceKind,
              directExecutionMicroUsd: record.directExecutionMicroUsd.toString(),
              fullCostMicroUsd: record.fullCostMicroUsd.toString(),
              measurementDigest: record.measurementDigest,
            },
            events: [
              {
                eventType: 'COST_MEASUREMENT_RECORDED',
                aggregateType: 'cost_measurement_record',
                aggregateId: record.measurementId,
                correlationKey: record.proposalId ?? record.scopeRef,
                payload: {
                  measurementId: record.measurementId,
                  role: record.role,
                  scopeRef: record.scopeRef,
                  targetHash: record.targetHash,
                  proposalId: record.proposalId,
                  workloadUnitKey: record.workloadUnitKey,
                  sampleSize: record.sampleSize,
                  sourceKind: record.sourceKind,
                  directExecutionMicroUsd: record.directExecutionMicroUsd.toString(),
                  fullCostMicroUsd: record.fullCostMicroUsd.toString(),
                  measurementDigest: record.measurementDigest,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'cost_measurement_record',
          targetId: proposalId ?? scopeRef,
          reason: error.message,
          metadata: { action: 'record_cost_measurement', role, scopeRef },
        };
      }
      return null;
    },
  );

  if (execRes.replayed) {
    return {
      ...execRes,
      result: reviveCostMeasurementRecord(execRes.result),
    };
  }
  return execRes;
}

/**
 * Lists tenant immutable `opc.cost_measurement_record` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listCostMeasurements(
  bus: CommandBus,
  input: ListCostMeasurementsInput,
): Promise<CommandExecutionResult<readonly CostMeasurementRecordView[]>> {
  const scopeFilter =
    input.scopeRef !== undefined
      ? canonicalizeRelativeScopeRef(assertNonEmptyText(input.scopeRef, 'scopeRef'))
      : null;
  const roleFilter =
    input.role !== undefined
      ? assertValidEnum<CostMeasurementRole>(input.role, COST_MEASUREMENT_ROLE_SET, 'role')
      : null;
  const targetHashFilter =
    input.targetHash !== undefined ? assertSha256Hex(input.targetHash, 'targetHash') : null;
  const proposalFilter =
    input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const workloadFilter =
    input.workloadUnitKey !== undefined
      ? assertNonEmptyText(input.workloadUnitKey, 'workloadUnitKey')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execRes = await bus.execute<readonly CostMeasurementRecordView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCostMeasurements',
      scopeRef: scopeFilter,
      role: roleFilter,
      targetHash: targetHashFilter,
      proposalId: proposalFilter,
      workloadUnitKey: workloadFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      proposalFilter !== null
        ? await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: proposalFilter },
          ])
        : {},
    handler: async (tx) => {
      const res = await tx.client.query<RawCostMeasurementRecordRow>(
        `SELECT ${COST_MEASUREMENT_RECORD_COLUMNS}
         FROM opc.cost_measurement_record
         WHERE company_id = $1
           AND ($2::text IS NULL OR scope_ref = $2)
           AND ($3::text IS NULL OR role = $3)
           AND ($4::text IS NULL OR target_hash = $4)
           AND ($5::uuid IS NULL OR proposal_id = $5)
           AND ($6::text IS NULL OR workload_unit_key = $6)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $7`,
        [
          tx.companyId,
          scopeFilter,
          roleFilter,
          targetHashFilter,
          proposalFilter,
          workloadFilter,
          limit,
        ],
      );
      const records = res.rows.map(mapCostMeasurementRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly CostMeasurementRecordView[],
        targetType: 'cost_measurement_record',
        targetId: proposalFilter ?? scopeFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} cost measurement record(s)`,
      };
    },
  });

  if (execRes.replayed) {
    return {
      ...execRes,
      result: execRes.result.map(reviveCostMeasurementRecord),
    };
  }
  return execRes;
}
