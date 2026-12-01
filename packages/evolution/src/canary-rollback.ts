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
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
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
import type { SystemChangeProposalRecord, SystemRollbackPlan } from './self-diagnosis.js';

const FULL_BPS = 10_000;
const PG_INT4_MAX = 2_147_483_647;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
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

// ============================================================================
// Public Input & Record Interfaces
// ============================================================================

export interface SystemRolloutPolicyInput {
  readonly initialTrafficBps?: number | undefined;
  readonly maxStepBps?: number | undefined;
  readonly minObservationSamples?: number | undefined;
  readonly autoRollbackOnSloBreach?: boolean | undefined;
}

export interface SystemFullCostComparisonInput {
  readonly baselineFullCostMicroUsd: MicroUsd;
  readonly candidateMaintenanceMicroUsd: MicroUsd;
  readonly candidateExecutionMicroUsd: MicroUsd;
  readonly candidateHumanMinutesCostMicroUsd?: MicroUsd | undefined;
  readonly humanBaselineMinutes?: number | undefined;
  readonly candidateHumanMinutes?: number | undefined;
}

export interface IssueSystemReleaseDecisionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly decision: ReleaseDecisionKind;
  readonly currentBaselineHash: string;
  readonly expiresAtIso: string;
  readonly initialTrafficBps?: number | undefined;
  readonly rolloutPolicy: SystemRolloutPolicyInput;
  readonly fullCostComparison: SystemFullCostComparisonInput;
  readonly qualityNonInferior: boolean;
  readonly securityGatesPassed: boolean;
  readonly minRequiredSamples?: number | undefined;
  readonly combinedRegressionPassed?: boolean | undefined;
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
  readonly requestedTrafficBps: number;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly errorBudgetRemainingBps: number;
  readonly sloBreached: boolean;
  readonly securityAlert: boolean;
  readonly qualityRegression: boolean;
  readonly incompatibleDataMigration?: boolean | undefined;
  readonly incrementalCostMicroUsd: MicroUsd;
  readonly combinedRegressionPassed?: boolean | undefined;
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

function normalizeFullCostComparisonInput(rawInput: unknown): {
  readonly baselineFullCostMicroUsd: MicroUsd;
  readonly candidateMaintenanceMicroUsd: MicroUsd;
  readonly candidateExecutionMicroUsd: MicroUsd;
  readonly candidateHumanMinutesCostMicroUsd: MicroUsd;
  readonly humanBaselineMinutes: number | undefined;
  readonly candidateHumanMinutes: number | undefined;
} {
  if (!isPlainRecord(rawInput)) {
    throw new OpcError('VALIDATION_ERROR', 'fullCostComparison must be a plain object', {
      field: 'fullCostComparison',
    });
  }
  assertNoPrototypeKeys(rawInput, 'fullCostComparison');

  const baselineFullCostMicroUsd = assertNonNegativeMicroUsdBigInt(
    rawInput['baselineFullCostMicroUsd'],
    'fullCostComparison.baselineFullCostMicroUsd',
  );
  const candidateMaintenanceMicroUsd = assertNonNegativeMicroUsdBigInt(
    rawInput['candidateMaintenanceMicroUsd'],
    'fullCostComparison.candidateMaintenanceMicroUsd',
  );
  const candidateExecutionMicroUsd = assertNonNegativeMicroUsdBigInt(
    rawInput['candidateExecutionMicroUsd'],
    'fullCostComparison.candidateExecutionMicroUsd',
  );
  const candidateHumanMinutesCostMicroUsd =
    rawInput['candidateHumanMinutesCostMicroUsd'] !== undefined
      ? assertNonNegativeMicroUsdBigInt(
          rawInput['candidateHumanMinutesCostMicroUsd'],
          'fullCostComparison.candidateHumanMinutesCostMicroUsd',
        )
      : nonNegativeMicroUsd(0n);

  const humanBaselineMinutes =
    rawInput['humanBaselineMinutes'] !== undefined
      ? assertUnknownNonNegativeSafeInt(
          rawInput['humanBaselineMinutes'],
          'fullCostComparison.humanBaselineMinutes',
        )
      : undefined;
  const candidateHumanMinutes =
    rawInput['candidateHumanMinutes'] !== undefined
      ? assertUnknownNonNegativeSafeInt(
          rawInput['candidateHumanMinutes'],
          'fullCostComparison.candidateHumanMinutes',
        )
      : undefined;

  return {
    baselineFullCostMicroUsd,
    candidateMaintenanceMicroUsd,
    candidateExecutionMicroUsd,
    candidateHumanMinutesCostMicroUsd,
    humanBaselineMinutes,
    candidateHumanMinutes,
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
    const finalEntry = deniedAuditEntry ?? onCaught?.(error) ?? null;
    if (finalEntry !== null) {
      await bus.recordDeniedAudit(finalEntry);
    }
    throw error;
  }
}

