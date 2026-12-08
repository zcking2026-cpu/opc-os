import { createHash, randomUUID } from 'node:crypto';
import {
  COUPLED_SUBSYSTEM_PAIRS,
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  RD_RUNTIME_STATES,
  SYSTEM_PROPOSAL_STATUSES,
  evaluateSelfDiagnosisSignals,
  inspectSystemPatchFirewallAndAst,
  type DiagnosisSeverity,
  type DiagnosisSignalSource,
  type RdRuntimeState,
  type RejectedDiagnosisSignal,
  type SelfDiagnosisSignalInput,
  type SystemProposalStatus,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertPositiveSafeInt,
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
  canonicalizeJson,
  companyId,
  diagnosisFindingId,
  nonNegativeMicroUsd,
  principalId,
  systemChangeProposalId,
  type CompanyId,
  type DiagnosisFindingId,
  type MicroUsd,
  type PrincipalId,
  type SystemChangeProposalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const DEFAULT_LOOKBACK_HOURS = 168;
const MAX_LOOKBACK_HOURS = 8760;
const DEFAULT_SLO_ERROR_BUDGET_THRESHOLD_BPS = 500;
const DEFAULT_MIN_REPETITION_COUNT = 2;
const DEFAULT_COST_ANOMALY_THRESHOLD_MICRO_USD = nonNegativeMicroUsd(100_000n);
const DEFAULT_MAX_LINEAGE_NODES = 4096;
const FULL_BPS = 10_000;
const PG_INT4_MAX = 2_147_483_647;
const MS_PER_HOUR = 3_600_000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const GENERIC_REUSE_TOKENS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'src',
  'dist',
  'packages',
  'package',
  'apps',
  'opc',
  'tool',
  'tools',
  'skill',
  'skills',
  'agent',
  'model',
  'helper',
  'module',
  'window',
  'slo',
  'run',
  'task',
  'step',
  'high',
  'low',
  'medium',
  'critical',
]);

const DIAGNOSIS_SIGNAL_SOURCE_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SIGNAL_SOURCES);
const DIAGNOSIS_SEVERITY_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SEVERITIES);
const SYSTEM_PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set(SYSTEM_PROPOSAL_STATUSES);
const RD_RUNTIME_STATE_SET: ReadonlySet<string> = new Set(RD_RUNTIME_STATES);
const COUPLED_SUBSYSTEM_TOKENS: ReadonlySet<string> = new Set(
  COUPLED_SUBSYSTEM_PAIRS.flatMap(([a, b]) => [a, b]),
);

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface SelfDiagnosisFindingRecord {
  readonly findingId: DiagnosisFindingId;
  readonly companyId: CompanyId;
  readonly signalKey: string;
  readonly signalSource: DiagnosisSignalSource;
  readonly severity: DiagnosisSeverity;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly reusableCapabilityChecked: boolean;
  readonly reusableCapabilitySlugs: readonly string[];
  readonly reuseExistingFirst: boolean;
  readonly measuredCostMicroUsd: MicroUsd;
  readonly latencyP95Ms: number;
  readonly occurrenceCount: number;
  readonly findingDigest: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface RunSelfDiagnosisScanInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly lookbackHours?: number | undefined;
  readonly sloErrorBudgetThresholdBps?: number | undefined;
  readonly minRepetitionCount?: number | undefined;
  readonly costAnomalyThresholdMicroUsd?: MicroUsd | undefined;
  readonly extraSignals?: readonly SelfDiagnosisSignalInput[] | undefined;
}

export interface RunSelfDiagnosisScanResult {
  readonly findings: readonly SelfDiagnosisFindingRecord[];
  readonly rejectedSignals: readonly RejectedDiagnosisSignal[];
  readonly activeCapabilityCount: number;
}

export interface SystemRollbackPlan {
  readonly previousReleaseRef: string;
  readonly dataMigrationCompatible: boolean;
  readonly reconcileNotes?: string | undefined;
}

export interface SystemChangeProposalRecord {
  readonly proposalId: SystemChangeProposalId;
  readonly companyId: CompanyId;
  readonly findingId: DiagnosisFindingId;
  readonly title: string;
  readonly baseRelease: string;
  readonly baselineHash: string;
  readonly candidateHash: string | null;
  readonly diffDigest: string | null;
  readonly scopeRef: string;
  readonly mutexGroup: string | null;
  readonly coupledSubsystems: readonly string[];
  readonly riskLevel: DiagnosisSeverity;
  readonly evidenceRefs: readonly string[];
  readonly targetMetrics: Readonly<Record<string, unknown>>;
  readonly dependencyClosureHash: string;
  readonly lineageComplete: boolean;
  readonly costCapMicroUsd: MicroUsd;
  readonly trafficCapBps: number;
  readonly rollbackPlan: SystemRollbackPlan;
  readonly rdClientRequestKey: string | null;
  readonly rdRuntimeState: RdRuntimeState;
  readonly proposerPrincipalId: PrincipalId;
  readonly implementerPrincipalId: PrincipalId;
  readonly status: SystemProposalStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CreateSystemChangeProposalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly findingId: DiagnosisFindingId;
  readonly title: string;
  readonly baseRelease: string;
  readonly baselineHash?: string | undefined;
  readonly scopeRef: string;
  readonly mutexGroup?: string | null | undefined;
  readonly coupledSubsystems?: readonly string[] | undefined;
  readonly riskLevel: DiagnosisSeverity;
  readonly evidenceRefs: readonly string[];
  readonly targetMetrics: Readonly<Record<string, unknown>>;
  readonly costCapMicroUsd: MicroUsd;
  readonly trafficCapBps: number;
  readonly rollbackPlan: SystemRollbackPlan;
  readonly proposerPrincipalId: PrincipalId;
  readonly implementerPrincipalId: PrincipalId;
  readonly lineageTargetRefs?: readonly string[] | undefined;
  readonly maxLineageNodes?: number | undefined;
}

export interface SystemScopeBaselineView {
  readonly companyId: CompanyId;
  readonly scopeRef: string;
  readonly currentBaselineHash: string;
  readonly activeProposalId: SystemChangeProposalId | null;
  readonly activeReleaseRef: string;
  readonly previousBaselineHash: string | null;
  readonly previousReleaseRef: string | null;
  readonly activeArtifactRef: string | null;
  readonly activeArtifactSha256: string | null;
  readonly previousProposalId: SystemChangeProposalId | null;
  readonly scopeHalted: boolean;
  readonly registeredByPrincipalId: PrincipalId;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export type SystemScopeBaselineRecord = SystemScopeBaselineView;

export interface RegisterSystemScopeBaselineInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly scopeRef: string;
  readonly baselineHash: string;
  readonly activeReleaseRef: string;
  readonly artifactRef?: string | null | undefined;
  readonly artifactSha256?: string | null | undefined;
}

export interface ListSystemScopeBaselinesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly scopeRef?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ListDiagnosisFindingsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly signalSource?: DiagnosisSignalSource | undefined;
  readonly severity?: DiagnosisSeverity | undefined;
  readonly limit?: number | undefined;
}

export interface ListSystemChangeProposalsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly findingId?: DiagnosisFindingId | undefined;
  readonly status?: SystemProposalStatus | undefined;
  readonly mutexGroup?: string | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PostgreSQL Row Shapes & Column Lists
// ============================================================================

interface RawSelfDiagnosisFindingRow {
  readonly id: string;
  readonly company_id: string;
  readonly signal_key: string;
  readonly signal_source: DiagnosisSignalSource;
  readonly severity: DiagnosisSeverity;
  readonly summary: string;
  readonly evidence_refs_json: unknown;
  readonly reusable_capability_checked: boolean;
  readonly reusable_capability_slugs_json: unknown;
  readonly measured_cost_micro_usd: string | number | bigint;
  readonly latency_p95_ms: string | number;
  readonly occurrence_count: string | number;
  readonly finding_digest: string;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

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

interface RawSystemScopeBaselineRow {
  readonly company_id: string;
  readonly scope_ref: string;
  readonly current_baseline_hash: string;
  readonly active_proposal_id: string | null;
  readonly active_release_ref: string;
  readonly previous_baseline_hash: string | null;
  readonly previous_release_ref: string | null;
  readonly active_artifact_ref: string | null;
  readonly active_artifact_sha256: string | null;
  readonly previous_proposal_id: string | null;
  readonly scope_halted: boolean;
  readonly registered_by_principal_id: string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface ActiveCapabilityMeta {
  readonly id: string;
  readonly slug: string;
  readonly kind: string;
  readonly description: string;
  readonly slugTokens: readonly string[];
  readonly descTokens: readonly string[];
}

const SELF_DIAGNOSIS_FINDING_COLUMNS = `
  id, company_id, signal_key, signal_source, severity, summary,
  evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
  measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest,
  recorded_by_principal_id, recorded_at
`;

const SYSTEM_CHANGE_PROPOSAL_COLUMNS = `
  id, company_id, finding_id, title, base_release, baseline_hash,
  candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json,
  risk_level, evidence_refs_json, target_metrics_json, dependency_closure_hash,
  lineage_complete, cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
  rd_client_request_key, rd_runtime_state, proposer_principal_id,
  implementer_principal_id, status, version, created_at, updated_at
`;

const SYSTEM_SCOPE_BASELINE_COLUMNS = `
  company_id, scope_ref, current_baseline_hash, active_proposal_id,
  active_release_ref, previous_baseline_hash, previous_release_ref,
  active_artifact_ref, active_artifact_sha256, previous_proposal_id, scope_halted,
  registered_by_principal_id, version, created_at, updated_at
`;

// ============================================================================
// Validation, Normalization, Serialization & Revival Helpers
// ============================================================================

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function assertPlainJsonObject(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`, { field });
  }
  assertNoPrototypeKeys(value, field);
  // Validate canonical JSON serializability (rejects BigInt, undefined values, non-finite numbers)
  canonicalizeJson(value);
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

function assertBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, { field, value });
  }
  return value;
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

function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256`, {
      field,
    });
  }
  return value;
}

function assertBigIntField(value: unknown, field: string): bigint {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return value;
}

function assertNonNegativeMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  return nonNegativeMicroUsd(assertBigIntField(value, field));
}

function assertPositiveMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  const valid = nonNegativeMicroUsd(assertBigIntField(value, field));
  if (valid <= 0n) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be greater than 0n`, {
      field,
      value: valid.toString(),
    });
  }
  return valid;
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

function normalizeEvidenceRefsInput(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  const dedup = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a string`, {
        field,
        index: i,
      });
    }
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      dedup.add(trimmed);
    }
  }
  return [...dedup];
}

function validateRollbackPlan(rawPlan: unknown): SystemRollbackPlan {
  if (!isPlainRecord(rawPlan)) {
    throw new OpcError('VALIDATION_ERROR', 'rollbackPlan must be a plain object', {
      field: 'rollbackPlan',
    });
  }
  assertNoPrototypeKeys(rawPlan, 'rollbackPlan');
  const previousReleaseRef = assertNonEmptyText(
    typeof rawPlan['previousReleaseRef'] === 'string' ? rawPlan['previousReleaseRef'] : '',
    'rollbackPlan.previousReleaseRef',
  );
  const dataMigrationCompatible = assertBooleanField(
    rawPlan['dataMigrationCompatible'],
    'rollbackPlan.dataMigrationCompatible',
  );
  const rawNotes = rawPlan['reconcileNotes'];
  if (rawNotes !== undefined) {
    if (typeof rawNotes !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'rollbackPlan.reconcileNotes must be a string', {
        field: 'rollbackPlan.reconcileNotes',
      });
    }
    const notes = assertNonEmptyText(rawNotes, 'rollbackPlan.reconcileNotes');
    return {
      previousReleaseRef,
      dataMigrationCompatible,
      reconcileNotes: notes,
    };
  }
  return {
    previousReleaseRef,
    dataMigrationCompatible,
  };
}

