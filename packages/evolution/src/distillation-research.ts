import { createHash, randomUUID } from 'node:crypto';
import {
  DISTILLATION_CHECKPOINT_STATUSES,
  DISTILLATION_JOB_STATUSES,
  TRAINING_DATASET_SPLITS,
  TRAINING_DATASET_STATUSES,
  evaluateDistillationCheckpointPromotion,
  evaluateDistillationDatasetEligibility,
  type DistillationCheckpointStatus,
  type DistillationJobStatus,
  type TrainingDatasetSplit,
  type TrainingDatasetStatus,
} from '@opc/domain';
import {
  CommandBus,
  wasDeniedAuditRecorded,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  capabilityId,
  capabilityReleaseId,
  companyId,
  distillationCheckpointId,
  distillationJobId,
  evaluationId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  trainingDatasetId,
  type CapabilityId,
  type CapabilityReleaseId,
  type CompanyId,
  type DistillationCheckpointId,
  type DistillationJobId,
  type EvaluationId,
  type MicroUsd,
  type PrincipalId,
  type TrainingDatasetId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const DEFAULT_MAX_LINEAGE_NODES = 4096;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const STRICT_ISO_WITH_TZ_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/;
const TYPED_UUID_REF_PATTERN =
  /^(memory|capability|capability_version|training_dataset|distillation_job|distillation_checkpoint):(.*)$/i;

const FORBIDDEN_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

const TRAINING_DATASET_SPLIT_SET: ReadonlySet<string> = new Set(TRAINING_DATASET_SPLITS);
const TRAINING_DATASET_STATUS_SET: ReadonlySet<string> = new Set(TRAINING_DATASET_STATUSES);
const DISTILLATION_JOB_STATUS_SET: ReadonlySet<string> = new Set(DISTILLATION_JOB_STATUSES);
const DISTILLATION_CHECKPOINT_STATUS_SET: ReadonlySet<string> = new Set(
  DISTILLATION_CHECKPOINT_STATUSES,
);

export const DISTILLATION_DISCLOSURE_NOTE =
  'Index deletion alone does not unlearn model parameters; impacted datasets tainted and checkpoints/models quarantined for retraining.' as const;

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface TrainingDatasetRecord {
  readonly datasetId: TrainingDatasetId;
  readonly companyId: CompanyId;
  readonly name: string;
  readonly split: TrainingDatasetSplit;
  readonly rightsRef: string;
  readonly providerTosAllowsDistillation: boolean;
  readonly piiCleared: boolean;
  readonly residencyRegion: string;
  readonly status: TrainingDatasetStatus;
  readonly sourceRefs: readonly string[];
  readonly datasetDigest: string;
  readonly expiresAtIso: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterTrainingDatasetInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly split: string;
  readonly rightsRef: string;
  readonly providerTosAllowsDistillation: boolean;
  readonly piiCleared: boolean;
  readonly residencyRegion: string;
  readonly sourceRefs: readonly string[];
  readonly expiresAtIso: string;
}

export interface DistillationJobRecord {
  readonly jobId: DistillationJobId;
  readonly companyId: CompanyId;
  readonly datasetId: TrainingDatasetId;
  readonly teacherModelRef: string;
  readonly studentBaseRef: string;
  readonly baselineComparisonRef: string;
  readonly researchBudgetCapMicroUsd: MicroUsd;
  readonly actualCostMicroUsd: MicroUsd;
  readonly status: DistillationJobStatus;
  readonly ownerPrincipalId: PrincipalId;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CreateDistillationJobInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly datasetId: TrainingDatasetId;
  readonly teacherModelRef: string;
  readonly studentBaseRef: string;
  readonly baselineComparisonRef: string;
  readonly researchBudgetCapMicroUsd: MicroUsd;
  readonly ownerPrincipalId: PrincipalId;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly actualCostMicroUsd?: MicroUsd | undefined;
}

export interface DistillationCheckpointRecord {
  readonly checkpointId: DistillationCheckpointId;
  readonly companyId: CompanyId;
  readonly jobId: DistillationJobId;
  readonly datasetId: TrainingDatasetId;
  readonly ownerPrincipalId: PrincipalId;
  readonly artifactDigest: string;
  readonly holdoutEvalId: EvaluationId | null;
  readonly evaluatorPrincipalId: PrincipalId | null;
  readonly holdoutNonInferior: boolean;
  readonly netEconomicGainMicroUsd: MicroUsd;
  readonly status: DistillationCheckpointStatus;
  readonly registeredCapabilityId: CapabilityId | null;
  readonly approvedByPrincipalId: PrincipalId | null;
  readonly quarantineReason: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface SubmitDistillationCheckpointInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly jobId: DistillationJobId;
  readonly artifactDigest: string;
  readonly actualCostMicroUsd: MicroUsd;
  readonly netEconomicGainEstimateMicroUsd?: MicroUsd | undefined;
}

export interface SubmitDistillationCheckpointResult {
  readonly job: DistillationJobRecord;
  readonly checkpoint: DistillationCheckpointRecord | null;
  readonly stoppedReason: 'research_budget_cap_exceeded' | null;
}

export interface EvaluateDistillationCheckpointInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly checkpointId: DistillationCheckpointId;
  readonly holdoutEvalId: EvaluationId;
  readonly holdoutNonInferior: boolean;
  readonly holdoutSampleSize: number;
  readonly holdoutUnknownCount: number;
  readonly minHoldoutSamples: number;
  readonly netEconomicGainMicroUsd: MicroUsd;
  readonly notes?: string | undefined;
}

export interface EvaluateDistillationCheckpointResult {
  readonly checkpoint: DistillationCheckpointRecord;
  readonly evaluationPassed: boolean;
  readonly mustQuarantine: boolean;
  readonly reasons: readonly string[];
}

export interface RevokeTrainingSourceAndQuarantineInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly revokedSourceRef: string;
  readonly reason: string;
  readonly maxLineageNodes?: number | undefined;
}

export interface RevokeTrainingSourceAndQuarantineResult {
  readonly revokedSourceRef: string;
  readonly lineageClosureComplete: boolean;
  readonly taintedDatasetIds: readonly TrainingDatasetId[];
  readonly abortedJobIds: readonly DistillationJobId[];
  readonly quarantinedCheckpointIds: readonly DistillationCheckpointId[];
  readonly quarantinedCapabilityIds: readonly CapabilityId[];
  readonly disclosureNote: string;
}

export interface ApproveAndRegisterDistilledModelInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly checkpointId: DistillationCheckpointId;
  readonly capabilitySlug: string;
  readonly capabilityTitle: string;
  readonly versionLabel: string;
  readonly artifactRef: string;
  readonly reason: string;
  readonly minHoldoutSamples?: number | undefined;
  readonly holdoutSampleSize?: number | undefined;
  readonly holdoutUnknownCount?: number | undefined;
}

export interface ApproveAndRegisterDistilledModelResult {
  readonly checkpoint: DistillationCheckpointRecord;
  readonly capabilityId: CapabilityId;
  readonly capabilityVersionId: string;
  readonly capabilityReleaseId: CapabilityReleaseId;
}

export interface ListTrainingDatasetsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: TrainingDatasetStatus | undefined;
  readonly split?: TrainingDatasetSplit | undefined;
  readonly limit?: number | undefined;
}

export interface ListDistillationJobsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly datasetId?: TrainingDatasetId | undefined;
  readonly status?: DistillationJobStatus | undefined;
  readonly limit?: number | undefined;
}

export interface ListDistillationCheckpointsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly jobId?: DistillationJobId | undefined;
  readonly datasetId?: TrainingDatasetId | undefined;
  readonly status?: DistillationCheckpointStatus | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PostgreSQL Row Shapes & Column Lists
// ============================================================================

interface RawTrainingDatasetRow {
  readonly id: string;
  readonly company_id: string;
  readonly name: string;
  readonly split: TrainingDatasetSplit;
  readonly rights_ref: string;
  readonly provider_tos_allows_distillation: boolean;
  readonly pii_cleared: boolean;
  readonly residency_region: string;
  readonly status: TrainingDatasetStatus;
  readonly source_refs_json: unknown;
  readonly dataset_digest: string;
  readonly expires_at: Date | string;
  readonly created_by_principal_id: string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawDistillationJobRow {
  readonly id: string;
  readonly company_id: string;
  readonly dataset_id: string;
  readonly teacher_model_ref: string;
  readonly student_base_ref: string;
  readonly baseline_comparison_ref: string;
  readonly research_budget_cap_micro_usd: string | number;
  readonly actual_cost_micro_usd: string | number;
  readonly status: DistillationJobStatus;
  readonly owner_principal_id: string;
  readonly evaluator_principal_id: string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawDistillationCheckpointRow {
  readonly id: string;
  readonly company_id: string;
  readonly job_id: string;
  readonly dataset_id: string;
  readonly owner_principal_id: string;
  readonly artifact_digest: string;
  readonly holdout_eval_id: string | null;
  readonly evaluator_principal_id: string | null;
  readonly holdout_non_inferior: boolean;
  readonly net_economic_gain_micro_usd: string | number;
  readonly status: DistillationCheckpointStatus;
  readonly registered_capability_id: string | null;
  readonly approved_by_principal_id: string | null;
  readonly quarantine_reason: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawEvaluationRow {
  readonly id: string;
  readonly company_id: string;
  readonly capability_version_id: string;
  readonly producer_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly dataset_ref: string;
  readonly dataset_hash: string;
  readonly rubric_hash: string;
  readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly evidence_ref: string | null;
  readonly report_json: unknown;
}

const TRAINING_DATASET_COLUMNS = `
  id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
  residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id,
  version, created_at, updated_at
`;

const DISTILLATION_JOB_COLUMNS = `
  id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
  research_budget_cap_micro_usd, actual_cost_micro_usd, status,
  owner_principal_id, evaluator_principal_id, version, created_at, updated_at
`;

const DISTILLATION_CHECKPOINT_COLUMNS = `
  id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
  holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
  status, registered_capability_id, approved_by_principal_id, quarantine_reason,
  version, created_at, updated_at
`;

// ============================================================================
// Validation, Normalization, Serialization & Revival Helpers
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

function assertBooleanField(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, {
      field,
      value,
    });
  }
  return value;
}

function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256`, {
      field,
    });
  }
  return value;
}

function assertValidCapabilitySlug(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'capabilitySlug must be a non-empty string', {
      field: 'capabilitySlug',
    });
  }
  const trimmed = assertNonEmptyText(raw, 'capabilitySlug');
  if (!SAFE_SLUG_PATTERN.test(trimmed) || FORBIDDEN_SLUGS.has(trimmed.toLowerCase())) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'capabilitySlug must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$',
      { capabilitySlug: raw },
    );
  }
  return trimmed;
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

function parseIsoTimestamp(
  raw: unknown,
  field: string,
): { readonly iso: string; readonly ms: number } {
  if (typeof raw !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an ISO-8601 timestamp string`, {
      field,
    });
  }
  const trimmed = assertNonEmptyText(raw, field);
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid non-negative ISO timestamp`, {
      field,
      value: raw,
    });
  }
  const iso = STRICT_ISO_WITH_TZ_PATTERN.test(trimmed) ? trimmed : new Date(ms).toISOString();
  return { iso, ms };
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

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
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

function reviveDistillationJobRecord(record: DistillationJobRecord): DistillationJobRecord {
  return {
    ...record,
    researchBudgetCapMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.researchBudgetCapMicroUsd, 'researchBudgetCapMicroUsd'),
    ),
    actualCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.actualCostMicroUsd, 'actualCostMicroUsd'),
    ),
  };
}

function reviveDistillationCheckpointRecord(
  record: DistillationCheckpointRecord,
): DistillationCheckpointRecord {
  return {
    ...record,
    netEconomicGainMicroUsd: microUsd(
      reviveBigIntField(record.netEconomicGainMicroUsd, 'netEconomicGainMicroUsd'),
    ),
  };
}

function reviveSubmitCheckpointResult(
  result: SubmitDistillationCheckpointResult,
): SubmitDistillationCheckpointResult {
  return {
    ...result,
    job: reviveDistillationJobRecord(result.job),
    checkpoint:
      result.checkpoint !== null ? reviveDistillationCheckpointRecord(result.checkpoint) : null,
  };
}

function reviveEvaluateCheckpointResult(
  result: EvaluateDistillationCheckpointResult,
): EvaluateDistillationCheckpointResult {
  return {
    ...result,
    checkpoint: reviveDistillationCheckpointRecord(result.checkpoint),
  };
}

function reviveApproveAndRegisterModelResult(
  result: ApproveAndRegisterDistilledModelResult,
): ApproveAndRegisterDistilledModelResult {
  return {
    ...result,
    checkpoint: reviveDistillationCheckpointRecord(result.checkpoint),
  };
}

// ============================================================================
// Typed Source Reference & Tenant Isolation Helpers
// ============================================================================

type TypedRefScheme =
  | 'memory'
  | 'capability'
  | 'capability_version'
  | 'training_dataset'
  | 'distillation_job'
  | 'distillation_checkpoint';

interface ParsedSourceRef {
  readonly normalizedRef: string;
  readonly scheme: TypedRefScheme | 'source' | 'other';
  readonly uuid: string | null;
}

function parseSourceRef(raw: string, field: string): ParsedSourceRef {
  const clean = assertNonEmptyText(raw, field);
  const typedMatch = TYPED_UUID_REF_PATTERN.exec(clean);
  if (typedMatch !== null) {
    const scheme = typedMatch[1]!.toLowerCase() as TypedRefScheme;
    const rest = (typedMatch[2] ?? '').trim();
    if (!UUID_PATTERN.test(rest)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `${field} with scheme '${scheme}:' must reference a valid UUID`,
        { field, value: raw },
      );
    }
    const lowerId = rest.toLowerCase();
    return {
      normalizedRef: `${scheme}:${lowerId}`,
      scheme,
      uuid: lowerId,
    };
  }
  if (clean.toLowerCase().startsWith('source:')) {
    const rest = clean.slice('source:'.length).trim();
    if (rest.length === 0) {
      throw new OpcError('VALIDATION_ERROR', `${field} with scheme 'source:' cannot be empty`, {
        field,
      });
    }
    return {
      normalizedRef: `source:${rest}`,
      scheme: 'source',
      uuid: null,
    };
  }
  return {
    normalizedRef: clean,
    scheme: 'other',
    uuid: null,
  };
}

function normalizeSourceRefsList(rawRefs: unknown): readonly ParsedSourceRef[] {
  if (!Array.isArray(rawRefs)) {
    throw new OpcError('VALIDATION_ERROR', 'sourceRefs must be an array of strings');
  }
  if (rawRefs.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'sourceRefs must contain at least one non-empty source reference',
    );
  }
  const seen = new Set<string>();
  const parsed: ParsedSourceRef[] = [];
  for (let i = 0; i < rawRefs.length; i += 1) {
    const item = rawRefs[i];
    if (typeof item !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `sourceRefs[${i}] must be a non-empty string`, {
        index: i,
      });
    }
    const p = parseSourceRef(item, `sourceRefs[${i}]`);
    if (seen.has(p.normalizedRef)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate sourceRef: ${p.normalizedRef}`, {
        sourceRef: p.normalizedRef,
      });
    }
    seen.add(p.normalizedRef);
    parsed.push(p);
  }
  return parsed;
}

type TenantRefTable =
  | 'opc.principal'
  | 'opc.memory_identity'
  | 'opc.capability_identity'
  | 'opc.capability_version'
  | 'opc.evaluation_record'
  | 'opc.training_dataset'
  | 'opc.distillation_job'
  | 'opc.distillation_checkpoint';

interface TenantRefCheck {
  readonly table: TenantRefTable;
  readonly id: string | null | undefined;
}