type CanaryTenantTable =
  | 'opc.system_change_proposal'
  | 'opc.build_attestation'
  | 'opc.canary_rollout_state';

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
): Promise<CommandExecutionResult<IssueSystemReleaseDecisionResult>> {
  const targetProposalId = systemChangeProposalId(input.proposalId);
  const targetAttestationId = buildAttestationId(input.attestationId);
  const decisionKind = assertValidEnum<ReleaseDecisionKind>(
    input.decision,
    RELEASE_DECISION_KIND_SET,
    'decision',
  );
  const currentBaselineHash = assertSha256Hex(input.currentBaselineHash, 'currentBaselineHash');
  const expiresAt = parseStrictIsoTimestamp(input.expiresAtIso, 'expiresAtIso');
  const { policyJson, initialTrafficBps: policyInitialBps } = normalizeRolloutPolicyInput(
    input.rolloutPolicy,
  );
  const explicitInitialTrafficBps =
    input.initialTrafficBps !== undefined
      ? assertBoundedInt(input.initialTrafficBps, 'initialTrafficBps', 0, FULL_BPS)
      : undefined;
  const requestedTrafficBps = explicitInitialTrafficBps ?? policyInitialBps;
  const costInput = normalizeFullCostComparisonInput(input.fullCostComparison);
  const qualityNonInferior = assertBooleanField(input.qualityNonInferior, 'qualityNonInferior');
  const securityGatesPassed = assertBooleanField(input.securityGatesPassed, 'securityGatesPassed');
  const minRequiredSamples =
    input.minRequiredSamples !== undefined
      ? assertPositiveSafeInt(input.minRequiredSamples, 'minRequiredSamples')
      : 1;
  const combinedRegressionPassed = assertBooleanField(
    input.combinedRegressionPassed ?? false,
    'combinedRegressionPassed',
  );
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
        payload: {
          action: 'issue_system_release_decision',
          proposalId: targetProposalId,
          attestationId: targetAttestationId,
          decision: decisionKind,
          currentBaselineHash,
          expiresAtIso: expiresAt.iso,
          initialTrafficBps: requestedTrafficBps ?? null,
          rolloutPolicy: policyJson,
          fullCostComparison: {
            baselineFullCostMicroUsd: costInput.baselineFullCostMicroUsd.toString(),
            candidateMaintenanceMicroUsd: costInput.candidateMaintenanceMicroUsd.toString(),
            candidateExecutionMicroUsd: costInput.candidateExecutionMicroUsd.toString(),
            candidateHumanMinutesCostMicroUsd:
              costInput.candidateHumanMinutesCostMicroUsd.toString(),
            humanBaselineMinutes: costInput.humanBaselineMinutes ?? null,
            candidateHumanMinutes: costInput.candidateHumanMinutes ?? null,
          },
          qualityNonInferior,
          securityGatesPassed,
          minRequiredSamples,
          combinedRegressionPassed,
          attestationRevoked,
          reason: reason ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.system_change_proposal', id: targetProposalId },
            { table: 'opc.build_attestation', id: targetAttestationId },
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

          // 2. Lock proposal & load matching build attestation within tenant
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

          // 3. Load authoritative R&D + cumulative CI costs from opc.build_attestation (never trust caller omission!)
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

          const candidateTotalFullCostMicroUsd = nonNegativeMicroUsd(
            authoritativeRdCost +
              totalCiCost +
              costInput.candidateMaintenanceMicroUsd +
              costInput.candidateExecutionMicroUsd +
              costInput.candidateHumanMinutesCostMicroUsd,
          );
          const netSavingsMicroUsd = microUsd(
            costInput.baselineFullCostMicroUsd - candidateTotalFullCostMicroUsd,
          );

          const fullCostComparisonRecord: Record<string, unknown> = {
            baselineFullCostMicroUsd: costInput.baselineFullCostMicroUsd.toString(),
            rdCostMicroUsd: authoritativeRdCost.toString(),
            totalCiCostMicroUsd: totalCiCost.toString(),
            attestationCiCostMicroUsd: attestationCiCost.toString(),
            candidateMaintenanceMicroUsd: costInput.candidateMaintenanceMicroUsd.toString(),
            candidateExecutionMicroUsd: costInput.candidateExecutionMicroUsd.toString(),
            candidateHumanMinutesCostMicroUsd:
              costInput.candidateHumanMinutesCostMicroUsd.toString(),
            candidateTotalFullCostMicroUsd: candidateTotalFullCostMicroUsd.toString(),
            netSavingsMicroUsd: netSavingsMicroUsd.toString(),
            ...(costInput.humanBaselineMinutes !== undefined
              ? { humanBaselineMinutes: costInput.humanBaselineMinutes }
              : {}),
            ...(costInput.candidateHumanMinutes !== undefined
              ? { candidateHumanMinutes: costInput.candidateHumanMinutes }
              : {}),
          };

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
              fullCostComparison: fullCostComparisonRecord,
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
                canonicalizeJson(fullCostComparisonRecord),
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

            if (decisionKind === 'REJECT') {
              assertSystemProposalTransition(propRow.status, 'REJECTED');
              const decisionRecord = await buildAndInsertDecision(netSavingsMicroUsd);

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
            const decisionRecord = await buildAndInsertDecision(netSavingsMicroUsd);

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

            const existingRolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
               FROM opc.canary_rollout_state
               WHERE company_id = $1 AND proposal_id = $2
               ORDER BY created_at DESC, id ASC
               LIMIT 1
               FOR UPDATE`,
              [tx.companyId, targetProposalId],
            );
            const existingRollout = existingRolloutRes.rows[0];
            let updatedRollout: CanaryRolloutStateRecord | null = null;
            let rollbackLogRecord: RollbackExecutionLogRecord | null = null;

            if (existingRollout !== undefined) {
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
            const rolloutRes = await tx.client.query<RawCanaryRolloutStateRow>(
              `SELECT ${CANARY_ROLLOUT_STATE_COLUMNS}
               FROM opc.canary_rollout_state
               WHERE company_id = $1 AND proposal_id = $2
               ORDER BY created_at DESC, id ASC
               LIMIT 1
               FOR UPDATE`,
              [tx.companyId, targetProposalId],
            );
            const rolloutRow = rolloutRes.rows[0];
            if (
              rolloutRow === undefined ||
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

          // 8. Query live overlapping active rollouts in same mutex_group (ADV-11)
          let overlappingMutexRolloutCount = 0;
          if (propRow.mutex_group !== null) {
            const mutexRes = await tx.client.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM opc.canary_rollout_state
               WHERE company_id = $1
                 AND mutex_group = $2
                 AND proposal_id <> $3
                 AND status IN ('CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION')`,
              [tx.companyId, propRow.mutex_group, targetProposalId],
            );
            overlappingMutexRolloutCount = Number.parseInt(mutexRes.rows[0]?.cnt ?? '0', 10);
          }

          // 9. Call pure domain Release Gate evaluator
          const gateResult = evaluateBuildAttestationAndReleaseGate({
            proposalBaselineHash: propRow.baseline_hash,
            currentBaselineHash,
            candidateHash: propRow.candidate_hash ?? attRow.candidate_hash,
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
            baselineFullCostMicroUsd: costInput.baselineFullCostMicroUsd,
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
          const decisionRecord = await buildAndInsertDecision(gateResult.netSavingsMicroUsd);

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
  const targetRolloutId = canaryRolloutId(input.rolloutId);
  const requestedTrafficBps = assertBoundedInt(
    input.requestedTrafficBps,
    'requestedTrafficBps',
    1,
    FULL_BPS,
  );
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
  const combinedRegressionPassed = assertBooleanField(
    input.combinedRegressionPassed ?? false,
    'combinedRegressionPassed',
  );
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
        payload: {
          action: 'record_canary_telemetry_and_guard',
          rolloutId: targetRolloutId,
          requestedTrafficBps,
          sampleSize,
          observedPasses,
          unknownCount,
          errorBudgetRemainingBps,
          sloBreached,
          securityAlert,
          qualityRegression,
          incompatibleDataMigration,
          incrementalCostMicroUsd: incrementalCostMicroUsd.toString(),
          combinedRegressionPassed,
          reconcileRefs: callerReconcileRefs,
          reason: reason ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.canary_rollout_state', id: targetRolloutId },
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

          let overlappingMutexActive = false;
          if (rolloutRow.mutex_group !== null) {
            const mutexRes = await tx.client.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM opc.canary_rollout_state
               WHERE company_id = $1
                 AND mutex_group = $2
                 AND proposal_id <> $3
                 AND status IN ('CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION')`,
              [tx.companyId, rolloutRow.mutex_group, rolloutRow.proposal_id],
            );
            overlappingMutexActive = Number.parseInt(mutexRes.rows[0]?.cnt ?? '0', 10) > 0;
          }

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

          const guardDecision = evaluateCanaryRolloutGuard({
            currentStatus: rolloutRow.status,
            currentTrafficBps,
            requestedTrafficBps,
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
                  },
                },
              ],
            };
          }

          // Healthy observation: EXPAND or CONTINUE
          const nextRolloutStatus: CanaryRolloutStatus =
            guardDecision.action === 'EXPAND' && rolloutRow.status !== 'PROMOTED'
              ? 'EXPANDING'
              : rolloutRow.status;
          if (nextRolloutStatus !== rolloutRow.status) {
            assertCanaryRolloutTransition(rolloutRow.status, nextRolloutStatus);
          }

          const nextTrafficBps =
            rolloutRow.status === 'PROMOTED' ? currentTrafficBps : guardDecision.nextTrafficBps;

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
            guardDecision.action === 'EXPAND'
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