function assertStringField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a string`, { field });
  }
  return value;
}

function sanitizeExtraSignalItem(raw: unknown, index: number): SelfDiagnosisSignalInput {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', `extraSignals[${index}] must be a plain object`, {
      index,
    });
  }
  assertNoPrototypeKeys(raw, `extraSignals[${index}]`);

  const signalKey = assertNonEmptyText(
    assertStringField(raw['signalKey'], `extraSignals[${index}].signalKey`),
    `extraSignals[${index}].signalKey`,
  );
  const source = assertValidEnum<DiagnosisSignalSource>(
    raw['source'],
    DIAGNOSIS_SIGNAL_SOURCE_SET,
    `extraSignals[${index}].source`,
  );
  const severity = assertValidEnum<DiagnosisSeverity>(
    raw['severity'],
    DIAGNOSIS_SEVERITY_SET,
    `extraSignals[${index}].severity`,
  );
  const evidenceRefs = normalizeEvidenceRefsInput(
    raw['evidenceRefs'],
    `extraSignals[${index}].evidenceRefs`,
  );
  const measuredCostMicroUsd = assertNonNegativeMicroUsdBigInt(
    raw['measuredCostMicroUsd'],
    `extraSignals[${index}].measuredCostMicroUsd`,
  );
  const latencyP95Ms = assertBoundedInt(
    raw['latencyP95Ms'],
    `extraSignals[${index}].latencyP95Ms`,
    0,
    PG_INT4_MAX,
  );
  const occurrenceCount = assertBoundedInt(
    raw['occurrenceCount'],
    `extraSignals[${index}].occurrenceCount`,
    -PG_INT4_MAX,
    PG_INT4_MAX,
  );
  const summary = assertNonEmptyText(
    assertStringField(raw['summary'], `extraSignals[${index}].summary`),
    `extraSignals[${index}].summary`,
  );

  const reusableCapabilitySlugs =
    raw['reusableCapabilitySlugs'] !== undefined
      ? assertStringArrayTrimmedNonEmpty(
          raw['reusableCapabilitySlugs'],
          `extraSignals[${index}].reusableCapabilitySlugs`,
        )
      : undefined;

  return {
    signalKey,
    source,
    severity,
    evidenceRefs,
    measuredCostMicroUsd,
    latencyP95Ms,
    occurrenceCount,
    summary,
    ...(reusableCapabilitySlugs !== undefined ? { reusableCapabilitySlugs } : {}),
  };
}

function mergeAuthoritativeDiagnosisSignal(
  authoritative: SelfDiagnosisSignalInput,
  incoming: SelfDiagnosisSignalInput,
): SelfDiagnosisSignalInput {
  const mergedEvidence = [
    ...new Set([
      ...authoritative.evidenceRefs.map((e) => e.trim()).filter((e) => e.length > 0),
      ...incoming.evidenceRefs.map((e) => e.trim()).filter((e) => e.length > 0),
    ]),
  ];
  const mergedSlugs = [
    ...new Set([
      ...(authoritative.reusableCapabilitySlugs ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
      ...(incoming.reusableCapabilitySlugs ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ]),
  ].sort(compareCodeUnits);

  return {
    signalKey: authoritative.signalKey.trim(),
    // Live PG16 telemetry remains authoritative on source, severity, and summary
    source: authoritative.source,
    severity: authoritative.severity,
    summary: authoritative.summary,
    evidenceRefs: mergedEvidence,
    measuredCostMicroUsd:
      incoming.measuredCostMicroUsd > authoritative.measuredCostMicroUsd
        ? incoming.measuredCostMicroUsd
        : authoritative.measuredCostMicroUsd,
    latencyP95Ms: Math.max(authoritative.latencyP95Ms, incoming.latencyP95Ms),
    occurrenceCount: Math.max(authoritative.occurrenceCount, incoming.occurrenceCount),
    reusableCapabilitySlugs: mergedSlugs,
  };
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

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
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

function reviveSelfDiagnosisFindingRecord(
  record: SelfDiagnosisFindingRecord,
): SelfDiagnosisFindingRecord {
  return {
    ...record,
    measuredCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.measuredCostMicroUsd, 'measuredCostMicroUsd'),
    ),
  };
}

function reviveRunSelfDiagnosisScanResult(
  result: RunSelfDiagnosisScanResult,
): RunSelfDiagnosisScanResult {
  return {
    ...result,
    findings: result.findings.map(reviveSelfDiagnosisFindingRecord),
  };
}

function reviveSystemChangeProposalRecord(
  record: SystemChangeProposalRecord,
): SystemChangeProposalRecord {
  return {
    ...record,
    costCapMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.costCapMicroUsd, 'costCapMicroUsd'),
    ),
  };
}

function mapSelfDiagnosisFindingRow(row: RawSelfDiagnosisFindingRow): SelfDiagnosisFindingRecord {
  const reusableSlugs = parseJsonStringArray(row.reusable_capability_slugs_json);
  return {
    findingId: diagnosisFindingId(row.id),
    companyId: companyId(row.company_id),
    signalKey: row.signal_key,
    signalSource: assertValidEnum<DiagnosisSignalSource>(
      row.signal_source,
      DIAGNOSIS_SIGNAL_SOURCE_SET,
      'self_diagnosis_finding.signal_source',
    ),
    severity: assertValidEnum<DiagnosisSeverity>(
      row.severity,
      DIAGNOSIS_SEVERITY_SET,
      'self_diagnosis_finding.severity',
    ),
    summary: row.summary,
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    reusableCapabilityChecked: row.reusable_capability_checked,
    reusableCapabilitySlugs: reusableSlugs,
    reuseExistingFirst: reusableSlugs.length > 0,
    measuredCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.measured_cost_micro_usd, 'self_diagnosis_finding.measured_cost_micro_usd'),
    ),
    latencyP95Ms: parseSafeIntColumn(row.latency_p95_ms, 'self_diagnosis_finding.latency_p95_ms'),
    occurrenceCount: parseSafeIntColumn(
      row.occurrence_count,
      'self_diagnosis_finding.occurrence_count',
    ),
    findingDigest: row.finding_digest,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'self_diagnosis_finding.recorded_at').iso,
  };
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

function mapSystemChangeProposalRow(row: RawSystemChangeProposalRow): SystemChangeProposalRecord {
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

function mapSystemScopeBaselineRow(row: RawSystemScopeBaselineRow): SystemScopeBaselineView {
  return {
    companyId: companyId(row.company_id),
    scopeRef: row.scope_ref,
    currentBaselineHash: row.current_baseline_hash,
    activeProposalId:
      row.active_proposal_id !== null ? systemChangeProposalId(row.active_proposal_id) : null,
    activeReleaseRef: row.active_release_ref,
    previousBaselineHash: row.previous_baseline_hash,
    previousReleaseRef: row.previous_release_ref,
    activeArtifactRef: row.active_artifact_ref,
    activeArtifactSha256: row.active_artifact_sha256,
    previousProposalId:
      row.previous_proposal_id !== null ? systemChangeProposalId(row.previous_proposal_id) : null,
    scopeHalted: Boolean(row.scope_halted),
    registeredByPrincipalId: principalId(row.registered_by_principal_id),
    version: parseSafeIntColumn(row.version, 'system_scope_baseline.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'system_scope_baseline.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'system_scope_baseline.updated_at').iso,
  };
}

// ============================================================================
// Transaction Helpers (Denied Audit & Tenant Isolation)
// ============================================================================

type TenantRefTable = 'opc.self_diagnosis_finding' | 'opc.principal';

interface TenantRefCheck {
  readonly table: TenantRefTable;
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

// ============================================================================
// Live PG16 Self-Diagnosis Collection & Capability Reuse Matching
// ============================================================================

function extractReuseTokens(text: string): string[] {
  const rawTokens = text.toLowerCase().split(/[^a-z0-9]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of rawTokens) {
    if (tok.length >= 3 && !GENERIC_REUSE_TOKENS.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

function matchReusableCapabilitySlugs(
  activeCaps: readonly ActiveCapabilityMeta[],
  searchTexts: readonly string[],
): string[] {
  if (activeCaps.length === 0) {
    return [];
  }
  const combinedLower = searchTexts.join(' ').toLowerCase();
  const signalTokenSet = new Set(extractReuseTokens(combinedLower));
  const matched: string[] = [];

  for (const cap of activeCaps) {
    const lowerSlug = cap.slug.toLowerCase();
    if (combinedLower.includes(lowerSlug)) {
      matched.push(cap.slug);
      continue;
    }
    let slugMatches = 0;
    for (const tok of cap.slugTokens) {
      if (signalTokenSet.has(tok)) {
        slugMatches += 1;
      }
    }
    if (slugMatches >= 2 || (cap.slugTokens.length === 1 && slugMatches === 1)) {
      matched.push(cap.slug);
      continue;
    }
    let descMatches = 0;
    for (const tok of cap.descTokens) {
      if (signalTokenSet.has(tok)) {
        descMatches += 1;
      }
    }
    if (slugMatches >= 1 && descMatches >= 1) {
      matched.push(cap.slug);
    } else if (descMatches >= 3) {
      matched.push(cap.slug);
    }
  }

  return [...new Set(matched)].sort(compareCodeUnits);
}

function computeP95Int(durations: readonly number[]): number {
  if (durations.length === 0) {
    return 0;
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Math.max(0, Math.min(PG_INT4_MAX, Math.round(sorted[idx] ?? 0)));
}

async function collectLiveDiagnosisTelemetryInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  params: {
    readonly lookbackCutoffIso: string;
    readonly sloErrorBudgetThresholdBps: number;
    readonly minRepetitionCount: number;
    readonly costAnomalyThresholdMicroUsd: MicroUsd;
  },
): Promise<{
  readonly activeCapabilities: readonly ActiveCapabilityMeta[];
  readonly signals: readonly SelfDiagnosisSignalInput[];
}> {
  // 1. Query active non-quarantined capabilities for reuse-first check
  const capRes = await client.query<{
    readonly id: string;
    readonly slug: string;
    readonly kind: string;
    readonly description: string;
  }>(
    `SELECT ci.id, ci.slug, ci.kind, ci.description
     FROM opc.capability_identity ci
     JOIN opc.capability_head ch
       ON ch.company_id = ci.company_id
      AND ch.capability_id = ci.id
     WHERE ci.company_id = $1
       AND ch.enabled = true
       AND ch.quarantined = false
     ORDER BY ci.slug ASC`,
    [targetCompanyId],
  );

  const activeCapabilities: ActiveCapabilityMeta[] = capRes.rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    description: row.description,
    slugTokens: extractReuseTokens(row.slug),
    descTokens: extractReuseTokens(row.description),
  }));

  const signals: SelfDiagnosisSignalInput[] = [];

  // 2. M5 opc.slo_observation_snapshot (SLO_BURN)
  const sloRes = await client.query<{
    readonly id: string;
    readonly window_id: string;
    readonly sample_count: number;
    readonly p95_ms: number;
    readonly error_budget_remaining_bps: number;
    readonly burn_rate_bps: number;
    readonly unknown_count: number;
    readonly cold_start_cost_micro_usd: string | number | bigint;
    readonly reuse_cost_micro_usd: string | number | bigint;
    readonly slo_passed: boolean;
    readonly window_name: string | null;
    readonly business_scope: string | null;
  }>(
    `SELECT s.id, s.window_id, s.sample_count, s.p95_ms,
            s.error_budget_remaining_bps, s.burn_rate_bps, s.unknown_count,
            s.cold_start_cost_micro_usd, s.reuse_cost_micro_usd, s.slo_passed,
            w.name AS window_name, w.business_scope
     FROM opc.slo_observation_snapshot s
     LEFT JOIN opc.operation_window w
       ON w.company_id = s.company_id
      AND w.id = s.window_id
     WHERE s.company_id = $1
       AND s.recorded_at >= $2::timestamptz
       AND (
         s.slo_passed = false
         OR s.error_budget_remaining_bps <= $3
         OR s.unknown_count > 0
       )
     ORDER BY s.recorded_at DESC, s.id ASC
     LIMIT 100`,
    [targetCompanyId, params.lookbackCutoffIso, params.sloErrorBudgetThresholdBps],
  );

  for (const snap of sloRes.rows) {
    const coldCost = nonNegativeMicroUsd(
      parseBigIntColumn(snap.cold_start_cost_micro_usd, 'slo_observation_snapshot.cold_start_cost_micro_usd'),
    );
    const reuseCost = nonNegativeMicroUsd(
      parseBigIntColumn(snap.reuse_cost_micro_usd, 'slo_observation_snapshot.reuse_cost_micro_usd'),
    );
    const measuredCostMicroUsd = nonNegativeMicroUsd(coldCost + reuseCost);
    const severity: DiagnosisSeverity =
      !snap.slo_passed || snap.error_budget_remaining_bps < 0 ? 'CRITICAL' : 'HIGH';
    const occurrenceCount = Math.max(
      1,
      snap.unknown_count > 0 ? snap.unknown_count : snap.sample_count,
    );
    const windowLabel =
      snap.window_name !== null ? `${snap.window_name} (${snap.business_scope ?? 'default'})` : snap.window_id;
    const summary = `SLO burn in window ${windowLabel}: sloPassed=${String(snap.slo_passed)}, errorBudgetRemainingBps=${snap.error_budget_remaining_bps}, burnRateBps=${snap.burn_rate_bps}, p95Ms=${snap.p95_ms}, unknownCount=${snap.unknown_count}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      windowLabel,
      summary,
    ]);
    signals.push({
      signalKey: `slo_burn:${snap.id}`,
      source: 'SLO_BURN',
      severity,
      evidenceRefs: [`slo_snapshot:${snap.id}`, `operation_window:${snap.window_id}`],
      measuredCostMicroUsd,
      latencyP95Ms: Math.max(0, snap.p95_ms),
      occurrenceCount,
      summary,
      reusableCapabilitySlugs,
    });
  }

  // 3. M3 opc.execution_experience (EXECUTION_FRICTION)
  const expRes = await client.query<{
    readonly id: string;
    readonly scope_ref: string;
    readonly purpose: string;
    readonly outcome_kind: 'SUCCESS' | 'FAILURE';
    readonly summary_text: string;
    readonly sanitized_payload_json: unknown;
    readonly cost_micro_usd: string | number | bigint;
    readonly duration_ms: string | number;
    readonly capability_slug: string | null;
  }>(
    `SELECT ee.id, ee.scope_ref, ee.purpose, ee.outcome_kind, ee.summary_text,
            ee.sanitized_payload_json, ee.cost_micro_usd, ee.duration_ms,
            ci.slug AS capability_slug
     FROM opc.execution_experience ee
     LEFT JOIN opc.capability_identity ci
       ON ci.company_id = ee.company_id
      AND ci.id = ee.capability_id
     WHERE ee.company_id = $1
       AND ee.created_at >= $2::timestamptz
     ORDER BY ee.created_at DESC, ee.id ASC
     LIMIT 500`,
    [targetCompanyId, params.lookbackCutoffIso],
  );

  interface MutableExperienceGroup {
    readonly groupKey: string;
    readonly purpose: string;
    readonly scopeRef: string;
    readonly capabilitySlug: string | null;
    occurrenceCount: number;
    failureCount: number;
    totalCostMicroUsd: bigint;
    readonly durations: number[];
    readonly evidenceRefs: string[];
    readonly sampleSummaries: string[];
  }

  const expGroups = new Map<string, MutableExperienceGroup>();
  for (const row of expRes.rows) {
    const payload = parseJsonRecord(row.sanitized_payload_json);
    const explicitKey =
      typeof payload['patternKey'] === 'string' && payload['patternKey'].trim().length > 0
        ? payload['patternKey'].trim()
        : typeof payload['taskFingerprint'] === 'string' && payload['taskFingerprint'].trim().length > 0
          ? payload['taskFingerprint'].trim()
          : null;
    const groupKey =
      explicitKey ??
      (row.capability_slug !== null ? `cap:${row.capability_slug}` : `${row.purpose}:${row.scope_ref}`);

    let group = expGroups.get(groupKey);
    if (group === undefined) {
      group = {
        groupKey,
        purpose: row.purpose,
        scopeRef: row.scope_ref,
        capabilitySlug: row.capability_slug,
        occurrenceCount: 0,
        failureCount: 0,
        totalCostMicroUsd: 0n,
        durations: [],
        evidenceRefs: [],
        sampleSummaries: [],
      };
      expGroups.set(groupKey, group);
    }

    group.occurrenceCount += 1;
    if (row.outcome_kind === 'FAILURE') {
      group.failureCount += 1;
    }
    group.totalCostMicroUsd += nonNegativeMicroUsd(
      parseBigIntColumn(row.cost_micro_usd, 'execution_experience.cost_micro_usd'),
    );
    group.durations.push(
      assertNonNegativePgInt32(
        parseSafeIntColumn(row.duration_ms, 'execution_experience.duration_ms'),
        'execution_experience.duration_ms',
      ),
    );
    if (group.evidenceRefs.length < 20) {
      group.evidenceRefs.push(`execution_experience:${row.id}`);
    }
    if (group.sampleSummaries.length < 3 && row.summary_text.trim().length > 0) {
      group.sampleSummaries.push(row.summary_text.trim());
    }
  }

  for (const group of expGroups.values()) {
    if (group.failureCount === 0 && group.occurrenceCount < params.minRepetitionCount) {
      continue;
    }
    if (group.capabilitySlug !== null && group.evidenceRefs.length < 21) {
      group.evidenceRefs.push(`capability:${group.capabilitySlug}`);
    }
    const measuredCost = nonNegativeMicroUsd(group.totalCostMicroUsd);
    const severity: DiagnosisSeverity =
      group.failureCount >= params.minRepetitionCount ||
      (group.failureCount > 0 && measuredCost >= params.costAnomalyThresholdMicroUsd)
        ? 'HIGH'
        : 'MEDIUM';
    const summary = `Execution friction on '${group.groupKey}' (purpose=${group.purpose}, scope=${group.scopeRef}): occurrences=${group.occurrenceCount}, failures=${group.failureCount}, costMicroUsd=${measuredCost.toString()}${group.sampleSummaries[0] !== undefined ? ` — ${group.sampleSummaries[0]}` : ''}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      group.groupKey,
      group.purpose,
      group.scopeRef,
      ...(group.capabilitySlug !== null ? [group.capabilitySlug] : []),
      ...group.sampleSummaries,
    ]);
    signals.push({
      signalKey: `exec_friction:${group.groupKey}`,
      source: 'EXECUTION_FRICTION',
      severity,
      evidenceRefs: group.evidenceRefs,
      measuredCostMicroUsd: measuredCost,
      latencyP95Ms: computeP95Int(group.durations),
      occurrenceCount: group.occurrenceCount,
      summary,
      reusableCapabilitySlugs,
    });
  }

  // 4. M1 opc.run + opc.step failed/lost clusters (EXECUTION_FRICTION)
  const runRes = await client.query<{
    readonly id: string;
    readonly task_id: string;
    readonly step_id: string | null;
    readonly status: string;
    readonly start_ts: Date | string;
    readonly end_ts: Date | string;
    readonly capability_ref: string | null;
    readonly step_key: string | null;
    readonly step_title: string | null;
  }>(
    `SELECT r.id, r.task_id, r.step_id, r.status,
            COALESCE(r.started_at, r.created_at) AS start_ts,
            COALESCE(r.ended_at, r.updated_at) AS end_ts,
            s.capability_ref, s.step_key, s.title AS step_title
     FROM opc.run r
     LEFT JOIN opc.step s
       ON s.company_id = r.company_id
      AND s.id = r.step_id
     WHERE r.company_id = $1
       AND r.status IN ('FAILED', 'LOST')
       AND r.created_at >= $2::timestamptz
     ORDER BY r.created_at DESC, r.id ASC
     LIMIT 500`,
    [targetCompanyId, params.lookbackCutoffIso],
  );

  interface MutableRunCluster {
    readonly clusterKey: string;
    readonly capabilityRef: string | null;
    readonly stepTitle: string | null;
    occurrenceCount: number;
    lostCount: number;
    readonly durations: number[];
    readonly evidenceRefs: string[];
    readonly taskIds: Set<string>;
  }

  const runClusters = new Map<string, MutableRunCluster>();
  for (const row of runRes.rows) {
    const clusterKey = row.capability_ref ?? row.step_key ?? `task:${row.task_id}`;
    let cluster = runClusters.get(clusterKey);
    if (cluster === undefined) {
      cluster = {
        clusterKey,
        capabilityRef: row.capability_ref,
        stepTitle: row.step_title,
        occurrenceCount: 0,
        lostCount: 0,
        durations: [],
        evidenceRefs: [],
        taskIds: new Set<string>(),
      };
      runClusters.set(clusterKey, cluster);
    }
    cluster.occurrenceCount += 1;
    if (row.status === 'LOST') {
      cluster.lostCount += 1;
    }
    const startMs = parseTimestampColumn(row.start_ts, 'run.start_ts').ms;
    const endMs = parseTimestampColumn(row.end_ts, 'run.end_ts').ms;
    cluster.durations.push(Math.max(0, Math.min(PG_INT4_MAX, Math.round(endMs - startMs))));
    cluster.taskIds.add(row.task_id);
    if (cluster.evidenceRefs.length < 20) {
      cluster.evidenceRefs.push(`run:${row.id}`);
    }
  }

  for (const cluster of runClusters.values()) {
    const taskIdArr = [...cluster.taskIds];
    let clusterCostMicroUsd = 0n;
    if (taskIdArr.length > 0) {
      const costRes = await client.query<{ readonly total_amount: string | number | bigint }>(
        `SELECT COALESCE(SUM(amount), 0)::bigint AS total_amount
         FROM opc.usage_entry
         WHERE company_id = $1
           AND task_id = ANY($2::uuid[])
           AND created_at >= $3::timestamptz`,
        [targetCompanyId, taskIdArr, params.lookbackCutoffIso],
      );
      const rawAmt = parseBigIntColumn(
        costRes.rows[0]?.total_amount ?? 0,
        'usage_entry.total_amount',
      );
      clusterCostMicroUsd = rawAmt > 0n ? rawAmt : 0n;
    }

    const severity: DiagnosisSeverity =
      cluster.lostCount > 0 || cluster.occurrenceCount >= params.minRepetitionCount
        ? 'HIGH'
        : 'MEDIUM';
    const summary = `Run failure cluster '${cluster.clusterKey}'${cluster.stepTitle !== null ? ` (${cluster.stepTitle})` : ''}: failedOrLostCount=${cluster.occurrenceCount}, lostCount=${cluster.lostCount}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      cluster.clusterKey,
      ...(cluster.capabilityRef !== null ? [cluster.capabilityRef] : []),
      ...(cluster.stepTitle !== null ? [cluster.stepTitle] : []),
    ]);
    signals.push({
      signalKey: `run_friction:${cluster.clusterKey}`,
      source: 'EXECUTION_FRICTION',
      severity,
      evidenceRefs: cluster.evidenceRefs,
      measuredCostMicroUsd: nonNegativeMicroUsd(clusterCostMicroUsd),
      latencyP95Ms: computeP95Int(cluster.durations),
      occurrenceCount: cluster.occurrenceCount,
      summary,
      reusableCapabilitySlugs,
    });
  }

  // 5. M4 Live Replay & Recovery Divergence (REPLAY_DIVERGENCE)
  const replayAuditRes = await client.query<{
    readonly id: string;
    readonly target_id: string | null;
    readonly decision: string;
    readonly reason: string | null;
    readonly metadata_json: unknown;
  }>(
    `SELECT id, target_id, decision, reason, metadata_json
     FROM opc.audit_log
     WHERE company_id = $1
       AND created_at >= $2::timestamptz
       AND (
         (
           target_type = 'replay_debug'
           AND (
             reason ILIKE '%diverged=true%'
             OR COALESCE(metadata_json->>'diverged', 'false') = 'true'
           )
         )
         OR COALESCE(metadata_json->>'replayDiverged', 'false') = 'true'
       )
     ORDER BY created_at DESC, id ASC
     LIMIT 100`,
    [targetCompanyId, params.lookbackCutoffIso],
  );

  for (const row of replayAuditRes.rows) {
    const meta = parseJsonRecord(row.metadata_json);
    const reasonText = row.reason ?? 'Replay causal trace divergence detected';
    const summary = `Replay divergence recorded in audit ${row.id}: ${reasonText}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      summary,
      typeof meta['mode'] === 'string' ? meta['mode'] : '',
    ]);
    signals.push({
      signalKey: `replay_divergence:audit:${row.id}`,
      source: 'REPLAY_DIVERGENCE',
      severity: 'CRITICAL',
      evidenceRefs: [
        `audit_log:${row.id}`,
        `replay_debug:${row.target_id ?? targetCompanyId}`,
      ],
      measuredCostMicroUsd: nonNegativeMicroUsd(0n),
      latencyP95Ms: 0,
      occurrenceCount: 1,
      summary,
      reusableCapabilitySlugs,
    });
  }

  const replayOutboxRes = await client.query<{
    readonly id: string;
    readonly event_type: string;
    readonly aggregate_id: string | null;
    readonly payload_json: unknown;
  }>(
    `SELECT id, event_type, aggregate_id, payload_json
     FROM opc.outbox_event
     WHERE company_id = $1
       AND created_at >= $2::timestamptz
       AND (
         event_type ILIKE '%REPLAY%DIVERG%'
         OR COALESCE(payload_json->>'diverged', 'false') = 'true'
       )
     ORDER BY created_at DESC, id ASC
     LIMIT 100`,
    [targetCompanyId, params.lookbackCutoffIso],
  );

  for (const ev of replayOutboxRes.rows) {
    const payload = parseJsonRecord(ev.payload_json);
    const summary = `Replay divergence event ${ev.event_type} (${ev.id})${typeof payload['reason'] === 'string' ? `: ${payload['reason']}` : ''}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [summary]);
    signals.push({
      signalKey: `replay_divergence:outbox:${ev.id}`,
      source: 'REPLAY_DIVERGENCE',
      severity: 'CRITICAL',
      evidenceRefs: [
        `outbox_event:${ev.id}`,
        ...(ev.aggregate_id !== null ? [`replay_aggregate:${ev.aggregate_id}`] : []),
      ],
      measuredCostMicroUsd: nonNegativeMicroUsd(0n),
      latencyP95Ms: 0,
      occurrenceCount: 1,
      summary,
      reusableCapabilitySlugs,
    });
  }

  const drillDivergenceRes = await client.query<{
    readonly id: string;
    readonly backup_snapshot_id: string;
    readonly rpo_ms: number;
    readonly rto_ms: number;
    readonly reconciliation_inventory_ref: string;
  }>(
    `SELECT id, backup_snapshot_id, rpo_ms, rto_ms, reconciliation_inventory_ref
     FROM opc.recovery_drill
     WHERE company_id = $1
       AND created_at >= $2::timestamptz
       AND verdict = 'KEEP_STOPPED'
     ORDER BY created_at DESC, id ASC
     LIMIT 100`,
    [targetCompanyId, params.lookbackCutoffIso],
  );

  for (const drill of drillDivergenceRes.rows) {
    const summary = `DR recovery drill ${drill.id} ended in KEEP_STOPPED (rpoMs=${drill.rpo_ms}, rtoMs=${drill.rto_ms}, inventory=${drill.reconciliation_inventory_ref})`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      summary,
      drill.reconciliation_inventory_ref,
    ]);
    signals.push({
      signalKey: `replay_divergence:drill:${drill.id}`,
      source: 'REPLAY_DIVERGENCE',
      severity: 'CRITICAL',
      evidenceRefs: [`recovery_drill:${drill.id}`, `backup_snapshot:${drill.backup_snapshot_id}`],
      measuredCostMicroUsd: nonNegativeMicroUsd(0n),
      latencyP95Ms: Math.max(0, drill.rto_ms),
      occurrenceCount: 1,
      summary,
      reusableCapabilitySlugs,
    });
  }

  // 6. M5 opc.tech_debt_item & M1 opc.usage_entry (COMPLEXITY_COST)
  // Note: Active open tech-debt items (`OPEN`, `TRIAGED`, `MITIGATING`) represent ongoing
  // carrying upkeep liability rather than point-in-time historical events, so they intentionally
  // surface regardless of original registration `created_at` age while upkeep meets threshold.
  const techDebtRes = await client.query<{
    readonly id: string;
    readonly asset_ref: string;
    readonly asset_kind: string;
    readonly criticality: 'CRITICAL_GUARD' | 'STANDARD' | 'LOW';
    readonly purpose: string;
    readonly upkeep_cost_micro_usd: string | number | bigint;
    readonly status: string;
  }>(
    `SELECT id, asset_ref, asset_kind, criticality, purpose, upkeep_cost_micro_usd, status
     FROM opc.tech_debt_item
     WHERE company_id = $1
       AND status IN ('OPEN', 'TRIAGED', 'MITIGATING')
       AND upkeep_cost_micro_usd >= $2::bigint
     ORDER BY upkeep_cost_micro_usd DESC, id ASC
     LIMIT 200`,
    [targetCompanyId, params.costAnomalyThresholdMicroUsd.toString()],
  );

  for (const item of techDebtRes.rows) {
    const upkeepCost = nonNegativeMicroUsd(
      parseBigIntColumn(item.upkeep_cost_micro_usd, 'tech_debt_item.upkeep_cost_micro_usd'),
    );
    const severity: DiagnosisSeverity = item.criticality === 'CRITICAL_GUARD' ? 'HIGH' : 'MEDIUM';
    const summary = `Tech-debt upkeep anomaly (${item.status}, ${item.criticality}) on ${item.asset_kind} '${item.asset_ref}': ${item.purpose}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      item.asset_ref,
      item.purpose,
      summary,
    ]);
    signals.push({
      signalKey: `tech_debt:${item.id}`,
      source: 'COMPLEXITY_COST',
      severity,
      evidenceRefs: [`tech_debt:${item.id}`, item.asset_ref],
      measuredCostMicroUsd: upkeepCost,
      latencyP95Ms: 0,
      occurrenceCount: 1,
      summary,
      reusableCapabilitySlugs,
    });
  }

  const usageCostRes = await client.query<{
    readonly usage_group: string;
    readonly entry_count: string;
    readonly total_amount: string | number | bigint;
    readonly sample_ids: readonly string[];
  }>(
    `SELECT
       COALESCE(model_name, provider_account) AS usage_group,
       COUNT(*)::text AS entry_count,
       SUM(amount)::bigint AS total_amount,
       (ARRAY_AGG(id::text ORDER BY created_at DESC, id ASC))[1:5] AS sample_ids
     FROM opc.usage_entry
     WHERE company_id = $1
       AND created_at >= $2::timestamptz
     GROUP BY COALESCE(model_name, provider_account)
     HAVING SUM(amount) >= $3::bigint
     ORDER BY SUM(amount) DESC, COALESCE(model_name, provider_account) ASC
     LIMIT 50`,
    [
      targetCompanyId,
      params.lookbackCutoffIso,
      params.costAnomalyThresholdMicroUsd.toString(),
    ],
  );

  for (const row of usageCostRes.rows) {
    const totalAmount = nonNegativeMicroUsd(
      parseBigIntColumn(row.total_amount, 'usage_entry.total_amount'),
    );
    const entryCount = Math.max(1, Number.parseInt(row.entry_count, 10));
    const evidenceRefs = row.sample_ids.map((id) => `usage_entry:${id}`);
    if (evidenceRefs.length === 0) {
      continue;
    }
    const summary = `Usage cost anomaly on '${row.usage_group}': entries=${entryCount}, totalMicroUsd=${totalAmount.toString()}`;
    const reusableCapabilitySlugs = matchReusableCapabilitySlugs(activeCapabilities, [
      row.usage_group,
      summary,
    ]);
    signals.push({
      signalKey: `usage_cost:${row.usage_group}`,
      source: 'COMPLEXITY_COST',
      severity: 'MEDIUM',
      evidenceRefs,
      measuredCostMicroUsd: totalAmount,
      latencyP95Ms: 0,
      occurrenceCount: entryCount,
      summary,
      reusableCapabilitySlugs,
    });
  }

  return {
    activeCapabilities,
    signals,
  };
}

// ============================================================================
// 4096-Bounded Reverse Lineage & Coupled Subsystem Helpers
// ============================================================================

function isRelativePathLike(ref: string): boolean {
  if (ref.startsWith('/') || ref.startsWith('\\') || ref.includes(':')) {
    return false;
  }
  return ref.includes('/') || ref.includes('\\') || ref.startsWith('.');
}

function normalizePathLikePreservingTraversal(rawPath: string): string {
  const forward = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  if (forward.includes('..') || forward.includes('%')) {
    return forward;
  }
  const kept: string[] = [];
  for (const seg of forward.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    kept.push(seg);
  }
  return kept.length > 0 ? kept.join('/') : '.';
}

/**
 * Canonicalizes relative filesystem scope references (`./a//b.ts` -> `a/b.ts`)
 * while leaving scheme-prefixed (`capability:...`) or absolute/traversal refs intact.
 */
export function canonicalizeRelativeScopeRef(rawScopeRef: string): string {
  if (!isRelativePathLike(rawScopeRef)) {
    return rawScopeRef;
  }
  return normalizePathLikePreservingTraversal(rawScopeRef);
}

async function isEvidenceRefLinkedInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly findingId: DiagnosisFindingId;
    readonly scopeRef: string;
    readonly rawScopeRef: string;
    readonly ref: string;
    readonly findingEvidenceSet: ReadonlySet<string>;
  },
): Promise<boolean> {
  if (params.findingEvidenceSet.has(params.ref)) {
    return true;
  }

  const colonIdx = params.ref.indexOf(':');
  if (colonIdx <= 0) {
    return false;
  }
  const prefix = params.ref.slice(0, colonIdx).toLowerCase();
  const suffix = params.ref.slice(colonIdx + 1).trim();
  if (suffix.length === 0) {
    return false;
  }

  const rawAltScope = params.rawScopeRef !== params.scopeRef ? params.rawScopeRef : null;
  const capSlug = params.scopeRef.startsWith('capability:')
    ? params.scopeRef.slice('capability:'.length)
    : null;

  switch (prefix) {
    case 'self_diagnosis_finding':
    case 'diagnosis_finding': {
      return suffix.toLowerCase() === params.findingId.toLowerCase();
    }
    case 'system_scope_baseline': {
      const normalizedSuffix = canonicalizeRelativeScopeRef(suffix);
      if (normalizedSuffix !== params.scopeRef && suffix !== params.rawScopeRef) {
        return false;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.system_scope_baseline
         WHERE company_id = $1 AND scope_ref = $2
         LIMIT 1`,
        [params.companyId, params.scopeRef],
      );
      return res.rows.length > 0;
    }
    case 'audit_log': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.audit_log
         WHERE company_id = $1
           AND id = $2
           AND (
             target_id = $3
             OR metadata_json->>'findingId' = $3
             OR metadata_json->>'scopeRef' = $4
             OR ($5::text IS NOT NULL AND metadata_json->>'scopeRef' = $5)
           )
         LIMIT 1`,
        [params.companyId, suffix, params.findingId, params.scopeRef, rawAltScope],
      );
      return res.rows.length > 0;
    }
    case 'outbox_event': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.outbox_event
         WHERE company_id = $1
           AND id = $2
           AND (
             aggregate_id = $3
             OR correlation_key = $3
             OR payload_json->>'findingId' = $3
             OR payload_json->>'scopeRef' = $4
             OR ($5::text IS NOT NULL AND payload_json->>'scopeRef' = $5)
           )
         LIMIT 1`,
        [params.companyId, suffix, params.findingId, params.scopeRef, rawAltScope],
      );
      return res.rows.length > 0;
    }
    case 'run': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.run r
         JOIN opc.task t
           ON t.company_id = r.company_id
          AND t.id = r.task_id
         LEFT JOIN opc.step s
           ON s.company_id = r.company_id
          AND s.id = r.step_id
         WHERE r.company_id = $1
           AND r.id = $2
           AND (
             t.business_scope = $3
             OR s.capability_ref = $3
             OR ($4::text IS NOT NULL AND (t.business_scope = $4 OR s.capability_ref = $4))
             OR ($5::text IS NOT NULL AND (t.business_scope = $5 OR s.capability_ref = $5))
           )
         LIMIT 1`,
        [params.companyId, suffix, params.scopeRef, rawAltScope, capSlug],
      );
      return res.rows.length > 0;
    }
    case 'slo_snapshot': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.slo_observation_snapshot s
         JOIN opc.operation_window w
           ON w.company_id = s.company_id
          AND w.id = s.window_id
         WHERE s.company_id = $1
           AND s.id = $2
           AND (
             w.business_scope = $3
             OR ($4::text IS NOT NULL AND w.business_scope = $4)
           )
         LIMIT 1`,
        [params.companyId, suffix, params.scopeRef, rawAltScope],
      );
      return res.rows.length > 0;
    }
    case 'execution_experience': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{
        readonly scope_ref: string;
        readonly capability_slug: string | null;
      }>(
        `SELECT ee.scope_ref, ci.slug AS capability_slug
         FROM opc.execution_experience ee
         LEFT JOIN opc.capability_identity ci
           ON ci.company_id = ee.company_id
          AND ci.id = ee.capability_id
         WHERE ee.company_id = $1 AND ee.id = $2
         LIMIT 1`,
        [params.companyId, suffix],
      );
      const found = res.rows[0];
      if (found === undefined) {
        return false;
      }
      const expCanonical = canonicalizeRelativeScopeRef(found.scope_ref);
      return (
        found.scope_ref === params.scopeRef ||
        expCanonical === params.scopeRef ||
        (rawAltScope !== null && found.scope_ref === rawAltScope) ||
        (capSlug !== null && found.capability_slug === capSlug)
      );
    }
    case 'tech_debt':
    case 'tech_debt_item': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const res = await client.query<{ readonly asset_ref: string }>(
        `SELECT asset_ref
         FROM opc.tech_debt_item
         WHERE company_id = $1 AND id = $2
         LIMIT 1`,
        [params.companyId, suffix],
      );
      const found = res.rows[0];
      if (found === undefined) {
        return false;
      }
      return (
        found.asset_ref === params.scopeRef ||
        canonicalizeRelativeScopeRef(found.asset_ref) === params.scopeRef ||
        (rawAltScope !== null && found.asset_ref === rawAltScope)
      );
    }
    case 'asset_lineage_edge': {
      if (!UUID_PATTERN.test(suffix)) {
        return false;
      }
      const findingTargets = [
        `diagnosis_finding:${params.findingId}`,
        `self_diagnosis_finding:${params.findingId}`,
      ];
      const res = await client.query<{ readonly exists: number }>(
        `SELECT 1 AS exists
         FROM opc.asset_lineage_edge
         WHERE company_id = $1
           AND id = $2
           AND (
             source_ref = $3
             OR target_ref = $3
             OR source_ref = ANY($4::text[])
             OR target_ref = ANY($4::text[])
             OR ($5::text IS NOT NULL AND (source_ref = $5 OR target_ref = $5))
           )
         LIMIT 1`,
        [params.companyId, suffix, params.scopeRef, findingTargets, rawAltScope],
      );
      return res.rows.length > 0;
    }
    default:
      return false;
  }
}

function expandLineageSeedVariants(rawSeed: string): readonly string[] {
  const trimmed = rawSeed.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const variants = new Set<string>([trimmed.toLowerCase()]);

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9._+-]*):(.*)$/.exec(trimmed);
  if (schemeMatch !== null) {
    const schemeLower = schemeMatch[1]!.toLowerCase();
    const rawBody = schemeMatch[2] ?? '';
    const leadingSlashesTrimmed = rawBody.replaceAll('\\', '/').replace(/^\/+/, '');
    const normalizedBody = normalizePathLikePreservingTraversal(leadingSlashesTrimmed).toLowerCase();
    if (normalizedBody.length > 0 && normalizedBody !== '.') {
      variants.add(`${schemeLower}:${normalizedBody}`);
      if (isRelativePathLike(normalizedBody)) {
        variants.add(normalizedBody);
      }
    }
  } else if (!trimmed.startsWith('/') && !trimmed.startsWith('\\')) {
    const normalized = normalizePathLikePreservingTraversal(trimmed).toLowerCase();
    if (normalized.length > 0) {
      variants.add(normalized);
    }
  }

  return [...variants];
}

async function computeReverseLineageClosureInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  scopeRef: string,
  lineageTargetRefs: readonly string[],
  maxLineageNodes: number,
  extraSeedRefs: readonly string[] = [],
): Promise<{
  readonly lineageComplete: boolean;
  readonly impactedRefs: readonly string[];
  readonly dependencyClosureHash: string;
}> {
  const lowerSeedSet = new Set<string>();
  for (const seed of [scopeRef, ...extraSeedRefs, ...lineageTargetRefs]) {
    for (const variant of expandLineageSeedVariants(seed)) {
      lowerSeedSet.add(variant);
    }
  }
  const lowerSeeds = [...lowerSeedSet];

  const revRes = await client.query<{ readonly ref: string }>(
    `WITH RECURSIVE rev_closure(ref) AS (
       SELECT e.source_ref
       FROM opc.asset_lineage_edge e
       WHERE e.company_id = $1
         AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
         AND (
           lower(e.target_ref) = ANY($2::text[])
           OR regexp_replace(
             regexp_replace(replace(lower(e.target_ref), '\\', '/'), '/+', '/', 'g'),
             '^(\\./)+',
             ''
           ) = ANY($2::text[])
         )
       UNION
       SELECT e.source_ref
       FROM rev_closure c
       JOIN opc.asset_lineage_edge e
         ON e.company_id = $1
        AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
        AND (
          lower(e.target_ref) = lower(c.ref)
          OR regexp_replace(
            regexp_replace(replace(lower(e.target_ref), '\\', '/'), '/+', '/', 'g'),
            '^(\\./)+',
            ''
          ) = regexp_replace(
            regexp_replace(replace(lower(c.ref), '\\', '/'), '/+', '/', 'g'),
            '^(\\./)+',
            ''
          )
        )
     )
     SELECT DISTINCT ref
     FROM rev_closure
     WHERE NOT (
       lower(ref) = ANY($2::text[])
       OR regexp_replace(
         regexp_replace(replace(lower(ref), '\\', '/'), '/+', '/', 'g'),
         '^(\\./)+',
         ''
       ) = ANY($2::text[])
     )
     ORDER BY ref ASC
     LIMIT $3`,
    [targetCompanyId, lowerSeeds, maxLineageNodes + 1],
  );

  const lineageComplete = revRes.rows.length <= maxLineageNodes;
  const impactedSet = new Set<string>();
  const sliceLimit = Math.min(revRes.rows.length, maxLineageNodes);
  for (let i = 0; i < sliceLimit; i += 1) {
    impactedSet.add(revRes.rows[i]!.ref);
  }
  const impactedRefs = [...impactedSet].sort(compareCodeUnits);

  const dependencyClosureHash = computeCanonicalSha256({
    scopeRef,
    lineageComplete,
    impactedRefs,
  });

  return {
    lineageComplete,
    impactedRefs,
    dependencyClosureHash,
  };
}

function normalizeCoupledSubsystems(
  scopeRef: string,
  explicitSubsystems: readonly string[],
): readonly string[] {
  const result = new Set<string>();
  for (const sub of explicitSubsystems) {
    const trimmed = sub.trim().toLowerCase();
    if (trimmed.length > 0) {
      result.add(trimmed);
    }
    for (const token of trimmed.split(/[/\\:._-]+/)) {
      if (COUPLED_SUBSYSTEM_TOKENS.has(token)) {
        result.add(token);
      }
    }
  }
  for (const token of scopeRef.toLowerCase().split(/[/\\:._-]+/)) {
    if (COUPLED_SUBSYSTEM_TOKENS.has(token)) {
      result.add(token);
    }
  }
  return [...result].sort(compareCodeUnits);
}

// ============================================================================
// 1. Run Self-Diagnosis Scan (`RouteOrgRequest`)
// ============================================================================

/**
 * Executes a read-only telemetry scan across live PG16 M5 SLO snapshots, M3 execution experiences
 * and M1 failed/lost runs, M4 replay/DR divergences, and M5 tech-debt / M1 usage cost anomalies,
 * checks active non-quarantined capabilities for reuse-first opportunities, rejects speculative
 * zero-evidence signals, and persists immutable `opc.self_diagnosis_finding` rows (`LIFE-07-01`).
 */
export async function runSelfDiagnosisScan(
  bus: CommandBus,
  input: RunSelfDiagnosisScanInput,
): Promise<CommandExecutionResult<RunSelfDiagnosisScanResult>> {
  const lookbackHours =
    input.lookbackHours !== undefined
      ? assertBoundedInt(input.lookbackHours, 'lookbackHours', 1, MAX_LOOKBACK_HOURS)
      : DEFAULT_LOOKBACK_HOURS;
  const sloErrorBudgetThresholdBps =
    input.sloErrorBudgetThresholdBps !== undefined
      ? assertBoundedInt(
          input.sloErrorBudgetThresholdBps,
          'sloErrorBudgetThresholdBps',
          -FULL_BPS,
          FULL_BPS,
        )
      : DEFAULT_SLO_ERROR_BUDGET_THRESHOLD_BPS;
  const minRepetitionCount =
    input.minRepetitionCount !== undefined
      ? assertBoundedInt(input.minRepetitionCount, 'minRepetitionCount', 1, PG_INT4_MAX)
      : DEFAULT_MIN_REPETITION_COUNT;
  const costAnomalyThresholdMicroUsd =
    input.costAnomalyThresholdMicroUsd !== undefined
      ? assertNonNegativeMicroUsdBigInt(
          input.costAnomalyThresholdMicroUsd,
          'costAnomalyThresholdMicroUsd',
        )
      : DEFAULT_COST_ANOMALY_THRESHOLD_MICRO_USD;

  let validatedExtraSignals: readonly SelfDiagnosisSignalInput[] = [];
  if (input.extraSignals !== undefined) {
    if (!Array.isArray(input.extraSignals)) {
      throw new OpcError('VALIDATION_ERROR', 'extraSignals must be an array');
    }
    const sanitized = input.extraSignals.map((raw, idx) => sanitizeExtraSignalItem(raw, idx));
    evaluateSelfDiagnosisSignals({ signals: sanitized });
    validatedExtraSignals = sanitized;
  }

  const execResult = await bus.execute<RunSelfDiagnosisScanResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'run_self_diagnosis_scan',
      lookbackHours,
      sloErrorBudgetThresholdBps,
      minRepetitionCount,
      costAnomalyThresholdMicroUsd: costAnomalyThresholdMicroUsd.toString(),
      extraSignals: serializeForCommandReceipt(validatedExtraSignals),
    },
    handler: async (tx) => {
      const lookbackCutoffIso = new Date(
        Math.max(0, tx.nowMs - lookbackHours * MS_PER_HOUR),
      ).toISOString();

      const telemetry = await collectLiveDiagnosisTelemetryInTx(tx.client, tx.companyId, {
        lookbackCutoffIso,
        sloErrorBudgetThresholdBps,
        minRepetitionCount,
        costAnomalyThresholdMicroUsd,
      });

      const liveSignalMap = new Map<string, SelfDiagnosisSignalInput>();

      for (const liveSig of telemetry.signals) {
        const key = liveSig.signalKey.trim();
        const existing = liveSignalMap.get(key);
        liveSignalMap.set(
          key,
          existing === undefined ? liveSig : mergeAuthoritativeDiagnosisSignal(existing, liveSig),
        );
      }

      const extraEval = evaluateSelfDiagnosisSignals({ signals: validatedExtraSignals });
      const rejectedCallerSignals: RejectedDiagnosisSignal[] = [...extraEval.rejected];

      for (const extraAccepted of extraEval.accepted) {
        const key = extraAccepted.signalKey.trim();
        const liveSig = liveSignalMap.get(key);
        const liveEvidenceSet =
          liveSig !== undefined
            ? new Set(liveSig.evidenceRefs.map((e) => e.trim()).filter((e) => e.length > 0))
            : null;
        const verifiedAgainstLiveDb =
          liveSig !== undefined &&
          liveSig.source === extraAccepted.source &&
          liveEvidenceSet !== null &&
          extraAccepted.evidenceRefs.length > 0 &&
          extraAccepted.evidenceRefs.every((ref) => liveEvidenceSet.has(ref.trim()));

        if (!verifiedAgainstLiveDb) {
          rejectedCallerSignals.push({
            signalKey: extraAccepted.signalKey,
            source: extraAccepted.source,
            severity: extraAccepted.severity,
            reasons: ['unverified_caller_signal'],
          });
        }
      }

      const evaluated = evaluateSelfDiagnosisSignals({
        signals: [...liveSignalMap.values()],
      });
      const combinedRejectedSignals: RejectedDiagnosisSignal[] = [
        ...rejectedCallerSignals,
        ...evaluated.rejected,
      ];

      const findings: SelfDiagnosisFindingRecord[] = [];
      const events: {
        readonly eventType: string;
        readonly aggregateType: string;
        readonly aggregateId: string;
        readonly correlationKey: string;
        readonly payload: Record<string, unknown>;
      }[] = [];

      for (const sig of evaluated.accepted) {
        const findingIdValue = diagnosisFindingId(randomUUID());
        const findingDigest = computeCanonicalSha256({
          signalKey: sig.signalKey,
          signalSource: sig.source,
          severity: sig.severity,
          summary: sig.summary,
          evidenceRefs: [...sig.evidenceRefs],
          reusableCapabilityChecked: true,
          reusableCapabilitySlugs: [...sig.reusableCapabilitySlugs],
          measuredCostMicroUsd: sig.measuredCostMicroUsd.toString(),
          latencyP95Ms: sig.latencyP95Ms,
          occurrenceCount: sig.occurrenceCount,
        });

        const insertRes = await tx.client.query<RawSelfDiagnosisFindingRow>(
          `INSERT INTO opc.self_diagnosis_finding (
             id, company_id, signal_key, signal_source, severity, summary,
             evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
             measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest,
             recorded_by_principal_id, recorded_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::jsonb, true, $8::jsonb,
             $9, $10, $11, $12,
             $13, $14::timestamptz
           )
           RETURNING ${SELF_DIAGNOSIS_FINDING_COLUMNS}`,
          [
            findingIdValue,
            tx.companyId,
            sig.signalKey,
            sig.source,
            sig.severity,
            sig.summary,
            JSON.stringify(sig.evidenceRefs),
            JSON.stringify(sig.reusableCapabilitySlugs),
            sig.measuredCostMicroUsd.toString(),
            sig.latencyP95Ms,
            sig.occurrenceCount,
            findingDigest,
            tx.actor.principalId,
            tx.nowIso,
          ],
        );

        const record = mapSelfDiagnosisFindingRow(insertRes.rows[0]!);
        findings.push(record);
        events.push({
          eventType: 'SELF_DIAGNOSIS_FINDING_RECORDED',
          aggregateType: 'self_diagnosis_finding',
          aggregateId: record.findingId,
          correlationKey: record.findingId,
          payload: {
            findingId: record.findingId,
            signalKey: record.signalKey,
            signalSource: record.signalSource,
            severity: record.severity,
            evidenceRefs: record.evidenceRefs,
            reusableCapabilityChecked: record.reusableCapabilityChecked,
            reusableCapabilitySlugs: record.reusableCapabilitySlugs,
            reuseExistingFirst: record.reuseExistingFirst,
            measuredCostMicroUsd: record.measuredCostMicroUsd.toString(),
            latencyP95Ms: record.latencyP95Ms,
            occurrenceCount: record.occurrenceCount,
            findingDigest: record.findingDigest,
          },
        });
      }

      const out: RunSelfDiagnosisScanResult = {
        findings,
        rejectedSignals: combinedRejectedSignals,
        activeCapabilityCount: telemetry.activeCapabilities.length,
      };

      return {
        result: out,
        receiptResult: serializeForCommandReceipt(out) as RunSelfDiagnosisScanResult,
        targetType: 'self_diagnosis_finding',
        targetId: findings[0]?.findingId ?? tx.companyId,
        auditSummary: `Self-diagnosis scan recorded ${findings.length} verified finding(s) and rejected ${combinedRejectedSignals.length} speculative signal(s) (activeCapabilities=${telemetry.activeCapabilities.length})`,
        auditMetadata: {
          lookbackHours,
          sloErrorBudgetThresholdBps,
          minRepetitionCount,
          costAnomalyThresholdMicroUsd: costAnomalyThresholdMicroUsd.toString(),
          acceptedCount: findings.length,
          rejectedCount: combinedRejectedSignals.length,
          activeCapabilityCount: telemetry.activeCapabilities.length,
        },
        events,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveRunSelfDiagnosisScanResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 2. Create Evidence-Backed SystemChangeProposal (`RouteOrgRequest`)
// ============================================================================

/**
 * Creates a `DRAFT` `SystemChangeProposal` (`RouteOrgRequest`) bound to a verified tenant
 * `self_diagnosis_finding`, non-empty reproducible evidence, active/non-spoofed proposer &
 * implementer principals, protected-domain scope & lineage firewall, 4096-bounded reverse
 * `opc.asset_lineage_edge` closure, coupled-subsystem mutex enforcement (`ADV-11`),
 * and rollback plan (`LIFE-07-01`).
 */
export async function createSystemChangeProposal(
  bus: CommandBus,
  input: CreateSystemChangeProposalInput,
): Promise<CommandExecutionResult<SystemChangeProposalRecord>> {
  const validFindingId = diagnosisFindingId(input.findingId);
  const title = assertNonEmptyText(input.title, 'title');
  const baseRelease = assertNonEmptyText(input.baseRelease, 'baseRelease');
  const requestedBaselineHash =
    input.baselineHash !== undefined ? assertSha256Hex(input.baselineHash, 'baselineHash') : undefined;
  const rawScopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const scopeRef = canonicalizeRelativeScopeRef(rawScopeRef);
  const mutexGroup =
    input.mutexGroup !== undefined && input.mutexGroup !== null
      ? assertNonEmptyText(input.mutexGroup, 'mutexGroup')
      : null;
  const explicitSubsystems =
    input.coupledSubsystems !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.coupledSubsystems, 'coupledSubsystems')
      : [];
  const riskLevel = assertValidEnum<DiagnosisSeverity>(
    input.riskLevel,
    DIAGNOSIS_SEVERITY_SET,
    'riskLevel',
  );
  const cleanEvidenceRefs = normalizeEvidenceRefsInput(input.evidenceRefs, 'evidenceRefs');
  const targetMetrics = assertPlainJsonObject(input.targetMetrics, 'targetMetrics');
  const costCapMicroUsd = assertPositiveMicroUsdBigInt(input.costCapMicroUsd, 'costCapMicroUsd');
  const trafficCapBps = assertBoundedInt(input.trafficCapBps, 'trafficCapBps', 1, FULL_BPS);
  const rollbackPlan = validateRollbackPlan(input.rollbackPlan);
  const validProposerId = principalId(input.proposerPrincipalId);
  const validImplementerId = principalId(input.implementerPrincipalId);
  const lineageTargetRefs =
    input.lineageTargetRefs !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.lineageTargetRefs, 'lineageTargetRefs')
      : [];
  const maxLineageNodes =
    input.maxLineageNodes !== undefined
      ? assertBoundedInt(input.maxLineageNodes, 'maxLineageNodes', 1, DEFAULT_MAX_LINEAGE_NODES)
      : DEFAULT_MAX_LINEAGE_NODES;

  const normalizedSubsystems = normalizeCoupledSubsystems(scopeRef, explicitSubsystems);

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SystemChangeProposalRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'create_system_change_proposal',
          findingId: validFindingId,
          title,
          baseRelease,
          baselineHash: requestedBaselineHash ?? null,
          scopeRef,
          mutexGroup,
          coupledSubsystems: normalizedSubsystems,
          riskLevel,
          evidenceRefs: cleanEvidenceRefs,
          targetMetrics,
          costCapMicroUsd: costCapMicroUsd.toString(),
          trafficCapBps,
          rollbackPlan,
          proposerPrincipalId: validProposerId,
          implementerPrincipalId: validImplementerId,
          lineageTargetRefs,
          maxLineageNodes,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.self_diagnosis_finding', id: validFindingId },
            { table: 'opc.principal', id: validProposerId },
            { table: 'opc.principal', id: validImplementerId },
          ]),
        handler: async (tx) => {
          const denyProposal = (
            reason: string,
            metadata: Record<string, unknown> = {},
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'system_change_proposal',
              targetId: validFindingId,
              reason,
              metadata: {
                action: 'create_system_change_proposal',
                findingId: validFindingId,
                scopeRef,
                mutexGroup,
                coupledSubsystems: normalizedSubsystems,
                proposerPrincipalId: validProposerId,
                implementerPrincipalId: validImplementerId,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              findingId: validFindingId,
              scopeRef,
              ...metadata,
            });
          };

          // 1. Principal & Agent-Spoofing Checks
          if (
            tx.actor.kind === 'agent' &&
            tx.actor.principalId.toLowerCase() !== validProposerId.toLowerCase()
          ) {
            denyProposal('Agent principals cannot propose system changes under another proposerPrincipalId');
          }

          const proposerRes = await tx.client.query<{
            readonly kind: string;
            readonly active: boolean;
            readonly agent_lifecycle: string | null;
          }>(
            `SELECT kind, active, agent_lifecycle
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validProposerId],
          );
          const proposerRow = proposerRes.rows[0];
          if (proposerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Proposer principal not found or access denied',
            );
          }
          if (!proposerRow.active) {
            denyProposal('Proposer principal must be active');
          }
          if (proposerRow.kind === 'agent' && proposerRow.agent_lifecycle !== 'ACTIVE') {
            denyProposal(
              `Agent proposer principal must have agent_lifecycle 'ACTIVE' (found ${String(proposerRow.agent_lifecycle)})`,
              { proposerAgentLifecycle: proposerRow.agent_lifecycle },
            );
          }

          const implementerRes = await tx.client.query<{
            readonly kind: string;
            readonly active: boolean;
            readonly agent_lifecycle: string | null;
          }>(
            `SELECT kind, active, agent_lifecycle
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validImplementerId],
          );
          const implementerRow = implementerRes.rows[0];
          if (implementerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Implementer principal not found or access denied',
            );
          }
          if (!implementerRow.active) {
            denyProposal('Implementer principal must be active');
          }
          if (implementerRow.kind === 'agent' && implementerRow.agent_lifecycle !== 'ACTIVE') {
            denyProposal(
              `Agent implementer principal must have agent_lifecycle 'ACTIVE' (found ${String(implementerRow.agent_lifecycle)})`,
              { implementerAgentLifecycle: implementerRow.agent_lifecycle },
            );
          }

          // 2. Evidence & Finding Verification (LIFE-07-01)
          const findingRes = await tx.client.query<{
            readonly id: string;
            readonly evidence_refs_json: unknown;
          }>(
            `SELECT id, evidence_refs_json
             FROM opc.self_diagnosis_finding
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validFindingId],
          );
          const findingRow = findingRes.rows[0];
          if (findingRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Diagnosis finding not found or access denied',
            );
          }

          const findingEvidenceRefs = parseJsonStringArray(findingRow.evidence_refs_json)
            .map((e) => e.trim())
            .filter((e) => e.length > 0);
          if (cleanEvidenceRefs.length === 0 || findingEvidenceRefs.length === 0) {
            denyProposal('System change proposal requires non-empty reproducible evidenceRefs');
          }
          const findingEvidenceSet = new Set(findingEvidenceRefs);
          const unverifiedEvidenceRefs: string[] = [];
          for (const ref of cleanEvidenceRefs) {
            const ok = await isEvidenceRefLinkedInTx(tx.client, {
              companyId: tx.companyId,
              findingId: validFindingId,
              scopeRef,
              rawScopeRef,
              ref,
              findingEvidenceSet,
            });
            if (!ok) {
              unverifiedEvidenceRefs.push(ref);
            }
          }
          if (unverifiedEvidenceRefs.length > 0) {
            denyProposal(
              'Proposal evidenceRefs must be verified by the referenced finding or linked tenant telemetry for this finding/scope',
              { unverifiedEvidenceRefs },
            );
          }
          const mergedEvidenceRefs = [
            ...new Set([...cleanEvidenceRefs, ...findingEvidenceRefs]),
          ];

          // 3. 4096-Bounded Reverse Lineage Closure (CXG-02)
          const closure = await computeReverseLineageClosureInTx(
            tx.client,
            tx.companyId,
            scopeRef,
            lineageTargetRefs,
            maxLineageNodes,
            rawScopeRef !== scopeRef ? [rawScopeRef] : [],
          );

          if (!closure.lineageComplete) {
            denyProposal('lineage_closure_incomplete_or_overflow', {
              maxLineageNodes,
              dependencyClosureHash: closure.dependencyClosureHash,
              lineageComplete: false,
            });
          }

          // 4. Protected-Domain Scope Gate & Coupled-Subsystem Pre-Registration Check (EVO-005, INV-011, ADV-11)
          const combinedLineageTargetRefs = [
            ...new Set([scopeRef, ...lineageTargetRefs, ...closure.impactedRefs]),
          ];
          const firewall = inspectSystemPatchFirewallAndAst({
            unifiedDiff: '',
            extraTouchedPaths: [scopeRef],
            lineageTargetRefs: combinedLineageTargetRefs,
            lineageClosureComplete: closure.lineageComplete,
            touchedSubsystems: normalizedSubsystems,
            mutexGroup,
            overlappingMutexRolloutCount: 0,
            combinedRegressionPassed: false,
          });

          if (firewall.coupledPairsTriggered.length > 0 && mutexGroup === null) {
            denyProposal('coupled_subsystem_proposal_requires_mutex_group', {
              coupledPairsTriggered: firewall.coupledPairsTriggered,
              violatedDomains: firewall.violatedDomains,
            });
          }

          if (!firewall.allowed) {
            denyProposal(firewall.reasons.join('; '), {
              touchedPaths: firewall.touchedPaths,
              violatedDomains: firewall.violatedDomains,
              coupledPairsTriggered: firewall.coupledPairsTriggered,
              reasons: firewall.reasons,
            });
          }

          // 4b. Trusted Scope Baseline Registry Check (B4 F-003 — never auto-create missing row!)
          const baselineRes = await tx.client.query<{
            readonly current_baseline_hash: string;
          }>(
            `SELECT current_baseline_hash
             FROM opc.system_scope_baseline
             WHERE company_id = $1 AND scope_ref = $2
             FOR SHARE`,
            [tx.companyId, scopeRef],
          );
          const baselineRow = baselineRes.rows[0];
          if (baselineRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System scope baseline must be registered before creating a system change proposal',
              { scopeRef },
            );
          }
          const authoritativeBaselineHash = baselineRow.current_baseline_hash;
          if (
            requestedBaselineHash !== undefined &&
            requestedBaselineHash !== authoritativeBaselineHash
          ) {
            const casReason = `Provided baselineHash (${requestedBaselineHash}) does not match registered scope baseline (${authoritativeBaselineHash}) for scope '${scopeRef}'`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'system_change_proposal',
              targetId: validFindingId,
              reason: casReason,
              metadata: {
                action: 'create_system_change_proposal',
                findingId: validFindingId,
                scopeRef,
                expectedBaselineHash: authoritativeBaselineHash,
                providedBaselineHash: requestedBaselineHash,
              },
            });
            throw new OpcError('CONFLICT_CAS', casReason, {
              findingId: validFindingId,
              scopeRef,
              expectedBaselineHash: authoritativeBaselineHash,
              providedBaselineHash: requestedBaselineHash,
            });
          }

          // 5. Persist DRAFT SystemChangeProposal + DERIVED_FROM lineage edge + outbox event
          const proposalIdValue = systemChangeProposalId(randomUUID());
          const insertRes = await tx.client.query<RawSystemChangeProposalRow>(
            `INSERT INTO opc.system_change_proposal (
               id, company_id, finding_id, title, base_release, baseline_hash,
               candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json,
               risk_level, evidence_refs_json, target_metrics_json, dependency_closure_hash,
               lineage_complete, cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
               rd_client_request_key, rd_runtime_state, proposer_principal_id,
               implementer_principal_id, status, version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               NULL, NULL, $7, $8, $9::jsonb,
               $10, $11::jsonb, $12::jsonb, $13,
               $14, $15, $16, $17::jsonb,
               NULL, 'NOT_STARTED', $18,
               $19, 'DRAFT', 1, $20::timestamptz, $20::timestamptz
             )
             RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
            [
              proposalIdValue,
              tx.companyId,
              validFindingId,
              title,
              baseRelease,
              authoritativeBaselineHash,
              scopeRef,
              mutexGroup,
              JSON.stringify(normalizedSubsystems),
              riskLevel,
              JSON.stringify(mergedEvidenceRefs),
              canonicalizeJson(targetMetrics),
              closure.dependencyClosureHash,
              closure.lineageComplete,
              costCapMicroUsd.toString(),
              trafficCapBps,
              canonicalizeJson(rollbackPlan),
              validProposerId,
              validImplementerId,
              tx.nowIso,
            ],
          );

          await tx.client.query(
            `INSERT INTO opc.asset_lineage_edge (
               company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json
             ) VALUES ($1, $2, $3, $4, 'DERIVED_FROM', $5, $6::jsonb)
             ON CONFLICT (company_id, source_ref, target_ref, relation) DO NOTHING`,
            [
              tx.companyId,
              randomUUID(),
              `system_change_proposal:${proposalIdValue}`,
              `diagnosis_finding:${validFindingId}`,
              tx.actor.principalId,
              canonicalizeJson({
                scopeRef,
                baselineHash: authoritativeBaselineHash,
                dependencyClosureHash: closure.dependencyClosureHash,
              }),
            ],
          );

          const record = mapSystemChangeProposalRow(insertRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as SystemChangeProposalRecord,
            targetType: 'system_change_proposal',
            targetId: record.proposalId,
            auditSummary: `Created DRAFT SystemChangeProposal '${record.title}' (${record.proposalId}) for scope '${record.scopeRef}' from finding ${record.findingId}`,
            auditMetadata: {
              proposalId: record.proposalId,
              findingId: record.findingId,
              scopeRef: record.scopeRef,
              mutexGroup: record.mutexGroup,
              coupledSubsystems: record.coupledSubsystems,
              riskLevel: record.riskLevel,
              dependencyClosureHash: record.dependencyClosureHash,
              lineageComplete: record.lineageComplete,
              costCapMicroUsd: record.costCapMicroUsd.toString(),
              trafficCapBps: record.trafficCapBps,
              proposerPrincipalId: record.proposerPrincipalId,
              implementerPrincipalId: record.implementerPrincipalId,
            },
            events: [
              {
                eventType: 'SYSTEM_CHANGE_PROPOSAL_CREATED',
                aggregateType: 'system_change_proposal',
                aggregateId: record.proposalId,
                correlationKey: record.proposalId,
                payload: {
                  proposalId: record.proposalId,
                  findingId: record.findingId,
                  title: record.title,
                  baseRelease: record.baseRelease,
                  baselineHash: record.baselineHash,
                  scopeRef: record.scopeRef,
                  mutexGroup: record.mutexGroup,
                  coupledSubsystems: record.coupledSubsystems,
                  riskLevel: record.riskLevel,
                  dependencyClosureHash: record.dependencyClosureHash,
                  lineageComplete: record.lineageComplete,
                  costCapMicroUsd: record.costCapMicroUsd.toString(),
                  trafficCapBps: record.trafficCapBps,
                  proposerPrincipalId: record.proposerPrincipalId,
                  implementerPrincipalId: record.implementerPrincipalId,
                  status: record.status,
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
      result: reviveSystemChangeProposalRecord(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 3. Read-Only Queries (`QueryAuthorizedView`, zero `idempotencyKey`)
// ============================================================================

/**
 * Lists tenant immutable self-diagnosis findings (`QueryAuthorizedView`).
 */
export async function listDiagnosisFindings(
  bus: CommandBus,
  input: ListDiagnosisFindingsInput,
): Promise<CommandExecutionResult<readonly SelfDiagnosisFindingRecord[]>> {
  const signalSourceFilter =
    input.signalSource !== undefined
      ? assertValidEnum<DiagnosisSignalSource>(
          input.signalSource,
          DIAGNOSIS_SIGNAL_SOURCE_SET,
          'signalSource',
        )
      : null;
  const severityFilter =
    input.severity !== undefined
      ? assertValidEnum<DiagnosisSeverity>(input.severity, DIAGNOSIS_SEVERITY_SET, 'severity')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly SelfDiagnosisFindingRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListDiagnosisFindings',
      signalSource: signalSourceFilter,
      severity: severityFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawSelfDiagnosisFindingRow>(
        `SELECT ${SELF_DIAGNOSIS_FINDING_COLUMNS}
         FROM opc.self_diagnosis_finding
         WHERE company_id = $1
           AND ($2::text IS NULL OR signal_source = $2)
           AND ($3::text IS NULL OR severity = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, signalSourceFilter, severityFilter, limit],
      );
      const records = res.rows.map(mapSelfDiagnosisFindingRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly SelfDiagnosisFindingRecord[],
        targetType: 'self_diagnosis_finding',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} self-diagnosis finding(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveSelfDiagnosisFindingRecord),
    };
  }
  return execResult;
}