function refCheckForParsedSource(parsed: ParsedSourceRef): TenantRefCheck | null {
  if (parsed.uuid === null) {
    return null;
  }
  switch (parsed.scheme) {
    case 'memory':
      return { table: 'opc.memory_identity', id: parsed.uuid };
    case 'capability':
      return { table: 'opc.capability_identity', id: parsed.uuid };
    case 'capability_version':
      return { table: 'opc.capability_version', id: parsed.uuid };
    case 'training_dataset':
      return { table: 'opc.training_dataset', id: parsed.uuid };
    case 'distillation_job':
      return { table: 'opc.distillation_job', id: parsed.uuid };
    case 'distillation_checkpoint':
      return { table: 'opc.distillation_checkpoint', id: parsed.uuid };
    default:
      return null;
  }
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
// Row Mappers
// ============================================================================

function mapTrainingDatasetRow(row: RawTrainingDatasetRow): TrainingDatasetRecord {
  return {
    datasetId: trainingDatasetId(row.id),
    companyId: companyId(row.company_id),
    name: row.name,
    split: row.split,
    rightsRef: row.rights_ref,
    providerTosAllowsDistillation: row.provider_tos_allows_distillation,
    piiCleared: row.pii_cleared,
    residencyRegion: row.residency_region,
    status: row.status,
    sourceRefs: parseJsonStringArray(row.source_refs_json),
    datasetDigest: row.dataset_digest,
    expiresAtIso: parseTimestampColumn(row.expires_at, 'training_dataset.expires_at').iso,
    createdByPrincipalId: principalId(row.created_by_principal_id),
    version: parseSafeIntColumn(row.version, 'training_dataset.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'training_dataset.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'training_dataset.updated_at').iso,
  };
}

function mapDistillationJobRow(row: RawDistillationJobRow): DistillationJobRecord {
  return {
    jobId: distillationJobId(row.id),
    companyId: companyId(row.company_id),
    datasetId: trainingDatasetId(row.dataset_id),
    teacherModelRef: row.teacher_model_ref,
    studentBaseRef: row.student_base_ref,
    baselineComparisonRef: row.baseline_comparison_ref,
    researchBudgetCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.research_budget_cap_micro_usd,
        'distillation_job.research_budget_cap_micro_usd',
      ),
    ),
    actualCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.actual_cost_micro_usd, 'distillation_job.actual_cost_micro_usd'),
    ),
    status: row.status,
    ownerPrincipalId: principalId(row.owner_principal_id),
    evaluatorPrincipalId: principalId(row.evaluator_principal_id),
    version: parseSafeIntColumn(row.version, 'distillation_job.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'distillation_job.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'distillation_job.updated_at').iso,
  };
}

function mapDistillationCheckpointRow(
  row: RawDistillationCheckpointRow,
): DistillationCheckpointRecord {
  return {
    checkpointId: distillationCheckpointId(row.id),
    companyId: companyId(row.company_id),
    jobId: distillationJobId(row.job_id),
    datasetId: trainingDatasetId(row.dataset_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    artifactDigest: row.artifact_digest,
    holdoutEvalId: row.holdout_eval_id !== null ? evaluationId(row.holdout_eval_id) : null,
    evaluatorPrincipalId:
      row.evaluator_principal_id !== null ? principalId(row.evaluator_principal_id) : null,
    holdoutNonInferior: row.holdout_non_inferior,
    netEconomicGainMicroUsd: microUsd(
      parseBigIntColumn(
        row.net_economic_gain_micro_usd,
        'distillation_checkpoint.net_economic_gain_micro_usd',
      ),
    ),
    status: row.status,
    registeredCapabilityId:
      row.registered_capability_id !== null ? capabilityId(row.registered_capability_id) : null,
    approvedByPrincipalId:
      row.approved_by_principal_id !== null ? principalId(row.approved_by_principal_id) : null,
    quarantineReason: row.quarantine_reason,
    version: parseSafeIntColumn(row.version, 'distillation_checkpoint.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'distillation_checkpoint.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'distillation_checkpoint.updated_at').iso,
  };
}

// ============================================================================
// Upstream Revocation & Lineage Helpers (4096-bounded fail-closed)
// ============================================================================

function parseSoftSourceRef(rawRef: string): ParsedSourceRef {
  const clean = rawRef.trim();
  if (clean.length === 0) {
    return { normalizedRef: '', scheme: 'other', uuid: null };
  }
  const typedMatch = TYPED_UUID_REF_PATTERN.exec(clean);
  if (typedMatch !== null) {
    const scheme = typedMatch[1]!.toLowerCase() as TypedRefScheme;
    const rest = (typedMatch[2] ?? '').trim();
    if (UUID_PATTERN.test(rest)) {
      const lowerId = rest.toLowerCase();
      return { normalizedRef: `${scheme}:${lowerId}`, scheme, uuid: lowerId };
    }
  }
  if (clean.toLowerCase().startsWith('source:')) {
    const rest = clean.slice('source:'.length).trim();
    return { normalizedRef: `source:${rest}`, scheme: 'source', uuid: null };
  }
  return { normalizedRef: clean, scheme: 'other', uuid: null };
}

function buildSourceAliasCandidates(rawRef: string): readonly string[] {
  const parsed = parseSoftSourceRef(rawRef);
  const candidates = new Set<string>();
  const trimmed = rawRef.trim();
  if (trimmed.length > 0) {
    candidates.add(trimmed);
  }
  if (parsed.normalizedRef.length > 0) {
    candidates.add(parsed.normalizedRef);
  }
  if (parsed.scheme === 'source') {
    const rest = parsed.normalizedRef.slice('source:'.length);
    if (rest.length > 0) {
      candidates.add(rest);
    }
  } else if (parsed.scheme === 'other' && trimmed.length > 0) {
    candidates.add(`source:${trimmed}`);
  }
  return [...candidates];
}

async function isSingleRefRevokedInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  rawRef: string,
): Promise<boolean> {
  const parsed = parseSoftSourceRef(rawRef);
  const aliases = buildSourceAliasCandidates(rawRef);
  const lowerAliases = [...new Set(aliases.map((a) => a.toLowerCase()))];

  if (parsed.scheme === 'memory' && parsed.uuid !== null) {
    const headRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_head mh
       WHERE mh.company_id = $1
         AND mh.memory_id = $2::uuid
         AND (
           mh.latest_status IN ('INVALIDATED', 'DELETED', 'ARCHIVED')
           OR mh.revocation_epoch > 0
           OR mh.stale = true
         )
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (headRes.rows.length > 0) {
      return true;
    }

    const revRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_revocation r
       WHERE r.company_id = $1
         AND (
           r.memory_id = $2::uuid
           OR lower(r.target_ref) = ANY($3::text[])
           OR (r.source_ref IS NOT NULL AND lower(r.source_ref) = ANY($3::text[]))
           OR r.impacted_refs_json ?| $4::text[]
           OR EXISTS (
             SELECT 1
             FROM opc.memory_revision mr
             WHERE mr.company_id = $1
               AND mr.memory_id = $2::uuid
               AND (
                 (
                   r.source_ref IS NOT NULL
                   AND (
                     lower(mr.source_ref) = lower(r.source_ref)
                     OR lower('source:' || mr.source_ref) = lower(r.source_ref)
                     OR lower(mr.source_ref) = lower('source:' || r.source_ref)
                   )
                 )
                 OR lower(mr.source_ref) = lower(r.target_ref)
                 OR lower('source:' || mr.source_ref) = lower(r.target_ref)
               )
           )
         )
       LIMIT 1`,
      [targetCompanyId, parsed.uuid, lowerAliases, aliases],
    );
    return revRes.rows.length > 0;
  }

  if (parsed.scheme === 'capability' && parsed.uuid !== null) {
    const capRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.capability_head ch
       LEFT JOIN opc.capability_version av
         ON av.company_id = ch.company_id
        AND av.id = ch.active_version_id
       WHERE ch.company_id = $1
         AND ch.capability_id = $2::uuid
         AND (
           ch.quarantined = true
           OR av.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
           OR (
             ch.active_version_id IS NULL
             AND EXISTS (
               SELECT 1
               FROM opc.capability_version cv_bad
               WHERE cv_bad.company_id = ch.company_id
                 AND cv_bad.capability_id = ch.capability_id
                 AND cv_bad.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
             )
             AND NOT EXISTS (
               SELECT 1
               FROM opc.capability_version cv_ok
               WHERE cv_ok.company_id = ch.company_id
                 AND cv_ok.capability_id = ch.capability_id
                 AND cv_ok.status NOT IN ('QUARANTINED', 'RETIRED', 'REJECTED')
             )
           )
         )
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (capRes.rows.length > 0) {
      return true;
    }
  } else if (parsed.scheme === 'capability_version' && parsed.uuid !== null) {
    const verRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.capability_version cv
       LEFT JOIN opc.capability_head ch
         ON ch.company_id = cv.company_id
        AND ch.capability_id = cv.capability_id
       WHERE cv.company_id = $1
         AND cv.id = $2::uuid
         AND (
           cv.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
           OR ch.quarantined = true
         )
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (verRes.rows.length > 0) {
      return true;
    }
  } else if (parsed.scheme === 'training_dataset' && parsed.uuid !== null) {
    const dsRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.training_dataset
       WHERE company_id = $1
         AND id = $2::uuid
         AND status = 'TAINTED_REVOKED'
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (dsRes.rows.length > 0) {
      return true;
    }
  } else if (parsed.scheme === 'distillation_job' && parsed.uuid !== null) {
    const jobRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.distillation_job
       WHERE company_id = $1
         AND id = $2::uuid
         AND status = 'TAINTED_ABORTED'
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (jobRes.rows.length > 0) {
      return true;
    }
  } else if (parsed.scheme === 'distillation_checkpoint' && parsed.uuid !== null) {
    const ckptRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.distillation_checkpoint
       WHERE company_id = $1
         AND id = $2::uuid
         AND status = 'QUARANTINED'
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (ckptRes.rows.length > 0) {
      return true;
    }
  }

  const revRes = await client.query<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM opc.memory_revocation r
     WHERE r.company_id = $1
       AND (
         lower(r.target_ref) = ANY($2::text[])
         OR (r.source_ref IS NOT NULL AND lower(r.source_ref) = ANY($2::text[]))
         OR r.impacted_refs_json ?| $3::text[]
       )
     LIMIT 1`,
    [targetCompanyId, lowerAliases, aliases],
  );
  return revRes.rows.length > 0;
}

async function inspectUpstreamRevocationClosureInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  startRefs: readonly string[],
  maxNodes = DEFAULT_MAX_LINEAGE_NODES,
): Promise<{
  readonly lineageClosureComplete: boolean;
  readonly upstreamRevokedCount: number;
  readonly revokedRefs: readonly string[];
}> {
  if (startRefs.length === 0) {
    return { lineageClosureComplete: true, upstreamRevokedCount: 0, revokedRefs: [] };
  }

  const fwdRes = await client.query<{ readonly ref: string }>(
    `WITH RECURSIVE fwd_closure(ref) AS (
       SELECT DISTINCT s.ref
       FROM unnest($2::text[]) AS s(ref)
       UNION
       SELECT e.target_ref
       FROM opc.asset_lineage_edge e
       JOIN fwd_closure c ON lower(e.source_ref) = lower(c.ref)
       WHERE e.company_id = $1
         AND e.relation IN ('TRAINS_ON', 'DERIVED_FROM', 'USES')
     )
     SELECT ref
     FROM fwd_closure
     ORDER BY ref ASC
     LIMIT $3`,
    [targetCompanyId, [...startRefs], maxNodes + 1],
  );

  if (fwdRes.rows.length > maxNodes) {
    return {
      lineageClosureComplete: false,
      upstreamRevokedCount: 1,
      revokedRefs: ['lineage_closure_overflow'],
    };
  }

  const allRefs = [...new Set([...startRefs, ...fwdRes.rows.map((r) => r.ref)])].sort();
  const revokedRefs: string[] = [];
  for (const ref of allRefs) {
    if (await isSingleRefRevokedInTx(client, targetCompanyId, ref)) {
      revokedRefs.push(ref);
    }
  }

  return {
    lineageClosureComplete: true,
    upstreamRevokedCount: revokedRefs.length,
    revokedRefs,
  };
}

async function insertTrainsOnEdgeInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly sourceRef: string;
    readonly targetRef: string;
    readonly createdByPrincipalId: PrincipalId;
    readonly metadata: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO opc.asset_lineage_edge (
       company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json
     ) VALUES ($1, $2, $3, $4, 'TRAINS_ON', $5, $6::jsonb)
     ON CONFLICT (company_id, source_ref, target_ref, relation) DO NOTHING`,
    [
      params.companyId,
      randomUUID(),
      params.sourceRef,
      params.targetRef,
      params.createdByPrincipalId,
      canonicalizeJson(params.metadata),
    ],
  );
}

async function quarantineModelCapabilityInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly capabilityId: CapabilityId;
    readonly approverPrincipalId: PrincipalId;
    readonly reason: string;
    readonly nowIso: string;
  },
): Promise<boolean> {
  const capRes = await client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.capability_identity
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [params.companyId, params.capabilityId],
  );
  if (capRes.rows[0] === undefined) {
    return false;
  }

  const headRes = await client.query<{
    readonly enabled: boolean;
    readonly quarantined: boolean;
  }>(
    `SELECT enabled, quarantined
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = $2
     FOR UPDATE`,
    [params.companyId, params.capabilityId],
  );
  const headRow = headRes.rows[0];

  const verRes = await client.query<{
    readonly id: string;
    readonly version: string | number;
    readonly status: string;
    readonly last_evaluation_id: string | null;
  }>(
    `SELECT id, version, status, last_evaluation_id
     FROM opc.capability_version
     WHERE company_id = $1 AND capability_id = $2
     ORDER BY version ASC
     FOR UPDATE`,
    [params.companyId, params.capabilityId],
  );

  let touched = false;
  for (const ver of verRes.rows) {
    if (ver.status === 'REJECTED' || ver.status === 'RETIRED' || ver.status === 'QUARANTINED') {
      continue;
    }
    if (ver.status === 'DRAFT') {
      await client.query(
        `UPDATE opc.capability_version
         SET status = 'EVALUATING'
         WHERE company_id = $1 AND id = $2`,
        [params.companyId, ver.id],
      );
    }
    await client.query(
      `UPDATE opc.capability_version
       SET status = 'QUARANTINED'
       WHERE company_id = $1 AND id = $2`,
      [params.companyId, ver.id],
    );
    await client.query(
      `INSERT INTO opc.capability_release (
         company_id, id, capability_id, capability_version_id, version,
         evaluation_id, approver_principal_id, action, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'QUARANTINE', $8)`,
      [
        params.companyId,
        randomUUID(),
        params.capabilityId,
        ver.id,
        parseSafeIntColumn(ver.version, 'capability_version.version'),
        ver.last_evaluation_id,
        params.approverPrincipalId,
        params.reason,
      ],
    );
    touched = true;
  }

  if (headRow === undefined) {
    await client.query(
      `INSERT INTO opc.capability_head (
         company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at
       ) VALUES ($1, $2, NULL, NULL, false, true, 1, $3::timestamptz)`,
      [params.companyId, params.capabilityId, params.nowIso],
    );
    touched = true;
  } else if (headRow.enabled || !headRow.quarantined || touched) {
    await client.query(
      `UPDATE opc.capability_head
       SET enabled = false,
           quarantined = true,
           head_cas_version = head_cas_version + 1,
           updated_at = $3::timestamptz
       WHERE company_id = $1 AND capability_id = $2`,
      [params.companyId, params.capabilityId, params.nowIso],
    );
    touched = true;
  }

  return touched;
}

// ============================================================================
// 1. Register Training Dataset (`PublishCapability`, human | service ONLY)
// ============================================================================

/**
 * Registers a verified distillation training dataset (`PublishCapability`, `human | service` ONLY).
 * Rejects `HOLDOUT` splits, missing rights/ToS/PII clearance, expired windows, and already-revoked
 * upstream sources (`FORBIDDEN` + durable `DENY` audit), and records immutable `TRAINS_ON` lineage
 * edges in `opc.asset_lineage_edge`.
 */
export async function registerTrainingDataset(
  bus: CommandBus,
  input: RegisterTrainingDatasetInput,
): Promise<CommandExecutionResult<TrainingDatasetRecord>> {
  const name = assertNonEmptyText(input.name, 'name');
  if (typeof input.split !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'split must be a string', { field: 'split' });
  }
  const trimmedSplit = input.split.trim();
  if (typeof input.rightsRef !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'rightsRef must be a string', { field: 'rightsRef' });
  }
  const trimmedRightsRef = input.rightsRef.trim();
  const providerTosAllowsDistillation = assertBooleanField(
    input.providerTosAllowsDistillation,
    'providerTosAllowsDistillation',
  );
  const piiCleared = assertBooleanField(input.piiCleared, 'piiCleared');
  const residencyRegion = assertNonEmptyText(input.residencyRegion, 'residencyRegion');
  const parsedSources = normalizeSourceRefsList(input.sourceRefs);
  const normalizedSourceRefs = parsedSources.map((s) => s.normalizedRef);
  const parsedExpiresAt = parseIsoTimestamp(input.expiresAtIso, 'expiresAtIso');

  const tenantChecks: TenantRefCheck[] = [];
  for (const src of parsedSources) {
    const check = refCheckForParsedSource(src);
    if (check !== null) {
      tenantChecks.push(check);
    }
  }

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<TrainingDatasetRecord>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'register_training_dataset',
          name,
          split: trimmedSplit,
          rightsRef: trimmedRightsRef,
          providerTosAllowsDistillation,
          piiCleared,
          residencyRegion,
          sourceRefs: normalizedSourceRefs,
          expiresAtIso: parsedExpiresAt.iso,
        },
        resolveAuthContext: async (tx) =>
          tenantChecks.length > 0
            ? await collectNestedCompanyContext(tx.client, tx.companyId, tenantChecks)
            : {},
        handler: async (tx) => {
          const upstreamStatus = await inspectUpstreamRevocationClosureInTx(
            tx.client,
            tx.companyId,
            normalizedSourceRefs,
          );
          const expired = parsedExpiresAt.ms <= tx.nowMs;

          const eligibility = evaluateDistillationDatasetEligibility({
            split: trimmedSplit,
            rightsRef: trimmedRightsRef,
            providerTosAllowsDistillation,
            piiCleared,
            upstreamRevokedCount: upstreamStatus.upstreamRevokedCount,
            sourceCount: normalizedSourceRefs.length,
            expired,
          });

          if (!eligibility.eligible) {
            const isOnlySplitFormatError =
              eligibility.reasons.length === 1 &&
              eligibility.reasons[0] === 'invalid_training_dataset_split';
            if (isOnlySplitFormatError) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Invalid training dataset split: ${trimmedSplit}`,
                { split: trimmedSplit, reasons: eligibility.reasons },
              );
            }

            const denyReason = `Training dataset rejected: ${eligibility.reasons.join(', ')}`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'training_dataset',
              targetId: name,
              reason: denyReason,
              metadata: {
                action: 'register_training_dataset',
                split: trimmedSplit,
                reasons: eligibility.reasons,
                revokedRefs: upstreamStatus.revokedRefs,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              reasons: eligibility.reasons,
              revokedRefs: upstreamStatus.revokedRefs,
            });
          }

          const datasetIdValue = trainingDatasetId(randomUUID());
          const datasetDigest = computeCanonicalSha256({
            name,
            split: trimmedSplit,
            rightsRef: trimmedRightsRef,
            providerTosAllowsDistillation,
            piiCleared,
            residencyRegion,
            sourceRefs: [...normalizedSourceRefs].sort(),
            expiresAtIso: parsedExpiresAt.iso,
          });

          let insertRes;
          try {
            insertRes = await tx.client.query<RawTrainingDatasetRow>(
              `INSERT INTO opc.training_dataset (
                 id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
                 residency_region, status, source_refs_json, dataset_digest, expires_at,
                 created_by_principal_id, version, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, 'VERIFIED', $9::jsonb, $10, $11::timestamptz,
                 $12, 1, $13::timestamptz, $13::timestamptz
               )
               RETURNING ${TRAINING_DATASET_COLUMNS}`,
              [
                datasetIdValue,
                tx.companyId,
                name,
                trimmedSplit,
                trimmedRightsRef,
                providerTosAllowsDistillation,
                piiCleared,
                residencyRegion,
                JSON.stringify(normalizedSourceRefs),
                datasetDigest,
                parsedExpiresAt.iso,
                tx.actor.principalId,
                tx.nowIso,
              ],
            );
          } catch (error: unknown) {
            if (isPgUniqueViolation(error)) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Training dataset '${name}' already exists for company`,
                { name },
              );
            }
            throw error;
          }

          const datasetSourceRef = `training_dataset:${datasetIdValue}`;
          for (const srcRef of normalizedSourceRefs) {
            await insertTrainsOnEdgeInTx(tx.client, {
              companyId: tx.companyId,
              sourceRef: datasetSourceRef,
              targetRef: srcRef,
              createdByPrincipalId: tx.actor.principalId,
              metadata: {
                evidenceRef: trimmedRightsRef,
                split: trimmedSplit,
                datasetDigest,
              },
            });
          }

          const record = mapTrainingDatasetRow(insertRes.rows[0]!);
          return {
            result: record,
            targetType: 'training_dataset',
            targetId: record.datasetId,
            auditSummary: `Registered VERIFIED training dataset '${record.name}' (${record.split}, ${record.sourceRefs.length} sources)`,
            auditMetadata: {
              datasetId: record.datasetId,
              name: record.name,
              split: record.split,
              residencyRegion: record.residencyRegion,
              datasetDigest: record.datasetDigest,
              sourceCount: record.sourceRefs.length,
            },
            events: [
              {
                eventType: 'TRAINING_DATASET_REGISTERED',
                aggregateType: 'training_dataset',
                aggregateId: record.datasetId,
                correlationKey: record.datasetId,
                payload: {
                  datasetId: record.datasetId,
                  name: record.name,
                  split: record.split,
                  status: record.status,
                  residencyRegion: record.residencyRegion,
                  datasetDigest: record.datasetDigest,
                  sourceRefs: record.sourceRefs,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}

// ============================================================================
// 2. Distillation Jobs & Checkpoint Submission (`RouteOrgRequest`)
// ============================================================================

/**
 * Creates a bounded-budget distillation job (`RouteOrgRequest`), enforcing verified non-tainted
 * non-expired dataset status, live upstream non-revocation, `evaluatorPrincipalId !== ownerPrincipalId`
 * SoD, non-agent evaluator requirement, and `TRAINS_ON` lineage recording.
 */
export async function createDistillationJob(
  bus: CommandBus,
  input: CreateDistillationJobInput,
): Promise<CommandExecutionResult<DistillationJobRecord>> {
  const validDatasetId = trainingDatasetId(input.datasetId);
  const teacherModelRef = assertNonEmptyText(input.teacherModelRef, 'teacherModelRef');
  const studentBaseRef = assertNonEmptyText(input.studentBaseRef, 'studentBaseRef');
  const baselineComparisonRef = assertNonEmptyText(
    input.baselineComparisonRef,
    'baselineComparisonRef',
  );
  const researchBudgetCapMicroUsd = assertPositiveMicroUsdBigInt(
    input.researchBudgetCapMicroUsd,
    'researchBudgetCapMicroUsd',
  );
  const actualCostMicroUsd =
    input.actualCostMicroUsd !== undefined
      ? assertNonNegativeMicroUsdBigInt(input.actualCostMicroUsd, 'actualCostMicroUsd')
      : nonNegativeMicroUsd(0n);
  const validOwnerId = principalId(input.ownerPrincipalId);
  const validEvaluatorId = principalId(input.evaluatorPrincipalId);

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<DistillationJobRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'create_distillation_job',
          datasetId: validDatasetId,
          teacherModelRef,
          studentBaseRef,
          baselineComparisonRef,
          researchBudgetCapMicroUsd: researchBudgetCapMicroUsd.toString(),
          actualCostMicroUsd: actualCostMicroUsd.toString(),
          ownerPrincipalId: validOwnerId,
          evaluatorPrincipalId: validEvaluatorId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.training_dataset', id: validDatasetId },
            { table: 'opc.principal', id: validOwnerId },
            { table: 'opc.principal', id: validEvaluatorId },
          ]),
        handler: async (tx) => {
          const denyJob = (
            code: 'FORBIDDEN' | 'BUDGET_EXCEEDED',
            reason: string,
            metadata: Record<string, unknown> = {},
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'distillation_job',
              targetId: validDatasetId,
              reason,
              metadata: {
                action: 'create_distillation_job',
                datasetId: validDatasetId,
                ownerPrincipalId: validOwnerId,
                evaluatorPrincipalId: validEvaluatorId,
                ...metadata,
              },
            });
            throw new OpcError(code, reason, {
              datasetId: validDatasetId,
              ...metadata,
            });
          };

          if (
            tx.actor.kind === 'agent' &&
            tx.actor.principalId.toLowerCase() !== validOwnerId.toLowerCase()
          ) {
            denyJob(
              'FORBIDDEN',
              'Agent principals may only create distillation jobs owned by themselves',
            );
          }

          if (validOwnerId.toLowerCase() === validEvaluatorId.toLowerCase()) {
            denyJob(
              'FORBIDDEN',
              'Distillation job violates separation of duties: evaluatorPrincipalId must differ from ownerPrincipalId',
            );
          }

          const ownerRes = await tx.client.query<{
            readonly kind: string;
            readonly active: boolean;
            readonly agent_lifecycle: string | null;
          }>(
            `SELECT kind, active, agent_lifecycle
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validOwnerId],
          );
          const ownerRow = ownerRes.rows[0];
          if (ownerRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Owner principal not found or access denied');
          }
          if (!ownerRow.active) {
            denyJob('FORBIDDEN', 'Owner principal must be active');
          }
          if (ownerRow.kind === 'agent' && ownerRow.agent_lifecycle !== 'ACTIVE') {
            denyJob(
              'FORBIDDEN',
              `Agent owner principal must have agent_lifecycle 'ACTIVE' (found ${String(ownerRow.agent_lifecycle)})`,
              { ownerAgentLifecycle: ownerRow.agent_lifecycle },
            );
          }

          const evalRes = await tx.client.query<{ readonly kind: string; readonly active: boolean }>(
            `SELECT kind, active
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validEvaluatorId],
          );
          const evalRow = evalRes.rows[0];
          if (evalRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Evaluator principal not found or access denied',
            );
          }
          if (!evalRow.active) {
            denyJob('FORBIDDEN', 'Evaluator principal must be active');
          }
          if (evalRow.kind === 'agent') {
            denyJob(
              'FORBIDDEN',
              'Distillation evaluator must be an independent human or service principal (not agent)',
              { evaluatorKind: evalRow.kind },
            );
          }

          const dsRes = await tx.client.query<RawTrainingDatasetRow>(
            `SELECT ${TRAINING_DATASET_COLUMNS}
             FROM opc.training_dataset
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validDatasetId],
          );
          const dsRow = dsRes.rows[0];
          if (dsRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Training dataset not found or access denied',
            );
          }

          if (dsRow.status === 'TAINTED_REVOKED') {
            denyJob(
              'FORBIDDEN',
              `Training dataset ${validDatasetId} is TAINTED_REVOKED and cannot be used for distillation`,
              { datasetStatus: dsRow.status },
            );
          }
          const dsExpiresMs = parseTimestampColumn(dsRow.expires_at, 'training_dataset.expires_at').ms;
          if (dsRow.status !== 'VERIFIED' || dsExpiresMs <= tx.nowMs) {
            denyJob(
              'FORBIDDEN',
              `Training dataset ${validDatasetId} is not VERIFIED or has expired (status=${dsRow.status})`,
              { datasetStatus: dsRow.status },
            );
          }

          const sourceRefs = parseJsonStringArray(dsRow.source_refs_json);
          const upstreamCheck = await inspectUpstreamRevocationClosureInTx(
            tx.client,
            tx.companyId,
            [`training_dataset:${validDatasetId}`, ...sourceRefs],
          );
          if (!upstreamCheck.lineageClosureComplete || upstreamCheck.upstreamRevokedCount > 0) {
            denyJob(
              'FORBIDDEN',
              'Training dataset upstream source has been revoked or lineage closure overflowed',
              {
                lineageClosureComplete: upstreamCheck.lineageClosureComplete,
                revokedRefs: upstreamCheck.revokedRefs,
              },
            );
          }

          if (actualCostMicroUsd > researchBudgetCapMicroUsd) {
            denyJob(
              'BUDGET_EXCEEDED',
              `Initial actualCostMicroUsd (${actualCostMicroUsd.toString()}) exceeds researchBudgetCapMicroUsd (${researchBudgetCapMicroUsd.toString()})`,
              {
                actualCostMicroUsd: actualCostMicroUsd.toString(),
                researchBudgetCapMicroUsd: researchBudgetCapMicroUsd.toString(),
              },
            );
          }

          const jobIdValue = distillationJobId(randomUUID());
          const insertRes = await tx.client.query<RawDistillationJobRow>(
            `INSERT INTO opc.distillation_job (
               id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
               research_budget_cap_micro_usd, actual_cost_micro_usd, status,
               owner_principal_id, evaluator_principal_id, version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, 'RUNNING',
               $9, $10, 1, $11::timestamptz, $11::timestamptz
             )
             RETURNING ${DISTILLATION_JOB_COLUMNS}`,
            [
              jobIdValue,
              tx.companyId,
              validDatasetId,
              teacherModelRef,
              studentBaseRef,
              baselineComparisonRef,
              researchBudgetCapMicroUsd.toString(),
              actualCostMicroUsd.toString(),
              validOwnerId,
              validEvaluatorId,
              tx.nowIso,
            ],
          );

          await insertTrainsOnEdgeInTx(tx.client, {
            companyId: tx.companyId,
            sourceRef: `distillation_job:${jobIdValue}`,
            targetRef: `training_dataset:${validDatasetId}`,
            createdByPrincipalId: tx.actor.principalId,
            metadata: {
              teacherModelRef,
              studentBaseRef,
              baselineComparisonRef,
            },
          });

          const record = mapDistillationJobRow(insertRes.rows[0]!);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as DistillationJobRecord,
            targetType: 'distillation_job',
            targetId: record.jobId,
            auditSummary: `Created distillation job ${record.jobId} on dataset ${record.datasetId} (cap=${record.researchBudgetCapMicroUsd.toString()})`,
            auditMetadata: {
              jobId: record.jobId,
              datasetId: record.datasetId,
              ownerPrincipalId: record.ownerPrincipalId,
              evaluatorPrincipalId: record.evaluatorPrincipalId,
              researchBudgetCapMicroUsd: record.researchBudgetCapMicroUsd.toString(),
            },
            events: [
              {
                eventType: 'DISTILLATION_JOB_CREATED',
                aggregateType: 'distillation_job',
                aggregateId: record.jobId,
                correlationKey: record.datasetId,
                payload: {
                  jobId: record.jobId,
                  datasetId: record.datasetId,
                  status: record.status,
                  researchBudgetCapMicroUsd: record.researchBudgetCapMicroUsd.toString(),
                  actualCostMicroUsd: record.actualCostMicroUsd.toString(),
                  ownerPrincipalId: record.ownerPrincipalId,
                  evaluatorPrincipalId: record.evaluatorPrincipalId,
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
      result: reviveDistillationJobRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Submits a distillation checkpoint (`RouteOrgRequest`). Halts cleanly with `STOPPED_BUDGET` if
 * `actualCostMicroUsd` exceeds `researchBudgetCapMicroUsd`, otherwise transitions the job to
 * `COMPLETED`, inserts an `EVALUATING` checkpoint, and writes immutable `TRAINS_ON` lineage edges.
 */
export async function submitDistillationCheckpoint(
  bus: CommandBus,
  input: SubmitDistillationCheckpointInput,
): Promise<CommandExecutionResult<SubmitDistillationCheckpointResult>> {
  const validJobId = distillationJobId(input.jobId);
  const artifactDigest = assertSha256Hex(input.artifactDigest, 'artifactDigest');
  const actualCostMicroUsd = assertNonNegativeMicroUsdBigInt(
    input.actualCostMicroUsd,
    'actualCostMicroUsd',
  );
  const netGainEstimate =
    input.netEconomicGainEstimateMicroUsd !== undefined
      ? microUsd(assertBigIntField(input.netEconomicGainEstimateMicroUsd, 'netEconomicGainEstimateMicroUsd'))
      : undefined;

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SubmitDistillationCheckpointResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'submit_distillation_checkpoint',
          jobId: validJobId,
          artifactDigest,
          actualCostMicroUsd: actualCostMicroUsd.toString(),
          netEconomicGainEstimateMicroUsd:
            netGainEstimate !== undefined ? netGainEstimate.toString() : null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.distillation_job', id: validJobId },
          ]),
        handler: async (tx) => {
          const jobRes = await tx.client.query<RawDistillationJobRow>(
            `SELECT ${DISTILLATION_JOB_COLUMNS}
             FROM opc.distillation_job
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validJobId],
          );
          const jobRow = jobRes.rows[0];
          if (jobRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation job not found or access denied',
            );
          }

          const dsRes = await tx.client.query<RawTrainingDatasetRow>(
            `SELECT ${TRAINING_DATASET_COLUMNS}
             FROM opc.training_dataset
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, jobRow.dataset_id],
          );
          const dsRow = dsRes.rows[0];
          if (dsRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Training dataset not found or access denied',
            );
          }

          const denySubmit = (reason: string, metadata: Record<string, unknown> = {}): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'distillation_job',
              targetId: validJobId,
              reason,
              metadata: {
                action: 'submit_distillation_checkpoint',
                jobId: validJobId,
                datasetId: jobRow.dataset_id,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              jobId: validJobId,
              ...metadata,
            });
          };

          if (
            tx.actor.kind === 'agent' &&
            tx.actor.principalId.toLowerCase() !== jobRow.owner_principal_id.toLowerCase()
          ) {
            denySubmit('Agent principals cannot submit checkpoints for jobs owned by another principal', {
              ownerPrincipalId: jobRow.owner_principal_id,
            });
          }

          if (
            jobRow.status === 'STOPPED_BUDGET' ||
            jobRow.status === 'STOPPED_NO_GAIN' ||
            jobRow.status === 'TAINTED_ABORTED'
          ) {
            denySubmit(`Distillation job ${validJobId} is halted (${jobRow.status})`, {
              jobStatus: jobRow.status,
            });
          }
          if (jobRow.status !== 'PENDING' && jobRow.status !== 'RUNNING') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot submit checkpoint for distillation job in ${jobRow.status} status`,
              { jobId: validJobId, status: jobRow.status },
            );
          }

          const dsExpiresMs = parseTimestampColumn(dsRow.expires_at, 'training_dataset.expires_at').ms;
          if (dsRow.status !== 'VERIFIED' || dsExpiresMs <= tx.nowMs) {
            denySubmit(
              `Training dataset ${dsRow.id} is not VERIFIED or has expired (status=${dsRow.status})`,
              { datasetStatus: dsRow.status },
            );
          }

          const sourceRefs = parseJsonStringArray(dsRow.source_refs_json);
          const upstreamCheck = await inspectUpstreamRevocationClosureInTx(
            tx.client,
            tx.companyId,
            [`distillation_job:${validJobId}`, `training_dataset:${dsRow.id}`, ...sourceRefs],
          );
          if (!upstreamCheck.lineageClosureComplete || upstreamCheck.upstreamRevokedCount > 0) {
            denySubmit(
              'Upstream training source has been revoked; checkpoint submission rejected',
              { revokedRefs: upstreamCheck.revokedRefs },
            );
          }

          const existingCost = nonNegativeMicroUsd(
            parseBigIntColumn(jobRow.actual_cost_micro_usd, 'distillation_job.actual_cost_micro_usd'),
          );
          if (actualCostMicroUsd < existingCost) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `actualCostMicroUsd (${actualCostMicroUsd.toString()}) cannot decrease below recorded cost (${existingCost.toString()})`,
              {
                actualCostMicroUsd: actualCostMicroUsd.toString(),
                existingCostMicroUsd: existingCost.toString(),
              },
            );
          }

          const budgetCap = nonNegativeMicroUsd(
            parseBigIntColumn(
              jobRow.research_budget_cap_micro_usd,
              'distillation_job.research_budget_cap_micro_usd',
            ),
          );

          if (actualCostMicroUsd > budgetCap) {
            const stoppedJobRes = await tx.client.query<RawDistillationJobRow>(
              `UPDATE opc.distillation_job
               SET status = 'STOPPED_BUDGET',
                   actual_cost_micro_usd = $3,
                   version = version + 1,
                   updated_at = $4::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${DISTILLATION_JOB_COLUMNS}`,
              [tx.companyId, validJobId, actualCostMicroUsd.toString(), tx.nowIso],
            );
            const stoppedJob = mapDistillationJobRow(stoppedJobRes.rows[0]!);
            const out: SubmitDistillationCheckpointResult = {
              job: stoppedJob,
              checkpoint: null,
              stoppedReason: 'research_budget_cap_exceeded',
            };
            return {
              result: out,
              receiptResult: serializeForCommandReceipt(out) as SubmitDistillationCheckpointResult,
              targetType: 'distillation_job',
              targetId: stoppedJob.jobId,
              auditSummary: `Distillation job ${stoppedJob.jobId} stopped due to research budget cap (${actualCostMicroUsd.toString()} > ${budgetCap.toString()})`,
              auditMetadata: {
                jobId: stoppedJob.jobId,
                actualCostMicroUsd: actualCostMicroUsd.toString(),
                researchBudgetCapMicroUsd: budgetCap.toString(),
                stoppedReason: 'research_budget_cap_exceeded',
              },
              events: [
                {
                  eventType: 'DISTILLATION_JOB_STOPPED_BUDGET',
                  aggregateType: 'distillation_job',
                  aggregateId: stoppedJob.jobId,
                  correlationKey: stoppedJob.datasetId,
                  payload: {
                    jobId: stoppedJob.jobId,
                    datasetId: stoppedJob.datasetId,
                    actualCostMicroUsd: stoppedJob.actualCostMicroUsd.toString(),
                    researchBudgetCapMicroUsd: stoppedJob.researchBudgetCapMicroUsd.toString(),
                    stoppedReason: 'research_budget_cap_exceeded',
                  },
                },
              ],
            };
          }

          const completedJobRes = await tx.client.query<RawDistillationJobRow>(
            `UPDATE opc.distillation_job
             SET status = 'COMPLETED',
                 actual_cost_micro_usd = $3,
                 version = version + 1,
                 updated_at = $4::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${DISTILLATION_JOB_COLUMNS}`,
            [tx.companyId, validJobId, actualCostMicroUsd.toString(), tx.nowIso],
          );
          const completedJob = mapDistillationJobRow(completedJobRes.rows[0]!);

          const ckptIdValue = distillationCheckpointId(randomUUID());
          const insertedCkptRes = await tx.client.query<RawDistillationCheckpointRow>(
            `INSERT INTO opc.distillation_checkpoint (
               id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
               holdout_eval_id, evaluator_principal_id, holdout_non_inferior,
               net_economic_gain_micro_usd, status, registered_capability_id,
               approved_by_principal_id, quarantine_reason, version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               NULL, NULL, false,
               0, 'EVALUATING', NULL,
               NULL, NULL, 1, $7::timestamptz, $7::timestamptz
             )
             RETURNING ${DISTILLATION_CHECKPOINT_COLUMNS}`,
            [
              ckptIdValue,
              tx.companyId,
              validJobId,
              jobRow.dataset_id,
              jobRow.owner_principal_id,
              artifactDigest,
              tx.nowIso,
            ],
          );

          const ckptRef = `distillation_checkpoint:${ckptIdValue}`;
          await insertTrainsOnEdgeInTx(tx.client, {
            companyId: tx.companyId,
            sourceRef: ckptRef,
            targetRef: `distillation_job:${validJobId}`,
            createdByPrincipalId: tx.actor.principalId,
            metadata: { artifactDigest },
          });
          await insertTrainsOnEdgeInTx(tx.client, {
            companyId: tx.companyId,
            sourceRef: ckptRef,
            targetRef: `training_dataset:${jobRow.dataset_id}`,
            createdByPrincipalId: tx.actor.principalId,
            metadata: { artifactDigest },
          });

          const checkpoint = mapDistillationCheckpointRow(insertedCkptRes.rows[0]!);
          const out: SubmitDistillationCheckpointResult = {
            job: completedJob,
            checkpoint,
            stoppedReason: null,
          };

          return {
            result: out,
            receiptResult: serializeForCommandReceipt(out) as SubmitDistillationCheckpointResult,
            targetType: 'distillation_checkpoint',
            targetId: checkpoint.checkpointId,
            auditSummary: `Submitted distillation checkpoint ${checkpoint.checkpointId} for job ${completedJob.jobId}`,
            auditMetadata: {
              checkpointId: checkpoint.checkpointId,
              jobId: completedJob.jobId,
              datasetId: checkpoint.datasetId,
              artifactDigest: checkpoint.artifactDigest,
              actualCostMicroUsd: completedJob.actualCostMicroUsd.toString(),
              netEconomicGainEstimateMicroUsd: netGainEstimate?.toString() ?? null,
            },
            events: [
              {
                eventType: 'DISTILLATION_CHECKPOINT_SUBMITTED',
                aggregateType: 'distillation_checkpoint',
                aggregateId: checkpoint.checkpointId,
                correlationKey: completedJob.jobId,
                payload: {
                  checkpointId: checkpoint.checkpointId,
                  jobId: completedJob.jobId,
                  datasetId: checkpoint.datasetId,
                  artifactDigest: checkpoint.artifactDigest,
                  actualCostMicroUsd: completedJob.actualCostMicroUsd.toString(),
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
      result: reviveSubmitCheckpointResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 3. Independent Holdout Evaluation (`VerifyStep` with `not_producer` SoD)
// ============================================================================

/**
 * Evaluates a `distillation_checkpoint` (`VerifyStep` with kernel `not_producer` SoD).
 * Rejects owner self-evaluation (`SEPARATION_OF_DUTIES_VIOLATION` + `DENY` audit), non-designated
 * evaluators, and agents; quarantines immediately on tainted/revoked upstream sources; retires
 * checkpoints failing holdout non-inferiority or positive net economic gain; or transitions passing
 * checkpoints to `APPROVED_CANDIDATE`.
 */
export async function evaluateDistillationCheckpoint(
  bus: CommandBus,
  input: EvaluateDistillationCheckpointInput,
): Promise<CommandExecutionResult<EvaluateDistillationCheckpointResult>> {
  const validCheckpointId = distillationCheckpointId(input.checkpointId);
  const validHoldoutEvalId = evaluationId(input.holdoutEvalId);
  const holdoutNonInferior = assertBooleanField(input.holdoutNonInferior, 'holdoutNonInferior');
  const holdoutSampleSize = assertNonNegativeSafeInt(input.holdoutSampleSize, 'holdoutSampleSize');
  const holdoutUnknownCount = assertNonNegativeSafeInt(
    input.holdoutUnknownCount,
    'holdoutUnknownCount',
  );
  const minHoldoutSamples = assertPositiveSafeInt(input.minHoldoutSamples, 'minHoldoutSamples');
  if (holdoutUnknownCount > holdoutSampleSize) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `holdoutUnknownCount (${holdoutUnknownCount}) cannot exceed holdoutSampleSize (${holdoutSampleSize})`,
      { holdoutSampleSize, holdoutUnknownCount },
    );
  }
  const netEconomicGainMicroUsd = microUsd(
    assertBigIntField(input.netEconomicGainMicroUsd, 'netEconomicGainMicroUsd'),
  );
  const notes = input.notes !== undefined ? input.notes.trim() : '';

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<EvaluateDistillationCheckpointResult>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'evaluate_distillation_checkpoint',
          checkpointId: validCheckpointId,
          holdoutEvalId: validHoldoutEvalId,
          holdoutNonInferior,
          holdoutSampleSize,
          holdoutUnknownCount,
          minHoldoutSamples,
          netEconomicGainMicroUsd: netEconomicGainMicroUsd.toString(),
          notes,
        },
        resolveAuthContext: async (tx) => {
          const ckptRes = await tx.client.query<{
            readonly company_id: string;
            readonly owner_principal_id: string;
          }>(
            `SELECT company_id, owner_principal_id
             FROM opc.distillation_checkpoint
             WHERE id = $1`,
            [validCheckpointId],
          );
          const ckptRow = ckptRes.rows[0];
          if (ckptRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation checkpoint not found or access denied',
            );
          }

          const nestedCompanyIds: CompanyId[] = [];
          if (ckptRow.company_id !== tx.companyId) {
            nestedCompanyIds.push(companyId(ckptRow.company_id));
          }

          const evalLookupRes = await tx.client.query<{ readonly company_id: string }>(
            `SELECT company_id
             FROM opc.evaluation_record
             WHERE id = $1`,
            [validHoldoutEvalId],
          );
          const evalLookup = evalLookupRes.rows[0];
          if (evalLookup !== undefined && evalLookup.company_id !== tx.companyId) {
            nestedCompanyIds.push(companyId(evalLookup.company_id));
          }

          if (ckptRow.company_id === tx.companyId) {
            const ownerId = principalId(ckptRow.owner_principal_id);
            if (tx.actor.principalId.toLowerCase() === ownerId.toLowerCase()) {
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'VerifyStep',
                targetType: 'distillation_checkpoint',
                targetId: validCheckpointId,
                reason:
                  'Command VerifyStep violates not_producer separation of duties: owner cannot evaluate own distillation checkpoint',
                metadata: {
                  action: 'evaluate_distillation_checkpoint',
                  checkpointId: validCheckpointId,
                  ownerPrincipalId: ownerId,
                },
              });
            }
            return {
              resource: {
                companyId: tx.companyId,
                producerPrincipalId: ownerId,
                ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
              },
            };
          }

          return {
            resource: {
              companyId: tx.companyId,
              nestedCompanyIds,
            },
          };
        },
        handler: async (tx) => {
          const ckptRes = await tx.client.query<RawDistillationCheckpointRow>(
            `SELECT ${DISTILLATION_CHECKPOINT_COLUMNS}
             FROM opc.distillation_checkpoint
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validCheckpointId],
          );
          const ckptRow = ckptRes.rows[0];
          if (ckptRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation checkpoint not found or access denied',
            );
          }

          const jobRes = await tx.client.query<RawDistillationJobRow>(
            `SELECT ${DISTILLATION_JOB_COLUMNS}
             FROM opc.distillation_job
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, ckptRow.job_id],
          );
          const jobRow = jobRes.rows[0];
          if (jobRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation job not found or access denied',
            );
          }

          const dsRes = await tx.client.query<RawTrainingDatasetRow>(
            `SELECT ${TRAINING_DATASET_COLUMNS}
             FROM opc.training_dataset
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, ckptRow.dataset_id],
          );
          const dsRow = dsRes.rows[0];
          if (dsRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Training dataset not found or access denied',
            );
          }

          const denyEval = (
            code: 'FORBIDDEN' | 'SEPARATION_OF_DUTIES_VIOLATION',
            reason: string,
            metadata: Record<string, unknown> = {},
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'distillation_checkpoint',
              targetId: validCheckpointId,
              reason,
              metadata: {
                action: 'evaluate_distillation_checkpoint',
                checkpointId: validCheckpointId,
                holdoutEvalId: validHoldoutEvalId,
                ...metadata,
              },
            });
            throw new OpcError(code, reason, {
              checkpointId: validCheckpointId,
              ...metadata,
            });
          };

          if (tx.actor.kind === 'agent') {
            denyEval(
              'FORBIDDEN',
              'Agent principals cannot evaluate distillation checkpoints',
              { actorKind: tx.actor.kind },
            );
          }

          if (tx.actor.principalId.toLowerCase() !== jobRow.evaluator_principal_id.toLowerCase()) {
            denyEval(
              'FORBIDDEN',
              'Only the designated independent distillation job evaluator may evaluate this checkpoint',
              {
                expectedEvaluatorPrincipalId: jobRow.evaluator_principal_id,
                actualPrincipalId: tx.actor.principalId,
              },
            );
          }

          if (ckptRow.status !== 'EVALUATING') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot evaluate checkpoint in ${ckptRow.status} status`,
              { checkpointId: validCheckpointId, status: ckptRow.status },
            );
          }

          const evalRes = await tx.client.query<RawEvaluationRow>(
            `SELECT id, company_id, capability_version_id, producer_principal_id, reviewer_principal_id,
                    dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json
             FROM opc.evaluation_record
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validHoldoutEvalId],
          );
          const evalRow = evalRes.rows[0];
          if (evalRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Holdout evaluation_record not found or access denied',
            );
          }

          if (evalRow.reviewer_principal_id.toLowerCase() === jobRow.owner_principal_id.toLowerCase()) {
            denyEval(
              'SEPARATION_OF_DUTIES_VIOLATION',
              'Holdout evaluation_record reviewer cannot be the distillation job owner',
              { reviewerPrincipalId: evalRow.reviewer_principal_id },
            );
          }
          if (evalRow.reviewer_principal_id.toLowerCase() !== tx.actor.principalId.toLowerCase()) {
            denyEval(
              'FORBIDDEN',
              'Holdout evaluation_record reviewer must match evaluating principal',
              {
                evalReviewerPrincipalId: evalRow.reviewer_principal_id,
                actorPrincipalId: tx.actor.principalId,
              },
            );
          }

          const sourceRefs = parseJsonStringArray(dsRow.source_refs_json);
          const upstreamCheck = await inspectUpstreamRevocationClosureInTx(
            tx.client,
            tx.companyId,
            [
              `distillation_checkpoint:${validCheckpointId}`,
              `distillation_job:${jobRow.id}`,
              `training_dataset:${dsRow.id}`,
              ...sourceRefs,
            ],
          );
          const dsExpiresMs = parseTimestampColumn(dsRow.expires_at, 'training_dataset.expires_at').ms;
          const dsExpired = dsExpiresMs <= tx.nowMs;

          if (
            dsRow.status === 'TAINTED_REVOKED' ||
            dsRow.status !== 'VERIFIED' ||
            dsExpired ||
            !upstreamCheck.lineageClosureComplete ||
            upstreamCheck.upstreamRevokedCount > 0
          ) {
            const quarantineReason =
              dsRow.status === 'TAINTED_REVOKED' || upstreamCheck.upstreamRevokedCount > 0
                ? 'upstream_source_revoked_tainted'
                : !upstreamCheck.lineageClosureComplete
                  ? 'training_lineage_closure_incomplete'
                  : 'training_dataset_expired';

            if (
              (dsRow.status === 'TAINTED_REVOKED' ||
                upstreamCheck.upstreamRevokedCount > 0 ||
                !upstreamCheck.lineageClosureComplete) &&
              dsRow.status !== 'TAINTED_REVOKED'
            ) {
              await tx.client.query(
                `UPDATE opc.training_dataset
                 SET status = 'TAINTED_REVOKED', version = version + 1, updated_at = $3::timestamptz
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, dsRow.id, tx.nowIso],
              );
            }
            if (jobRow.status !== 'TAINTED_ABORTED' && (jobRow.status === 'PENDING' || jobRow.status === 'RUNNING' || jobRow.status === 'COMPLETED')) {
              await tx.client.query(
                `UPDATE opc.distillation_job
                 SET status = 'TAINTED_ABORTED', version = version + 1, updated_at = $3::timestamptz
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, jobRow.id, tx.nowIso],
              );
            }

            const qRes = await tx.client.query<RawDistillationCheckpointRow>(
              `UPDATE opc.distillation_checkpoint
               SET status = 'QUARANTINED',
                   quarantine_reason = $3,
                   version = version + 1,
                   updated_at = $4::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${DISTILLATION_CHECKPOINT_COLUMNS}`,
              [tx.companyId, validCheckpointId, quarantineReason, tx.nowIso],
            );
            const qCkpt = mapDistillationCheckpointRow(qRes.rows[0]!);
            const out: EvaluateDistillationCheckpointResult = {
              checkpoint: qCkpt,
              evaluationPassed: false,
              mustQuarantine: true,
              reasons: [quarantineReason],
            };
            return {
              result: out,
              receiptResult: serializeForCommandReceipt(out) as EvaluateDistillationCheckpointResult,
              targetType: 'distillation_checkpoint',
              targetId: qCkpt.checkpointId,
              auditSummary: `Quarantined distillation checkpoint ${qCkpt.checkpointId}: ${quarantineReason}`,
              auditMetadata: {
                checkpointId: qCkpt.checkpointId,
                quarantineReason,
                revokedRefs: upstreamCheck.revokedRefs,
              },
              events: [
                {
                  eventType: 'DISTILLATION_CHECKPOINT_QUARANTINED',
                  aggregateType: 'distillation_checkpoint',
                  aggregateId: qCkpt.checkpointId,
                  correlationKey: qCkpt.jobId,
                  payload: {
                    checkpointId: qCkpt.checkpointId,
                    jobId: qCkpt.jobId,
                    datasetId: qCkpt.datasetId,
                    quarantineReason,
                    revokedRefs: upstreamCheck.revokedRefs,
                  },
                },
              ],
            };
          }

          const authEvalStats = await loadAuthoritativeEvalSampleStatsInTx(
            tx.client,
            tx.companyId,
            validHoldoutEvalId,
            evalRow.report_json,
          );
          if (authEvalStats.dbSampleSize === undefined || authEvalStats.dbUnknownCount === undefined) {
            denyEval(
              'FORBIDDEN',
              'Holdout evaluation_record lacks authoritative DB sample counts in capability_profile_metric or report_json',
              { holdoutEvalId: validHoldoutEvalId },
            );
          }
          const dbSampleSize = authEvalStats.dbSampleSize!;
          const dbUnknownCount = authEvalStats.dbUnknownCount!;
          if (holdoutSampleSize !== dbSampleSize || holdoutUnknownCount !== dbUnknownCount) {
            denyEval(
              'FORBIDDEN',
              `Holdout sample counts (${holdoutSampleSize}, unknown=${holdoutUnknownCount}) disagree with authoritative DB evaluation metrics (${dbSampleSize}, unknown=${dbUnknownCount})`,
              {
                inputHoldoutSampleSize: holdoutSampleSize,
                inputHoldoutUnknownCount: holdoutUnknownCount,
                dbSampleSize,
                dbUnknownCount,
              },
            );
          }
          if (evalRow.verdict === 'PASS' && dbSampleSize - dbUnknownCount <= 0) {
            denyEval(
              'FORBIDDEN',
              'Holdout evaluation PASS requires positive known sample count (sample_size - unknown_count > 0)',
              { dbSampleSize, dbUnknownCount },
            );
          }

          const actualCost = nonNegativeMicroUsd(
            parseBigIntColumn(jobRow.actual_cost_micro_usd, 'distillation_job.actual_cost_micro_usd'),
          );
          const budgetCap = nonNegativeMicroUsd(
            parseBigIntColumn(
              jobRow.research_budget_cap_micro_usd,
              'distillation_job.research_budget_cap_micro_usd',
            ),
          );

          const failureReasons: string[] = [];
          if (evalRow.verdict !== 'PASS') {
            failureReasons.push('holdout_evaluation_verdict_not_pass');
          }
          if (!holdoutNonInferior) {
            failureReasons.push('holdout_non_inferiority_failed');
          }
          if (dbSampleSize < minHoldoutSamples) {
            failureReasons.push('insufficient_holdout_evaluation_samples');
          }
          if (netEconomicGainMicroUsd <= 0n) {
            failureReasons.push('non_positive_net_economic_gain');
          }
          if (actualCost > budgetCap) {
            failureReasons.push('research_budget_cap_exceeded');
          }

          if (failureReasons.length === 0) {
            const approvedRes = await tx.client.query<RawDistillationCheckpointRow>(
              `UPDATE opc.distillation_checkpoint
               SET status = 'APPROVED_CANDIDATE',
                   holdout_eval_id = $3,
                   evaluator_principal_id = $4,
                   holdout_non_inferior = true,
                   net_economic_gain_micro_usd = $5,
                   version = version + 1,
                   updated_at = $6::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${DISTILLATION_CHECKPOINT_COLUMNS}`,
              [
                tx.companyId,
                validCheckpointId,
                validHoldoutEvalId,
                tx.actor.principalId,
                netEconomicGainMicroUsd.toString(),
                tx.nowIso,
              ],
            );
            const approvedCkpt = mapDistillationCheckpointRow(approvedRes.rows[0]!);
            const out: EvaluateDistillationCheckpointResult = {
              checkpoint: approvedCkpt,
              evaluationPassed: true,
              mustQuarantine: false,
              reasons: [],
            };
            return {
              result: out,
              receiptResult: serializeForCommandReceipt(out) as EvaluateDistillationCheckpointResult,
              targetType: 'distillation_checkpoint',
              targetId: approvedCkpt.checkpointId,
              auditSummary: `Approved candidate checkpoint ${approvedCkpt.checkpointId} (gain=${approvedCkpt.netEconomicGainMicroUsd.toString()})`,
              auditMetadata: {
                checkpointId: approvedCkpt.checkpointId,
                holdoutEvalId: validHoldoutEvalId,
                holdoutSampleSize,
                holdoutUnknownCount,
                minHoldoutSamples,
                netEconomicGainMicroUsd: netEconomicGainMicroUsd.toString(),
                notes,
              },
              events: [
                {
                  eventType: 'DISTILLATION_CHECKPOINT_EVALUATED',
                  aggregateType: 'distillation_checkpoint',
                  aggregateId: approvedCkpt.checkpointId,
                  correlationKey: approvedCkpt.jobId,
                  payload: {
                    checkpointId: approvedCkpt.checkpointId,
                    jobId: approvedCkpt.jobId,
                    holdoutEvalId: validHoldoutEvalId,
                    evaluatorPrincipalId: tx.actor.principalId,
                    holdoutNonInferior: true,
                    netEconomicGainMicroUsd: netEconomicGainMicroUsd.toString(),
                  },
                },
              ],
            };
          }

          const retiredRes = await tx.client.query<RawDistillationCheckpointRow>(
            `UPDATE opc.distillation_checkpoint
             SET status = 'RETIRED',
                 holdout_eval_id = $3,
                 evaluator_principal_id = $4,
                 holdout_non_inferior = false,
                 net_economic_gain_micro_usd = $5,
                 version = version + 1,
                 updated_at = $6::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${DISTILLATION_CHECKPOINT_COLUMNS}`,
            [
              tx.companyId,
              validCheckpointId,
              validHoldoutEvalId,
              tx.actor.principalId,
              netEconomicGainMicroUsd.toString(),
              tx.nowIso,
            ],
          );
          const retiredCkpt = mapDistillationCheckpointRow(retiredRes.rows[0]!);
          const out: EvaluateDistillationCheckpointResult = {
            checkpoint: retiredCkpt,
            evaluationPassed: false,
            mustQuarantine: false,
            reasons: failureReasons,
          };
          return {
            result: out,
            receiptResult: serializeForCommandReceipt(out) as EvaluateDistillationCheckpointResult,
            targetType: 'distillation_checkpoint',
            targetId: retiredCkpt.checkpointId,
            auditSummary: `Retired distillation checkpoint ${retiredCkpt.checkpointId}: ${failureReasons.join(', ')}`,
            auditMetadata: {
              checkpointId: retiredCkpt.checkpointId,
              holdoutEvalId: validHoldoutEvalId,
              holdoutSampleSize,
              holdoutUnknownCount,
              minHoldoutSamples,
              netEconomicGainMicroUsd: netEconomicGainMicroUsd.toString(),
              reasons: failureReasons,
              notes,
            },
            events: [
              {
                eventType: 'DISTILLATION_CHECKPOINT_REJECTED',
                aggregateType: 'distillation_checkpoint',
                aggregateId: retiredCkpt.checkpointId,
                correlationKey: retiredCkpt.jobId,
                payload: {
                  checkpointId: retiredCkpt.checkpointId,
                  jobId: retiredCkpt.jobId,
                  holdoutEvalId: validHoldoutEvalId,
                  evaluatorPrincipalId: tx.actor.principalId,
                  netEconomicGainMicroUsd: netEconomicGainMicroUsd.toString(),
                  reasons: failureReasons,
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
      result: reviveEvaluateCheckpointResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 4. Anti-"Fake Unlearning" Source Revocation & Quarantine Cascade (`ADV-09`)
// ============================================================================

function buildRevocationSeedAliases(revokedSourceRef: string): readonly string[] {
  const trimmed = revokedSourceRef.trim();
  const seeds = new Set<string>([trimmed]);
  const parsed = parseSoftSourceRef(trimmed);
  if (parsed.normalizedRef.length > 0) {
    seeds.add(parsed.normalizedRef);
  }
  if (UUID_PATTERN.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    seeds.add(`memory:${lower}`);
    seeds.add(`capability:${lower}`);
    seeds.add(`capability_version:${lower}`);
    seeds.add(`training_dataset:${lower}`);
    seeds.add(`distillation_job:${lower}`);
    seeds.add(`distillation_checkpoint:${lower}`);
    seeds.add(`source:${lower}`);
  } else if (parsed.scheme === 'source') {
    const rest = parsed.normalizedRef.slice('source:'.length);
    if (rest.length > 0) {
      seeds.add(rest);
    }
  } else if (parsed.scheme === 'other') {
    seeds.add(`source:${trimmed}`);
  }
  return [...seeds];
}

/**
 * Revokes an upstream training source and cascades quarantine across the 4096-bounded reverse
 * `TRAINS_ON`/`DERIVED_FROM`/`USES` closure (`PublishCapability`, `human | service` ONLY).
 * Taints impacted datasets (`TAINTED_REVOKED`), aborts active/completed jobs (`TAINTED_ABORTED`),
 * quarantines downstream checkpoints (`QUARANTINED`), and immediately quarantines any already
 * registered `Model` capability (`capability_head.quarantined = true`, `enabled = false`).
 * Fails closed across the entire tenant distillation pipeline on `> maxLineageNodes` overflow.
 */
export async function revokeTrainingSourceAndQuarantine(
  bus: CommandBus,
  input: RevokeTrainingSourceAndQuarantineInput,
): Promise<CommandExecutionResult<RevokeTrainingSourceAndQuarantineResult>> {
  const rawRef = assertNonEmptyText(input.revokedSourceRef, 'revokedSourceRef');
  const parsedRef = parseSoftSourceRef(rawRef);
  const normalizedRevokedSourceRef =
    parsedRef.normalizedRef.length > 0 ? parsedRef.normalizedRef : rawRef;
  const reason = assertNonEmptyText(input.reason, 'reason');
  const maxLineageNodes =
    input.maxLineageNodes !== undefined
      ? assertPositiveSafeInt(input.maxLineageNodes, 'maxLineageNodes')
      : DEFAULT_MAX_LINEAGE_NODES;

  const seedAliases = [
    ...new Set([
      ...buildRevocationSeedAliases(normalizedRevokedSourceRef),
      ...buildRevocationSeedAliases(rawRef),
    ]),
  ];

  return await executeWithDeniedAudit(
    async () =>
      await bus.execute<RevokeTrainingSourceAndQuarantineResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'revoke_training_source_and_quarantine',
          revokedSourceRef: normalizedRevokedSourceRef,
          reason,
          maxLineageNodes,
        },
        resolveAuthContext: async (tx) => {
          const check = refCheckForParsedSource(parsedRef);
          return check !== null
            ? await collectNestedCompanyContext(tx.client, tx.companyId, [check])
            : {};
        },
        handler: async (tx) => {
          const initialLowerSeeds = [...new Set(seedAliases.map((s) => s.toLowerCase()))];

          // Expand any memory_revision.source_ref matching the revoked source into memory:<uuid> seeds
          const memRevMatchRes = await tx.client.query<{ readonly memory_id: string }>(
            `SELECT DISTINCT memory_id
             FROM opc.memory_revision
             WHERE company_id = $1
               AND (
                 lower(source_ref) = ANY($2::text[])
                 OR lower('source:' || source_ref) = ANY($2::text[])
               )
             ORDER BY memory_id ASC`,
            [tx.companyId, initialLowerSeeds],
          );
          const expandedSeedSet = new Set<string>(seedAliases);
          for (const row of memRevMatchRes.rows) {
            const lowerMemId = row.memory_id.toLowerCase();
            expandedSeedSet.add(`memory:${lowerMemId}`);
            expandedSeedSet.add(lowerMemId);
          }
          const expandedSeeds = [...expandedSeedSet];
          const lowerSeeds = [...new Set(expandedSeeds.map((s) => s.toLowerCase()))];

          // 1. 4096-bounded reverse lineage traversal over opc.asset_lineage_edge
          const revRes = await tx.client.query<{ readonly ref: string }>(
            `WITH RECURSIVE rev_closure(ref) AS (
               SELECT DISTINCT r.ref
               FROM unnest($2::text[]) AS r(ref)
               UNION
               SELECT e.source_ref
               FROM opc.asset_lineage_edge e
               JOIN rev_closure c ON lower(e.target_ref) = lower(c.ref)
               WHERE e.company_id = $1
                 AND e.relation IN ('TRAINS_ON', 'DERIVED_FROM', 'USES')
             )
             SELECT ref
             FROM rev_closure
             WHERE lower(ref) <> ALL($3::text[])
             ORDER BY ref ASC
             LIMIT $4`,
            [tx.companyId, expandedSeeds, lowerSeeds, maxLineageNodes + 1],
          );

          const lineageClosureComplete = revRes.rows.length <= maxLineageNodes;
          const closureRefs = revRes.rows.slice(0, maxLineageNodes).map((r) => r.ref);
          const allImpactedRefs = [...new Set([...expandedSeeds, ...closureRefs])].sort();
          const lowerImpactedRefs = [...new Set(allImpactedRefs.map((r) => r.toLowerCase()))];

          const targetDatasetIds = new Set<TrainingDatasetId>();
          const targetJobIds = new Set<DistillationJobId>();
          const targetCheckpointIds = new Set<DistillationCheckpointId>();
          const targetCapabilityIds = new Set<CapabilityId>();

          if (!lineageClosureComplete) {
            // FAIL CLOSED: quarantine ALL tenant distillation datasets, jobs, checkpoints, and Model capabilities
            const allDsRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id FROM opc.training_dataset WHERE company_id = $1 ORDER BY id ASC`,
              [tx.companyId],
            );
            for (const row of allDsRes.rows) {
              targetDatasetIds.add(trainingDatasetId(row.id));
            }
            const allJobRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id FROM opc.distillation_job WHERE company_id = $1 ORDER BY id ASC`,
              [tx.companyId],
            );
            for (const row of allJobRes.rows) {
              targetJobIds.add(distillationJobId(row.id));
            }
            const allCkptRes = await tx.client.query<{
              readonly id: string;
              readonly registered_capability_id: string | null;
            }>(
              `SELECT id, registered_capability_id
               FROM opc.distillation_checkpoint
               WHERE company_id = $1
               ORDER BY id ASC`,
              [tx.companyId],
            );
            for (const row of allCkptRes.rows) {
              targetCheckpointIds.add(distillationCheckpointId(row.id));
              if (row.registered_capability_id !== null) {
                targetCapabilityIds.add(capabilityId(row.registered_capability_id));
              }
            }
            const allModelCapRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.capability_identity
               WHERE company_id = $1 AND kind = 'Model'
               ORDER BY id ASC`,
              [tx.companyId],
            );
            for (const row of allModelCapRes.rows) {
              targetCapabilityIds.add(capabilityId(row.id));
            }
          } else {
            const targetCapVersionIds: string[] = [];
            for (const ref of allImpactedRefs) {
              const p = parseSoftSourceRef(ref);
              if (p.uuid === null) {
                continue;
              }
              if (p.scheme === 'training_dataset') {
                targetDatasetIds.add(trainingDatasetId(p.uuid));
              } else if (p.scheme === 'distillation_job') {
                targetJobIds.add(distillationJobId(p.uuid));
              } else if (p.scheme === 'distillation_checkpoint') {
                targetCheckpointIds.add(distillationCheckpointId(p.uuid));
              } else if (p.scheme === 'capability') {
                targetCapabilityIds.add(capabilityId(p.uuid));
              } else if (p.scheme === 'capability_version') {
                targetCapVersionIds.push(p.uuid);
              }
            }

            if (targetCapVersionIds.length > 0) {
              const capByVerRes = await tx.client.query<{ readonly capability_id: string }>(
                `SELECT DISTINCT capability_id
                 FROM opc.capability_version
                 WHERE company_id = $1 AND id = ANY($2::uuid[])
                 ORDER BY capability_id ASC`,
                [tx.companyId, [...new Set(targetCapVersionIds)].sort()],
              );
              for (const row of capByVerRes.rows) {
                targetCapabilityIds.add(capabilityId(row.capability_id));
              }
            }

            // Also scan opc.training_dataset.source_refs_json directly (case-insensitive)
            const directDsRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.training_dataset
               WHERE company_id = $1
                 AND EXISTS (
                   SELECT 1
                   FROM jsonb_array_elements_text(source_refs_json) AS elem
                   WHERE lower(elem) = ANY($2::text[])
                 )
               ORDER BY id ASC`,
              [tx.companyId, lowerImpactedRefs],
            );
            for (const row of directDsRes.rows) {
              targetDatasetIds.add(trainingDatasetId(row.id));
            }

            const dsIdArr = [...targetDatasetIds].sort();
            const jobIdArr = [...targetJobIds].sort();
            if (dsIdArr.length > 0 || jobIdArr.length > 0) {
              const relatedJobsRes = await tx.client.query<{ readonly id: string }>(
                `SELECT id
                 FROM opc.distillation_job
                 WHERE company_id = $1
                   AND (dataset_id = ANY($2::uuid[]) OR id = ANY($3::uuid[]))
                 ORDER BY id ASC`,
                [tx.companyId, dsIdArr, jobIdArr],
              );
              for (const row of relatedJobsRes.rows) {
                targetJobIds.add(distillationJobId(row.id));
              }
            }

            const expandedJobArr = [...targetJobIds].sort();
            const ckptIdArr = [...targetCheckpointIds].sort();
            if (dsIdArr.length > 0 || expandedJobArr.length > 0 || ckptIdArr.length > 0) {
              const relatedCkptRes = await tx.client.query<{
                readonly id: string;
                readonly registered_capability_id: string | null;
              }>(
                `SELECT id, registered_capability_id
                 FROM opc.distillation_checkpoint
                 WHERE company_id = $1
                   AND (
                     dataset_id = ANY($2::uuid[])
                     OR job_id = ANY($3::uuid[])
                     OR id = ANY($4::uuid[])
                   )
                 ORDER BY id ASC`,
                [tx.companyId, dsIdArr, expandedJobArr, ckptIdArr],
              );
              for (const row of relatedCkptRes.rows) {
                targetCheckpointIds.add(distillationCheckpointId(row.id));
                if (row.registered_capability_id !== null) {
                  targetCapabilityIds.add(capabilityId(row.registered_capability_id));
                }
              }
            }
          }

          // 2. Atomically cascade taint & quarantine in canonical lock order
          const sortedDatasetIds = [...targetDatasetIds].sort();
          const taintedDatasetIds: TrainingDatasetId[] = [];
          if (sortedDatasetIds.length > 0) {
            await tx.client.query(
              `SELECT id
               FROM opc.training_dataset
               WHERE company_id = $1 AND id = ANY($2::uuid[])
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, sortedDatasetIds],
            );
            const updDsRes = await tx.client.query<{ readonly id: string }>(
              `UPDATE opc.training_dataset
               SET status = 'TAINTED_REVOKED',
                   version = version + 1,
                   updated_at = $3::timestamptz
               WHERE company_id = $1
                 AND id = ANY($2::uuid[])
                 AND status <> 'TAINTED_REVOKED'
               RETURNING id`,
              [tx.companyId, sortedDatasetIds, tx.nowIso],
            );
            for (const row of updDsRes.rows) {
              taintedDatasetIds.push(trainingDatasetId(row.id));
            }
            taintedDatasetIds.sort();
          }

          const sortedJobIds = [...targetJobIds].sort();
          const abortedJobIds: DistillationJobId[] = [];
          if (sortedJobIds.length > 0) {
            await tx.client.query(
              `SELECT id
               FROM opc.distillation_job
               WHERE company_id = $1 AND id = ANY($2::uuid[])
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, sortedJobIds],
            );
            const updJobRes = await tx.client.query<{ readonly id: string }>(
              `UPDATE opc.distillation_job
               SET status = 'TAINTED_ABORTED',
                   version = version + 1,
                   updated_at = $3::timestamptz
               WHERE company_id = $1
                 AND id = ANY($2::uuid[])
                 AND status IN ('PENDING', 'RUNNING', 'COMPLETED')
               RETURNING id`,
              [tx.companyId, sortedJobIds, tx.nowIso],
            );
            for (const row of updJobRes.rows) {
              abortedJobIds.push(distillationJobId(row.id));
            }
            abortedJobIds.sort();
          }

          const sortedCheckpointIds = [...targetCheckpointIds].sort();
          const quarantinedCheckpointIds: DistillationCheckpointId[] = [];
          const quarantineReason = lineageClosureComplete
            ? `source_revoked_anti_fake_unlearning: ${reason}`
            : `source_revoked_overflow_fail_closed: ${reason}`;

          if (sortedCheckpointIds.length > 0) {
            await tx.client.query(
              `SELECT id
               FROM opc.distillation_checkpoint
               WHERE company_id = $1 AND id = ANY($2::uuid[])
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, sortedCheckpointIds],
            );
            const updCkptRes = await tx.client.query<{
              readonly id: string;
              readonly registered_capability_id: string | null;
            }>(
              `UPDATE opc.distillation_checkpoint
               SET status = 'QUARANTINED',
                   quarantine_reason = $3,
                   version = version + 1,
                   updated_at = $4::timestamptz
               WHERE company_id = $1
                 AND id = ANY($2::uuid[])
                 AND status IN ('EVALUATING', 'APPROVED_CANDIDATE', 'REGISTERED_MODEL')
               RETURNING id, registered_capability_id`,
              [tx.companyId, sortedCheckpointIds, quarantineReason, tx.nowIso],
            );
            for (const row of updCkptRes.rows) {
              quarantinedCheckpointIds.push(distillationCheckpointId(row.id));
              if (row.registered_capability_id !== null) {
                targetCapabilityIds.add(capabilityId(row.registered_capability_id));
              }
            }
            quarantinedCheckpointIds.sort();
          }

          const sortedCapabilityIds = [...targetCapabilityIds].sort();
          const quarantinedCapabilityIds: CapabilityId[] = [];
          for (const capId of sortedCapabilityIds) {
            const capQuarantined = await quarantineModelCapabilityInTx(tx.client, {
              companyId: tx.companyId,
              capabilityId: capId,
              approverPrincipalId: tx.actor.principalId,
              reason: quarantineReason,
              nowIso: tx.nowIso,
            });
            if (capQuarantined) {
              quarantinedCapabilityIds.push(capId);
            }
          }

          // 3. Persist durable revocation tombstone in opc.memory_revocation so future dataset
          //    registrations using this sourceRef fail closed even after dataset tainting.
          let verifiedMemoryId: string | null = null;
          if (parsedRef.scheme === 'memory' && parsedRef.uuid !== null) {
            const memRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id FROM opc.memory_identity WHERE company_id = $1 AND id = $2`,
              [tx.companyId, parsedRef.uuid],
            );
            if (memRes.rows[0] !== undefined) {
              verifiedMemoryId = memRes.rows[0].id;
            }
          }

          const epochRes = await tx.client.query<{ readonly max_epoch: string | number }>(
            `SELECT COALESCE(MAX(revocation_epoch), 0) AS max_epoch
             FROM opc.memory_revocation
             WHERE company_id = $1`,
            [tx.companyId],
          );
          const nextEpoch =
            parseSafeIntColumn(epochRes.rows[0]?.max_epoch ?? 0, 'memory_revocation.max_epoch') + 1;

          const tombstoneImpactedRefs = [
            ...new Set([
              ...allImpactedRefs,
              ...taintedDatasetIds.map((id) => `training_dataset:${id}`),
              ...abortedJobIds.map((id) => `distillation_job:${id}`),
              ...quarantinedCheckpointIds.map((id) => `distillation_checkpoint:${id}`),
              ...quarantinedCapabilityIds.map((id) => `capability:${id}`),
            ]),
          ].sort();

          await tx.client.query(
            `INSERT INTO opc.memory_revocation (
               company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
               reason, revocation_epoch, impact_complete, impacted_count, impacted_refs_json
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
            [
              tx.companyId,
              randomUUID(),
              normalizedRevokedSourceRef,
              verifiedMemoryId,
              normalizedRevokedSourceRef,
              tx.actor.principalId,
              reason,
              nextEpoch,
              lineageClosureComplete,
              tombstoneImpactedRefs.length,
              JSON.stringify(tombstoneImpactedRefs),
            ],
          );

          const out: RevokeTrainingSourceAndQuarantineResult = {
            revokedSourceRef: normalizedRevokedSourceRef,
            lineageClosureComplete,
            taintedDatasetIds,
            abortedJobIds,
            quarantinedCheckpointIds,
            quarantinedCapabilityIds,
            disclosureNote: DISTILLATION_DISCLOSURE_NOTE,
          };

          return {
            result: out,
            targetType: 'training_dataset',
            targetId: taintedDatasetIds[0] ?? tx.companyId,
            auditSummary: `Revoked training source ${normalizedRevokedSourceRef}: tainted ${taintedDatasetIds.length} dataset(s), aborted ${abortedJobIds.length} job(s), quarantined ${quarantinedCheckpointIds.length} checkpoint(s) and ${quarantinedCapabilityIds.length} Model capability(s)`,
            auditMetadata: {
              revokedSourceRef: normalizedRevokedSourceRef,
              reason,
              lineageClosureComplete,
              taintedDatasetIds,
              abortedJobIds,
              quarantinedCheckpointIds,
              quarantinedCapabilityIds,
              disclosureNote: DISTILLATION_DISCLOSURE_NOTE,
            },
            events: [
              {
                eventType: 'DISTILLATION_SOURCE_REVOKED_QUARANTINE',
                aggregateType: 'training_dataset',
                aggregateId: taintedDatasetIds[0] ?? null,
                correlationKey: normalizedRevokedSourceRef,
                payload: {
                  revokedSourceRef: normalizedRevokedSourceRef,
                  reason,
                  lineageClosureComplete,
                  taintedDatasetIds,
                  abortedJobIds,
                  quarantinedCheckpointIds,
                  quarantinedCapabilityIds,
                  disclosureNote: DISTILLATION_DISCLOSURE_NOTE,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}

// ============================================================================
// 5. Human-Only Approval & Registration as `kind = 'Model'` Capability
// ============================================================================

interface AuthoritativeEvalSampleStats {
  readonly dbSampleSize: number | undefined;
  readonly dbUnknownCount: number | undefined;
  readonly dbObservedPasses: number | undefined;
}

async function loadAuthoritativeEvalSampleStatsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  holdoutEvalId: EvaluationId,
  reportJson: unknown,
): Promise<AuthoritativeEvalSampleStats> {
  let metricSampleSize: number | undefined;
  let metricUnknownCount: number | undefined;
  let metricObservedPasses: number | undefined;

  const metricRes = await client.query<{
    readonly sample_size: string | number;
    readonly observed_passes: string | number;
    readonly unknown_count: string | number;
  }>(
    `SELECT sample_size, observed_passes, unknown_count
     FROM opc.capability_profile_metric
     WHERE company_id = $1 AND evaluation_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [targetCompanyId, holdoutEvalId],
  );
  const metricRow = metricRes.rows[0];
  if (metricRow !== undefined) {
    metricSampleSize = parseSafeIntColumn(
      metricRow.sample_size,
      'capability_profile_metric.sample_size',
    );
    metricObservedPasses = parseSafeIntColumn(
      metricRow.observed_passes,
      'capability_profile_metric.observed_passes',
    );
    metricUnknownCount = parseSafeIntColumn(
      metricRow.unknown_count,
      'capability_profile_metric.unknown_count',
    );
  }

  let reportSampleSize: number | undefined;
  let reportUnknownCount: number | undefined;
  let reportObservedPasses: number | undefined;
  if (isPlainRecord(reportJson)) {
    const rawS = reportJson['sampleSize'] ?? reportJson['sample_count'];
    const rawU = reportJson['unknownCount'] ?? reportJson['unknown_count'];
    const rawP = reportJson['observedPasses'] ?? reportJson['observed_passes'];
    if (typeof rawS === 'number' && Number.isSafeInteger(rawS) && rawS >= 0) {
      reportSampleSize = rawS;
    }
    if (typeof rawU === 'number' && Number.isSafeInteger(rawU) && rawU >= 0) {
      reportUnknownCount = rawU;
    }
    if (typeof rawP === 'number' && Number.isSafeInteger(rawP) && rawP >= 0) {
      reportObservedPasses = rawP;
    }
  }

  const dbSampleSize = metricSampleSize ?? reportSampleSize;
  const dbUnknownCount =
    metricUnknownCount ?? reportUnknownCount ?? (dbSampleSize !== undefined ? 0 : undefined);
  const dbObservedPasses = metricObservedPasses ?? reportObservedPasses;

  return {
    dbSampleSize,
    dbUnknownCount,
    dbObservedPasses,
  };
}

async function resolveHoldoutSampleCountsInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly checkpointId: DistillationCheckpointId;
    readonly holdoutEvalId: EvaluationId | null;
    readonly reportJson: unknown;
    readonly explicitMinSamples: number | undefined;
    readonly explicitSampleSize: number | undefined;
    readonly explicitUnknownCount: number | undefined;
    readonly denyApproval: (reason: string, metadata?: Record<string, unknown>) => never;
  },
): Promise<{
  readonly minHoldoutSamples: number;
  readonly holdoutSampleSize: number;
  readonly holdoutUnknownCount: number;
}> {
  let auditMinSamples: number | undefined;
  const auditRes = await client.query<{ readonly metadata_json: unknown }>(
    `SELECT metadata_json
     FROM opc.audit_log
     WHERE company_id = $1
       AND operation = 'VerifyStep'
       AND target_type = 'distillation_checkpoint'
       AND target_id = $2
       AND decision = 'ALLOW'
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [params.companyId, params.checkpointId],
  );
  const auditMeta = auditRes.rows[0]?.metadata_json;
  if (
    isPlainRecord(auditMeta) &&
    typeof auditMeta['minHoldoutSamples'] === 'number' &&
    Number.isSafeInteger(auditMeta['minHoldoutSamples']) &&
    auditMeta['minHoldoutSamples'] >= 1
  ) {
    auditMinSamples = auditMeta['minHoldoutSamples'];
  }

  if (
    params.explicitMinSamples !== undefined &&
    auditMinSamples !== undefined &&
    params.explicitMinSamples < auditMinSamples
  ) {
    params.denyApproval(
      `Cannot weaken minHoldoutSamples (${params.explicitMinSamples}) below recorded holdout evaluation minimum (${auditMinSamples})`,
      {
        explicitMinSamples: params.explicitMinSamples,
        recordedMinSamples: auditMinSamples,
      },
    );
  }

  const minHoldoutSamples = Math.max(auditMinSamples ?? 1, params.explicitMinSamples ?? 1);

  if (params.holdoutEvalId === null) {
    return {
      minHoldoutSamples,
      holdoutSampleSize: params.explicitSampleSize ?? 0,
      holdoutUnknownCount: params.explicitUnknownCount ?? 0,
    };
  }

  const authStats = await loadAuthoritativeEvalSampleStatsInTx(
    client,
    params.companyId,
    params.holdoutEvalId,
    params.reportJson,
  );
  if (authStats.dbSampleSize === undefined || authStats.dbUnknownCount === undefined) {
    params.denyApproval(
      'Holdout evaluation_record lacks authoritative DB sample counts in capability_profile_metric or report_json',
      { holdoutEvalId: params.holdoutEvalId },
    );
  }
  const dbSampleSize = authStats.dbSampleSize!;
  const dbUnknownCount = authStats.dbUnknownCount!;

  if (params.explicitSampleSize !== undefined && params.explicitSampleSize !== dbSampleSize) {
    params.denyApproval(
      `Provided holdoutSampleSize (${params.explicitSampleSize}) disagrees with authoritative DB evaluation sample_size (${dbSampleSize})`,
      {
        explicitSampleSize: params.explicitSampleSize,
        dbSampleSize,
      },
    );
  }
  if (params.explicitUnknownCount !== undefined && params.explicitUnknownCount !== dbUnknownCount) {
    params.denyApproval(
      `Provided holdoutUnknownCount (${params.explicitUnknownCount}) disagrees with authoritative DB evaluation unknown_count (${dbUnknownCount})`,
      {
        explicitUnknownCount: params.explicitUnknownCount,
        dbUnknownCount,
      },
    );
  }
  if (dbSampleSize - dbUnknownCount <= 0) {
    params.denyApproval(
      'Holdout evaluation PASS requires positive known sample count (sample_size - unknown_count > 0)',
      { dbSampleSize, dbUnknownCount },
    );
  }

  return {
    minHoldoutSamples,
    holdoutSampleSize: dbSampleSize,
    holdoutUnknownCount: dbUnknownCount,
  };
}

/**
 * Approves an `APPROVED_CANDIDATE` distillation checkpoint (`PublishCapability`, **human-only**!)
 * enforcing strict 3-domain SoD (approver != owner, approver != evaluator, approver != eval reviewer),
 * live non-tainted upstream lineage, and atomically registers an active `kind = 'Model'` capability
 * in the Capability Registry with immutable `TRAINS_ON` lineage.
 */
export async function approveAndRegisterDistilledModel(
  bus: CommandBus,
  input: ApproveAndRegisterDistilledModelInput,
): Promise<CommandExecutionResult<ApproveAndRegisterDistilledModelResult>> {
  const validCheckpointId = distillationCheckpointId(input.checkpointId);
  const capabilitySlug = assertValidCapabilitySlug(input.capabilitySlug);
  const capabilityTitle = assertNonEmptyText(input.capabilityTitle, 'capabilityTitle');
  const versionLabel = assertNonEmptyText(input.versionLabel, 'versionLabel');
  const artifactRef = assertNonEmptyText(input.artifactRef, 'artifactRef');
  const reason = assertNonEmptyText(input.reason, 'reason');
  const explicitMinHoldoutSamples =
    input.minHoldoutSamples !== undefined
      ? assertPositiveSafeInt(input.minHoldoutSamples, 'minHoldoutSamples')
      : undefined;
  const explicitHoldoutSampleSize =
    input.holdoutSampleSize !== undefined
      ? assertNonNegativeSafeInt(input.holdoutSampleSize, 'holdoutSampleSize')
      : undefined;
  const explicitHoldoutUnknownCount =
    input.holdoutUnknownCount !== undefined
      ? assertNonNegativeSafeInt(input.holdoutUnknownCount, 'holdoutUnknownCount')
      : undefined;

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ApproveAndRegisterDistilledModelResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'approve_and_register_distilled_model',
          checkpointId: validCheckpointId,
          capabilitySlug,
          capabilityTitle,
          versionLabel,
          artifactRef,
          reason,
          minHoldoutSamples: explicitMinHoldoutSamples ?? null,
          holdoutSampleSize: explicitHoldoutSampleSize ?? null,
          holdoutUnknownCount: explicitHoldoutUnknownCount ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.distillation_checkpoint', id: validCheckpointId },
          ]),
        handler: async (tx) => {
          const denyApproval = (
            denyReason: string,
            metadata: Record<string, unknown> = {},
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'distillation_checkpoint',
              targetId: validCheckpointId,
              reason: denyReason,
              metadata: {
                action: 'approve_and_register_distilled_model',
                checkpointId: validCheckpointId,
                capabilitySlug,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              checkpointId: validCheckpointId,
              capabilitySlug,
              ...metadata,
            });
          };

          if (tx.actor.kind !== 'human') {
            denyApproval('Only human principals may approve and register a distilled Model capability', {
              actorKind: tx.actor.kind,
            });
          }

          const ckptRes = await tx.client.query<RawDistillationCheckpointRow>(
            `SELECT ${DISTILLATION_CHECKPOINT_COLUMNS}
             FROM opc.distillation_checkpoint
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validCheckpointId],
          );
          const ckptRow = ckptRes.rows[0];
          if (ckptRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation checkpoint not found or access denied',
            );
          }

          const jobRes = await tx.client.query<RawDistillationJobRow>(
            `SELECT ${DISTILLATION_JOB_COLUMNS}
             FROM opc.distillation_job
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, ckptRow.job_id],
          );
          const jobRow = jobRes.rows[0];
          if (jobRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Distillation job not found or access denied',
            );
          }

          const dsRes = await tx.client.query<RawTrainingDatasetRow>(
            `SELECT ${TRAINING_DATASET_COLUMNS}
             FROM opc.training_dataset
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, ckptRow.dataset_id],
          );
          const dsRow = dsRes.rows[0];
          if (dsRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Training dataset not found or access denied',
            );
          }

          // Strict 3-domain SoD check: approver != owner AND approver != evaluator
          const actorLower = tx.actor.principalId.toLowerCase();
          if (
            actorLower === ckptRow.owner_principal_id.toLowerCase() ||
            actorLower === jobRow.owner_principal_id.toLowerCase()
          ) {
            denyApproval(
              '3-domain SoD violation: approver cannot be the distillation checkpoint owner',
              { ownerPrincipalId: ckptRow.owner_principal_id },
            );
          }
          if (
            (ckptRow.evaluator_principal_id !== null &&
              actorLower === ckptRow.evaluator_principal_id.toLowerCase()) ||
            actorLower === jobRow.evaluator_principal_id.toLowerCase()
          ) {
            denyApproval(
              '3-domain SoD violation: approver cannot be the distillation evaluator',
              {
                evaluatorPrincipalId: ckptRow.evaluator_principal_id ?? jobRow.evaluator_principal_id,
              },
            );
          }

          let evalRow: RawEvaluationRow | undefined;
          if (ckptRow.holdout_eval_id !== null) {
            const evalRes = await tx.client.query<RawEvaluationRow>(
              `SELECT id, company_id, capability_version_id, producer_principal_id, reviewer_principal_id,
                      dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json
               FROM opc.evaluation_record
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, ckptRow.holdout_eval_id],
            );
            evalRow = evalRes.rows[0];
            if (evalRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Referenced holdout evaluation_record not found or access denied',
              );
            }
            if (evalRow.reviewer_principal_id.toLowerCase() === actorLower) {
              denyApproval(
                '3-domain SoD violation: approver cannot be the holdout evaluation reviewer',
                { reviewerPrincipalId: evalRow.reviewer_principal_id },
              );
            }
            if (
              evalRow.reviewer_principal_id.toLowerCase() ===
              ckptRow.owner_principal_id.toLowerCase()
            ) {
              denyApproval(
                '3-domain SoD violation: holdout evaluation reviewer cannot be the checkpoint owner',
                { reviewerPrincipalId: evalRow.reviewer_principal_id },
              );
            }
          }

          const sourceRefs = parseJsonStringArray(dsRow.source_refs_json);
          const upstreamCheck = await inspectUpstreamRevocationClosureInTx(
            tx.client,
            tx.companyId,
            [
              `distillation_checkpoint:${validCheckpointId}`,
              `distillation_job:${jobRow.id}`,
              `training_dataset:${dsRow.id}`,
              ...sourceRefs,
            ],
          );
          const dsExpiresMs = parseTimestampColumn(dsRow.expires_at, 'training_dataset.expires_at').ms;
          const effectiveDatasetStatus: TrainingDatasetStatus =
            dsRow.status === 'VERIFIED' && dsExpiresMs <= tx.nowMs ? 'EXPIRED' : dsRow.status;

          const { minHoldoutSamples, holdoutSampleSize, holdoutUnknownCount } =
            await resolveHoldoutSampleCountsInTx(tx.client, {
              companyId: tx.companyId,
              checkpointId: validCheckpointId,
              holdoutEvalId: ckptRow.holdout_eval_id !== null ? evaluationId(ckptRow.holdout_eval_id) : null,
              reportJson: evalRow?.report_json,
              explicitMinSamples: explicitMinHoldoutSamples,
              explicitSampleSize: explicitHoldoutSampleSize,
              explicitUnknownCount: explicitHoldoutUnknownCount,
              denyApproval,
            });

          const promotionDecision = evaluateDistillationCheckpointPromotion({
            datasetStatus: effectiveDatasetStatus,
            lineageClosureComplete: upstreamCheck.lineageClosureComplete,
            upstreamRevokedCount: upstreamCheck.upstreamRevokedCount,
            checkpointStatus: ckptRow.status,
            approverKind: tx.actor.kind,
            evaluatorDifferentFromOwner:
              ckptRow.evaluator_principal_id !== null &&
              ckptRow.evaluator_principal_id.toLowerCase() !== ckptRow.owner_principal_id.toLowerCase(),
            holdoutSampleSize,
            minHoldoutSamples,
            holdoutUnknownCount,
            holdoutNonInferior: ckptRow.holdout_non_inferior && evalRow?.verdict === 'PASS',
            netEconomicGainMicroUsd: parseBigIntColumn(
              ckptRow.net_economic_gain_micro_usd,
              'distillation_checkpoint.net_economic_gain_micro_usd',
            ),
            researchBudgetUsedMicroUsd: parseBigIntColumn(
              jobRow.actual_cost_micro_usd,
              'distillation_job.actual_cost_micro_usd',
            ),
            researchBudgetCapMicroUsd: parseBigIntColumn(
              jobRow.research_budget_cap_micro_usd,
              'distillation_job.research_budget_cap_micro_usd',
            ),
          });

          if (!promotionDecision.eligible) {
            denyApproval(
              `Distillation checkpoint ${validCheckpointId} cannot be registered as Model: ${promotionDecision.reasons.join(', ')}`,
              {
                mustQuarantine: promotionDecision.mustQuarantine,
                reasons: promotionDecision.reasons,
                revokedRefs: upstreamCheck.revokedRefs,
              },
            );
          }

          const verifiedEval = evalRow!;

          // Atomically register / version kind='Model' capability in 0003 Capability Registry
          const existingCapRes = await tx.client.query<{
            readonly id: string;
            readonly kind: string;
            readonly owner_principal_id: string;
          }>(
            `SELECT id, kind, owner_principal_id
             FROM opc.capability_identity
             WHERE company_id = $1 AND slug = $2
             FOR UPDATE`,
            [tx.companyId, capabilitySlug],
          );
          const existingCap = existingCapRes.rows[0];

          let capIdValue: CapabilityId;
          let nextCapVersion = 1;
          let headCasVersion = 1;

          if (existingCap === undefined) {
            capIdValue = capabilityId(randomUUID());
            await tx.client.query(
              `INSERT INTO opc.capability_identity (
                 company_id, id, slug, kind, owner_org_id, owner_principal_id, description
               ) VALUES ($1, $2, $3, 'Model', NULL, $4, $5)`,
              [
                tx.companyId,
                capIdValue,
                capabilitySlug,
                ckptRow.owner_principal_id,
                capabilityTitle,
              ],
            );
            await tx.client.query(
              `INSERT INTO opc.capability_head (
                 company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version
               ) VALUES ($1, $2, NULL, NULL, false, false, 1)`,
              [tx.companyId, capIdValue],
            );
          } else {
            if (existingCap.kind !== 'Model') {
              denyApproval(
                `Cannot register distilled Model under slug '${capabilitySlug}' owned by non-Model kind '${existingCap.kind}'`,
                { existingKind: existingCap.kind, existingCapabilityId: existingCap.id },
              );
            }
            if (
              existingCap.owner_principal_id.toLowerCase() !==
              ckptRow.owner_principal_id.toLowerCase()
            ) {
              denyApproval(
                `Cannot register distilled Model under slug '${capabilitySlug}' owned by a different principal`,
                {
                  existingCapabilityId: existingCap.id,
                  existingOwnerPrincipalId: existingCap.owner_principal_id,
                  checkpointOwnerPrincipalId: ckptRow.owner_principal_id,
                },
              );
            }
            if (existingCap.owner_principal_id.toLowerCase() === actorLower) {
              denyApproval(
                `3-domain SoD violation: approver cannot own existing Model capability '${capabilitySlug}'`,
                { existingCapabilityId: existingCap.id },
              );
            }

            capIdValue = capabilityId(existingCap.id);
            const headRes = await tx.client.query<{
              readonly enabled: boolean;
              readonly quarantined: boolean;
              readonly head_cas_version: string | number;
            }>(
              `SELECT enabled, quarantined, head_cas_version
               FROM opc.capability_head
               WHERE company_id = $1 AND capability_id = $2
               FOR UPDATE`,
              [tx.companyId, capIdValue],
            );
            const headRow = headRes.rows[0];
            if (headRow?.quarantined === true) {
              denyApproval(
                `Cannot register distilled Model under already-quarantined capability slug '${capabilitySlug}'`,
                { existingCapabilityId: capIdValue, quarantined: true },
              );
            }

            const capUpstreamCheck = await inspectUpstreamRevocationClosureInTx(
              tx.client,
              tx.companyId,
              [`capability:${capIdValue}`],
            );
            if (!capUpstreamCheck.lineageClosureComplete || capUpstreamCheck.upstreamRevokedCount > 0) {
              denyApproval(
                `Existing Model capability '${capabilitySlug}' has quarantined or revoked upstream lineage`,
                {
                  existingCapabilityId: capIdValue,
                  revokedRefs: capUpstreamCheck.revokedRefs,
                },
              );
            }

            if (headRow === undefined) {
              await tx.client.query(
                `INSERT INTO opc.capability_head (
                   company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version
                 ) VALUES ($1, $2, NULL, NULL, false, false, 1)`,
                [tx.companyId, capIdValue],
              );
              headCasVersion = 1;
            } else {
              headCasVersion = parseSafeIntColumn(
                headRow.head_cas_version,
                'capability_head.head_cas_version',
              );
            }

            const maxVerRes = await tx.client.query<{ readonly max_ver: string | number }>(
              `SELECT COALESCE(MAX(version), 0) AS max_ver
               FROM opc.capability_version
               WHERE company_id = $1 AND capability_id = $2`,
              [tx.companyId, capIdValue],
            );
            nextCapVersion =
              parseSafeIntColumn(maxVerRes.rows[0]?.max_ver ?? 0, 'capability_version.max_ver') + 1;
          }

          const capVersionId = randomUUID();
          const modelSpec = {
            title: capabilityTitle,
            versionLabel,
            distillationCheckpointId: validCheckpointId,
            distillationJobId: jobRow.id,
            trainingDatasetId: dsRow.id,
            teacherModelRef: jobRow.teacher_model_ref,
            studentBaseRef: jobRow.student_base_ref,
            baselineComparisonRef: jobRow.baseline_comparison_ref,
            holdoutEvalId: verifiedEval.id,
            netEconomicGainMicroUsd: ckptRow.net_economic_gain_micro_usd.toString(),
          };

          // 1. Insert capability_version in DRAFT (required by 0003 guard_capability_version_mutation)
          await tx.client.query(
            `INSERT INTO opc.capability_version (
               company_id, id, capability_id, version, kind, status, producer_principal_id,
               content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
               worst_case_cost_micro_usd
             ) VALUES (
               $1, $2, $3, $4, 'Model', 'DRAFT', $5,
               $6, $7, $8::jsonb, '{}'::jsonb, '[]'::jsonb,
               0
             )`,
            [
              tx.companyId,
              capVersionId,
              capIdValue,
              nextCapVersion,
              ckptRow.owner_principal_id,
              ckptRow.artifact_digest,
              artifactRef,
              canonicalizeJson(modelSpec),
            ],
          );

          // 2. Transition DRAFT -> EVALUATING and bind a matching PASS evaluation_record to capVersionId
          await tx.client.query(
            `UPDATE opc.capability_version
             SET status = 'EVALUATING'
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, capVersionId],
          );

          const modelEvalId = evaluationId(randomUUID());
          await tx.client.query(
            `INSERT INTO opc.evaluation_record (
               company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
               dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PASS', $9, $10::jsonb)`,
            [
              tx.companyId,
              modelEvalId,
              capVersionId,
              ckptRow.owner_principal_id,
              verifiedEval.reviewer_principal_id,
              verifiedEval.dataset_ref,
              verifiedEval.dataset_hash,
              verifiedEval.rubric_hash,
              verifiedEval.evidence_ref,
              canonicalizeJson({
                sourceHoldoutEvalId: verifiedEval.id,
                distillationCheckpointId: validCheckpointId,
                sampleSize: holdoutSampleSize,
                unknownCount: holdoutUnknownCount,
              }),
            ],
          );

          // Copy profile metric row if present on source holdout evaluation
          const srcMetricRes = await tx.client.query<{
            readonly sample_size: string | number;
            readonly observed_passes: string | number;
            readonly unknown_count: string | number;
            readonly p95_latency_ms: string | number;
            readonly avg_cost_micro_usd: string | number;
          }>(
            `SELECT sample_size, observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd
             FROM opc.capability_profile_metric
             WHERE company_id = $1 AND evaluation_id = $2
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [tx.companyId, verifiedEval.id],
          );
          const srcMetric = srcMetricRes.rows[0];
          if (srcMetric !== undefined) {
            await tx.client.query(
              `INSERT INTO opc.capability_profile_metric (
                 company_id, id, capability_version_id, evaluation_id,
                 sample_size, observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [
                tx.companyId,
                randomUUID(),
                capVersionId,
                modelEvalId,
                parseSafeIntColumn(srcMetric.sample_size, 'capability_profile_metric.sample_size'),
                parseSafeIntColumn(
                  srcMetric.observed_passes,
                  'capability_profile_metric.observed_passes',
                ),
                parseSafeIntColumn(srcMetric.unknown_count, 'capability_profile_metric.unknown_count'),
                parseSafeIntColumn(
                  srcMetric.p95_latency_ms,
                  'capability_profile_metric.p95_latency_ms',
                ),
                parseBigIntColumn(
                  srcMetric.avg_cost_micro_usd,
                  'capability_profile_metric.avg_cost_micro_usd',
                ).toString(),
              ],
            );
          }

          await tx.client.query(
            `UPDATE opc.capability_version
             SET last_evaluation_id = $3
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, capVersionId, modelEvalId],
          );

          // 3. Transition EVALUATING -> CANARY -> ACTIVE with immutable capability_release records
          await tx.client.query(
            `UPDATE opc.capability_version
             SET status = 'CANARY'
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, capVersionId],
          );
          await tx.client.query(
            `INSERT INTO opc.capability_release (
               company_id, id, capability_id, capability_version_id, version,
               evaluation_id, approver_principal_id, action, reason
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'CANARY', $8)`,
            [
              tx.companyId,
              randomUUID(),
              capIdValue,
              capVersionId,
              nextCapVersion,
              modelEvalId,
              tx.actor.principalId,
              `${reason} (canary gate)`,
            ],
          );

          await tx.client.query(
            `UPDATE opc.capability_version
             SET status = 'ACTIVE'
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, capVersionId],
          );
          const promoteReleaseId = capabilityReleaseId(randomUUID());
          await tx.client.query(
            `INSERT INTO opc.capability_release (
               company_id, id, capability_id, capability_version_id, version,
               evaluation_id, approver_principal_id, action, reason
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROMOTE', $8)`,
            [
              tx.companyId,
              promoteReleaseId,
              capIdValue,
              capVersionId,
              nextCapVersion,
              modelEvalId,
              tx.actor.principalId,
              reason,
            ],
          );

          const headUpdRes = await tx.client.query<{ readonly capability_id: string }>(
            `UPDATE opc.capability_head
             SET active_version_id = $3,
                 active_version = $4,
                 enabled = true,
                 quarantined = false,
                 head_cas_version = head_cas_version + 1,
                 updated_at = $6::timestamptz
             WHERE company_id = $1 AND capability_id = $2 AND head_cas_version = $5 AND quarantined = false
             RETURNING capability_id`,
            [tx.companyId, capIdValue, capVersionId, nextCapVersion, headCasVersion, tx.nowIso],
          );
          if (headUpdRes.rows[0] === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Capability head CAS update conflicted', {
              capabilityId: capIdValue,
            });
          }

          // 4. Write immutable TRAINS_ON lineage edges from Model capability -> checkpoint
          await insertTrainsOnEdgeInTx(tx.client, {
            companyId: tx.companyId,
            sourceRef: `capability:${capIdValue}`,
            targetRef: `distillation_checkpoint:${validCheckpointId}`,
            createdByPrincipalId: tx.actor.principalId,
            metadata: {
              capabilitySlug,
              versionLabel,
              capabilityVersionId: capVersionId,
            },
          });
          await insertTrainsOnEdgeInTx(tx.client, {
            companyId: tx.companyId,
            sourceRef: `capability_version:${capVersionId}`,
            targetRef: `distillation_checkpoint:${validCheckpointId}`,
            createdByPrincipalId: tx.actor.principalId,
            metadata: {
              capabilitySlug,
              versionLabel,
            },
          });

          // 5. Transition distillation_checkpoint -> REGISTERED_MODEL
          const ckptUpdRes = await tx.client.query<RawDistillationCheckpointRow>(
            `UPDATE opc.distillation_checkpoint
             SET status = 'REGISTERED_MODEL',
                 registered_capability_id = $3,
                 approved_by_principal_id = $4,
                 version = version + 1,
                 updated_at = $5::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${DISTILLATION_CHECKPOINT_COLUMNS}`,
            [tx.companyId, validCheckpointId, capIdValue, tx.actor.principalId, tx.nowIso],
          );
          const updatedCheckpoint = mapDistillationCheckpointRow(ckptUpdRes.rows[0]!);

          const out: ApproveAndRegisterDistilledModelResult = {
            checkpoint: updatedCheckpoint,
            capabilityId: capIdValue,
            capabilityVersionId: capVersionId,
            capabilityReleaseId: promoteReleaseId,
          };

          return {
            result: out,
            receiptResult: serializeForCommandReceipt(
              out,
            ) as ApproveAndRegisterDistilledModelResult,
            targetType: 'distillation_checkpoint',
            targetId: updatedCheckpoint.checkpointId,
            auditSummary: `Human principal ${tx.actor.principalId} registered distilled Model capability '${capabilitySlug}' (${capIdValue}) from checkpoint ${updatedCheckpoint.checkpointId}`,
            auditMetadata: {
              checkpointId: updatedCheckpoint.checkpointId,
              capabilityId: capIdValue,
              capabilityVersionId: capVersionId,
              capabilityReleaseId: promoteReleaseId,
              capabilitySlug,
              versionLabel,
              approvedByPrincipalId: tx.actor.principalId,
            },
            events: [
              {
                eventType: 'DISTILLED_MODEL_REGISTERED',
                aggregateType: 'distillation_checkpoint',
                aggregateId: updatedCheckpoint.checkpointId,
                correlationKey: capIdValue,
                payload: {
                  checkpointId: updatedCheckpoint.checkpointId,
                  capabilityId: capIdValue,
                  capabilityVersionId: capVersionId,
                  capabilityReleaseId: promoteReleaseId,
                  capabilitySlug,
                  versionLabel,
                  approvedByPrincipalId: tx.actor.principalId,
                  netEconomicGainMicroUsd: updatedCheckpoint.netEconomicGainMicroUsd.toString(),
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
      result: reviveApproveAndRegisterModelResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 6. Read-Only Queries (`QueryAuthorizedView`, zero `idempotencyKey`)
// ============================================================================

/**
 * Lists tenant distillation training datasets (`QueryAuthorizedView`).
 */
export async function listTrainingDatasets(
  bus: CommandBus,
  input: ListTrainingDatasetsInput,
): Promise<CommandExecutionResult<readonly TrainingDatasetRecord[]>> {
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<TrainingDatasetStatus>(
          input.status,
          TRAINING_DATASET_STATUS_SET,
          'status',
        )
      : null;
  const splitFilter =
    input.split !== undefined
      ? assertValidEnum<TrainingDatasetSplit>(input.split, TRAINING_DATASET_SPLIT_SET, 'split')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly TrainingDatasetRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListTrainingDatasets',
      status: statusFilter,
      split: splitFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawTrainingDatasetRow>(
        `SELECT ${TRAINING_DATASET_COLUMNS}
         FROM opc.training_dataset
         WHERE company_id = $1
           AND ($2::text IS NULL OR status = $2)
           AND ($3::text IS NULL OR split = $3)
         ORDER BY created_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, statusFilter, splitFilter, limit],
      );
      const records = res.rows.map(mapTrainingDatasetRow);
      return {
        result: records,
        targetType: 'training_dataset',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} training dataset(s)`,
      };
    },
  });
}

/**
 * Lists tenant distillation jobs (`QueryAuthorizedView`).
 */
export async function listDistillationJobs(
  bus: CommandBus,
  input: ListDistillationJobsInput,
): Promise<CommandExecutionResult<readonly DistillationJobRecord[]>> {
  const datasetFilter = input.datasetId !== undefined ? trainingDatasetId(input.datasetId) : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<DistillationJobStatus>(
          input.status,
          DISTILLATION_JOB_STATUS_SET,
          'status',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly DistillationJobRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListDistillationJobs',
      datasetId: datasetFilter,
      status: statusFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.training_dataset', id: datasetFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawDistillationJobRow>(
        `SELECT ${DISTILLATION_JOB_COLUMNS}
         FROM opc.distillation_job
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR dataset_id = $2)
           AND ($3::text IS NULL OR status = $3)
         ORDER BY created_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, datasetFilter, statusFilter, limit],
      );
      const records = res.rows.map(mapDistillationJobRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly DistillationJobRecord[],
        targetType: 'distillation_job',
        targetId: datasetFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} distillation job(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveDistillationJobRecord),
    };
  }
  return execResult;
}

/**
 * Lists tenant distillation checkpoints (`QueryAuthorizedView`).
 */
export async function listDistillationCheckpoints(
  bus: CommandBus,
  input: ListDistillationCheckpointsInput,
): Promise<CommandExecutionResult<readonly DistillationCheckpointRecord[]>> {
  const jobFilter = input.jobId !== undefined ? distillationJobId(input.jobId) : null;
  const datasetFilter = input.datasetId !== undefined ? trainingDatasetId(input.datasetId) : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<DistillationCheckpointStatus>(
          input.status,
          DISTILLATION_CHECKPOINT_STATUS_SET,
          'status',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly DistillationCheckpointRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListDistillationCheckpoints',
      jobId: jobFilter,
      datasetId: datasetFilter,
      status: statusFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.distillation_job', id: jobFilter },
        { table: 'opc.training_dataset', id: datasetFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawDistillationCheckpointRow>(
        `SELECT ${DISTILLATION_CHECKPOINT_COLUMNS}
         FROM opc.distillation_checkpoint
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR job_id = $2)
           AND ($3::uuid IS NULL OR dataset_id = $3)
           AND ($4::text IS NULL OR status = $4)
         ORDER BY created_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, jobFilter, datasetFilter, statusFilter, limit],
      );
      const records = res.rows.map(mapDistillationCheckpointRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly DistillationCheckpointRecord[],
        targetType: 'distillation_checkpoint',
        targetId: jobFilter ?? datasetFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} distillation checkpoint(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveDistillationCheckpointRecord),
    };
  }
  return execResult;
}