/**
 * Lists tenant system change proposals (`QueryAuthorizedView`).
 */
export async function listSystemChangeProposals(
  bus: CommandBus,
  input: ListSystemChangeProposalsInput,
): Promise<CommandExecutionResult<readonly SystemChangeProposalRecord[]>> {
  const findingFilter =
    input.findingId !== undefined ? diagnosisFindingId(input.findingId) : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<SystemProposalStatus>(
          input.status,
          SYSTEM_PROPOSAL_STATUS_SET,
          'status',
        )
      : null;
  const mutexGroupFilter =
    input.mutexGroup !== undefined ? assertNonEmptyText(input.mutexGroup, 'mutexGroup') : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly SystemChangeProposalRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListSystemChangeProposals',
      findingId: findingFilter,
      status: statusFilter,
      mutexGroup: mutexGroupFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.self_diagnosis_finding', id: findingFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawSystemChangeProposalRow>(
        `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
         FROM opc.system_change_proposal
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR finding_id = $2)
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR mutex_group = $4)
         ORDER BY created_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, findingFilter, statusFilter, mutexGroupFilter, limit],
      );
      const records = res.rows.map(mapSystemChangeProposalRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly SystemChangeProposalRecord[],
        targetType: 'system_change_proposal',
        targetId: findingFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} system change proposal(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveSystemChangeProposalRecord),
    };
  }
  return execResult;
}

// ============================================================================
// 4. Trusted Scope Baseline Registry (`PublishCapability` & `QueryAuthorizedView`)
// ============================================================================

/**
 * Registers an authoritative scope baseline in `opc.system_scope_baseline` (`PublishCapability`,
 * strict `human | service` ONLY; `agent` principals are forbidden with durable post-rollback
 * `DENY` audit). Fails with `CONFLICT_CAS` if `(company_id, scope_ref)` already exists.
 */
export async function registerSystemScopeBaseline(
  bus: CommandBus,
  input: RegisterSystemScopeBaselineInput,
): Promise<CommandExecutionResult<SystemScopeBaselineView>> {
  const rawScopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const scopeRef = canonicalizeRelativeScopeRef(rawScopeRef);
  const baselineHash = assertSha256Hex(input.baselineHash, 'baselineHash');
  const activeReleaseRef = assertNonEmptyText(input.activeReleaseRef, 'activeReleaseRef');
  const artifactRef =
    input.artifactRef !== undefined && input.artifactRef !== null
      ? (() => {
          const valid = assertNonEmptyText(
            assertStringField(input.artifactRef, 'artifactRef'),
            'artifactRef',
          );
          if (valid.includes('\0')) {
            throw new OpcError('VALIDATION_ERROR', 'artifactRef cannot contain null bytes', {
              field: 'artifactRef',
            });
          }
          return valid;
        })()
      : null;
  const artifactSha256 =
    input.artifactSha256 !== undefined && input.artifactSha256 !== null
      ? assertSha256Hex(input.artifactSha256, 'artifactSha256')
      : null;

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SystemScopeBaselineView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'system_scope_baseline',
          targetId: scopeRef,
          metadata: {
            action: 'register_system_scope_baseline',
            scopeRef,
          },
        },
        payload: {
          action: 'register_system_scope_baseline',
          scopeRef,
          baselineHash,
          activeReleaseRef,
          artifactRef,
          artifactSha256,
        },
        handler: async (tx) => {
          if (tx.actor.kind === 'agent') {
            const denyReason = `Agent principals cannot register system scope baselines (got actor kind '${tx.actor.kind}')`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'system_scope_baseline',
              targetId: scopeRef,
              reason: denyReason,
              metadata: {
                action: 'register_system_scope_baseline',
                scopeRef,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              scopeRef,
              actorKind: tx.actor.kind,
            });
          }

          const existingRes = await tx.client.query<RawSystemScopeBaselineRow>(
            `SELECT ${SYSTEM_SCOPE_BASELINE_COLUMNS}
             FROM opc.system_scope_baseline
             WHERE company_id = $1 AND scope_ref = $2
             FOR UPDATE`,
            [tx.companyId, scopeRef],
          );
          const existingRow = existingRes.rows[0];
          if (existingRow !== undefined) {
            throw new OpcError(
              'CONFLICT_CAS',
              `System scope baseline already registered for scope '${scopeRef}'`,
              {
                scopeRef,
                currentBaselineHash: existingRow.current_baseline_hash,
                version: parseSafeIntColumn(existingRow.version, 'system_scope_baseline.version'),
              },
            );
          }

          const insertRes = await tx.client.query<RawSystemScopeBaselineRow>(
            `INSERT INTO opc.system_scope_baseline (
               company_id, scope_ref, current_baseline_hash, active_proposal_id,
               active_release_ref, previous_baseline_hash, previous_release_ref,
               active_artifact_ref, active_artifact_sha256, previous_proposal_id, scope_halted,
               registered_by_principal_id, version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, NULL,
               $4, NULL, NULL,
               $6, $7, NULL, false,
               $5, 1, $8::timestamptz, $8::timestamptz
             )
             RETURNING ${SYSTEM_SCOPE_BASELINE_COLUMNS}`,
            [
              tx.companyId,
              scopeRef,
              baselineHash,
              activeReleaseRef,
              tx.actor.principalId,
              artifactRef,
              artifactSha256,
              tx.nowIso,
            ],
          );

          await tx.client.query(
            `INSERT INTO opc.system_scope_baseline_history (
               id, company_id, scope_ref, baseline_hash, release_ref,
               proposal_id, artifact_ref, artifact_sha256, sequence_no, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5,
               NULL, $6, $7, 1, $8::timestamptz
             )`,
            [
              randomUUID(),
              tx.companyId,
              scopeRef,
              baselineHash,
              activeReleaseRef,
              artifactRef,
              artifactSha256,
              tx.nowIso,
            ],
          );

          const record = mapSystemScopeBaselineRow(insertRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as SystemScopeBaselineView,
            targetType: 'system_scope_baseline',
            targetId: record.scopeRef,
            auditSummary: `Registered system scope baseline '${record.scopeRef}' (hash=${record.currentBaselineHash}, release=${record.activeReleaseRef})`,
            auditMetadata: {
              scopeRef: record.scopeRef,
              currentBaselineHash: record.currentBaselineHash,
              activeReleaseRef: record.activeReleaseRef,
              activeArtifactRef: record.activeArtifactRef,
              activeArtifactSha256: record.activeArtifactSha256,
              version: record.version,
            },
            events: [
              {
                eventType: 'SYSTEM_SCOPE_BASELINE_REGISTERED',
                aggregateType: 'system_scope_baseline',
                aggregateId: record.scopeRef,
                correlationKey: record.scopeRef,
                payload: {
                  scopeRef: record.scopeRef,
                  currentBaselineHash: record.currentBaselineHash,
                  activeReleaseRef: record.activeReleaseRef,
                  activeArtifactRef: record.activeArtifactRef,
                  activeArtifactSha256: record.activeArtifactSha256,
                  registeredByPrincipalId: record.registeredByPrincipalId,
                  version: record.version,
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
          targetType: 'system_scope_baseline',
          targetId: scopeRef,
          reason: error.message,
          metadata: {
            action: 'register_system_scope_baseline',
            scopeRef,
          },
        };
      }
      return null;
    },
  );
}

/**
 * Lists tenant registered `opc.system_scope_baseline` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listSystemScopeBaselines(
  bus: CommandBus,
  input: ListSystemScopeBaselinesInput,
): Promise<CommandExecutionResult<readonly SystemScopeBaselineView[]>> {
  const scopeFilter =
    input.scopeRef !== undefined
      ? canonicalizeRelativeScopeRef(assertNonEmptyText(input.scopeRef, 'scopeRef'))
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly SystemScopeBaselineView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListSystemScopeBaselines',
      scopeRef: scopeFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawSystemScopeBaselineRow>(
        `SELECT ${SYSTEM_SCOPE_BASELINE_COLUMNS}
         FROM opc.system_scope_baseline
         WHERE company_id = $1
           AND ($2::text IS NULL OR scope_ref = $2)
         ORDER BY scope_ref ASC
         LIMIT $3`,
        [tx.companyId, scopeFilter, limit],
      );
      const records = res.rows.map(mapSystemScopeBaselineRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly SystemScopeBaselineView[],
        targetType: 'system_scope_baseline',
        targetId: scopeFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} system scope baseline(s)`,
      };
    },
  });
}
